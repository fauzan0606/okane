import { NextResponse } from "next/server";
import { InvestmentAccountType, InvestmentAssetType, InvestmentTransactionType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { addDefaultFeeRules, createInvestmentProvider } from "@/modules/investment/service";
import { createGoldBalanceFee, createInvestmentOpeningPosition, createInvestmentTransactionV3, deleteGoldBalanceFee, getInvestmentAccountLedger, importBibitTransactionPdf, importInvestmentDividendWorkbook, importInvestmentPortfolioSnapshot, importInvestmentWorkbook, refreshInvestmentStockPrices, setInvestmentCashBalance } from "@/modules/investment/service-v3";

const D = Prisma.Decimal;
const WALLET_BALANCE = "__OKANE_WALLET_BALANCE__";
function affectsCurrentWalletBalance(transactionDate: Date, createdAt: Date, balanceAsOf: Date | null) {
  if (!balanceAsOf) return true;
  const transactionDay = Date.UTC(transactionDate.getUTCFullYear(), transactionDate.getUTCMonth(), transactionDate.getUTCDate());
  const snapshotDay = Date.UTC(balanceAsOf.getUTCFullYear(), balanceAsOf.getUTCMonth(), balanceAsOf.getUTCDate());
  if (transactionDay > snapshotDay) return true;
  if (transactionDay < snapshotDay) return false;
  return createdAt > balanceAsOf;
}
function walletBalanceWasApplied(note: string | null | undefined, fallback: boolean) {
  if (!note) return fallback;
  const match = note.match(/__OKANE_WALLET_BALANCE__(\{[^}]*\})/);
  if (!match) return fallback;
  try { return Boolean((JSON.parse(match[1]) as { applied?: boolean }).applied); } catch { return fallback; }
}
function withWalletBalanceMeta(note: string | null | undefined, applied: boolean) {
  const cleanNote = (note || "").replace(/__OKANE_WALLET_BALANCE__\{[^}]*\}/g, "").trim();
  return `${WALLET_BALANCE}${JSON.stringify({ applied })} ${cleanNote}`.trim();
}
export const maxDuration = 60;
function serialize<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function sellFeePctFromNote(note: string | null | undefined) {
  try {
    const parsed = note ? JSON.parse(note) as { sellFeePct?: number } : {};
    const pct = Number(parsed.sellFeePct ?? 0);
    return Number.isFinite(pct) && pct >= 0 ? pct : 0;
  } catch { return 0; }
}
function investmentTypeFromNote(note: string | null | undefined): InvestmentAssetType {
  try {
    const parsed = note ? JSON.parse(note) as { investmentType?: string } : {};
    const type = parsed.investmentType as InvestmentAssetType | undefined;
    return type && Object.values(InvestmentAssetType).includes(type) ? type : InvestmentAssetType.STOCK;
  } catch { return InvestmentAssetType.STOCK; }
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const accountId = url.searchParams.get("accountId");
    if (!accountId) return NextResponse.json({ error: "accountId is required." }, { status: 400 });
    // Market prices are refreshed only by the explicit Refresh Prices action.
    // GET must remain a read-only ledger endpoint so opening/reloading the page
    // never triggers external market-data requests or side effects.
    const ledger = await getInvestmentAccountLedger(accountId);
    const sellFeePct = sellFeePctFromNote(ledger.account.note);
    const sellFactor = new D(1).minus(new D(sellFeePct).div(100));
    const rows = ledger.rows.map((row) => {
      const remaining = new D(row.remainingQuantity);
      const currentPrice = row.currentPrice == null ? null : new D(row.currentPrice);
      const grossCurrentValue = currentPrice == null ? new D(0) : remaining.mul(currentPrice);
      const estimatedSellFee = grossCurrentValue.mul(sellFeePct).div(100);
      const netCurrentValue = grossCurrentValue.minus(estimatedSellFee);
      const remainingCost = Number(row.quantity) > 0 ? new D(row.totalCost).mul(remaining).div(new D(row.quantity)) : new D(0);
      const minimumSellPrice = Number(row.quantity) > 0 && sellFactor.gt(0)
        ? new D(row.totalCost).div(new D(row.quantity)).div(sellFactor)
        : new D(0);
      return {
        ...row,
        minimumSellPrice: minimumSellPrice.toDecimalPlaces(2).toString(),
        estimatedSellFee: estimatedSellFee.toDecimalPlaces(2).toString(),
        netCurrentValue: netCurrentValue.toDecimalPlaces(2).toString(),
        unrealizedGainLoss: netCurrentValue.minus(remainingCost).toDecimalPlaces(2).toString(),
      };
    });
    return NextResponse.json(serialize({ account: ledger.account, rows, dividends: ledger.dividends, fees: ledger.fees, summary: ledger.summary }));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to load investment account." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const action = String(form.get("action") || "");
      if (action === "dividend.import.excel") {
        const accountId = String(form.get("accountId") || "");
        const file = form.get("file");
        if (!accountId || !(file instanceof File)) return NextResponse.json({ error: "Account and Excel file are required." }, { status: 400 });
        return NextResponse.json(serialize(await importInvestmentDividendWorkbook({ accountId, buffer: Buffer.from(await file.arrayBuffer()), fileName: file.name })));
      }
      if (action === "bibit.pdf.import") {
        const accountId = String(form.get("accountId") || "");
        const file = form.get("file");
        if (!accountId || !(file instanceof File)) return NextResponse.json({ error: "Account and Bibit PDF file are required." }, { status: 400 });
        return NextResponse.json(serialize(await importBibitTransactionPdf({ accountId, buffer: Buffer.from(await file.arrayBuffer()), fileName: file.name })));
      }
      if (action === "portfolio.snapshot.import") {
        const accountId = String(form.get("accountId") || "");
        const file = form.get("file");
        if (!accountId || !(file instanceof File)) return NextResponse.json({ error: "Account and portfolio file are required." }, { status: 400 });
        return NextResponse.json(serialize(await importInvestmentPortfolioSnapshot({ accountId, buffer: Buffer.from(await file.arrayBuffer()), fileName: file.name })));
      }
      if (action !== "import.excel") return NextResponse.json({ error: "Unknown investment upload action." }, { status: 400 });
      const accountId = String(form.get("accountId") || "");
      const file = form.get("file");
      if (!accountId || !(file instanceof File)) return NextResponse.json({ error: "Account and Excel file are required." }, { status: 400 });
      return NextResponse.json(serialize(await importInvestmentWorkbook({ accountId, buffer: Buffer.from(await file.arrayBuffer()), fileName: file.name })));
    }

    const body = await request.json();
    const action = String(body.action || "");

    if (action === "portfolio.snapshot.create") {
      const accountId = String(body.accountId || "");
      const assetType = String(body.assetType || "").toUpperCase() as InvestmentAssetType;
      const allowedTypes: InvestmentAssetType[] = [InvestmentAssetType.STOCK, InvestmentAssetType.ETF, InvestmentAssetType.MUTUAL_FUND, InvestmentAssetType.BOND, InvestmentAssetType.GOLD, InvestmentAssetType.OTHER];
      const openingDate = new Date(String(body.openingDate || ""));
      const priceAsOf = body.priceAsOf ? new Date(String(body.priceAsOf)) : undefined;
      if (!accountId || !allowedTypes.includes(assetType) || Number.isNaN(openingDate.getTime())) return NextResponse.json({ error: "Account, asset type, and a valid opening date are required." }, { status: 400 });
      return NextResponse.json(serialize(await createInvestmentOpeningPosition({
        accountId,
        name: String(body.name || ""),
        symbol: String(body.symbol || ""),
        assetType,
        unitName: String(body.unitName || ""),
        quantity: Number(body.quantity),
        averageBuyPrice: Number(body.averageBuyPrice),
        currentPrice: Number(body.currentPrice),
        openingDate,
        priceAsOf,
      })));
    }

    if (action === "investment.reset") {
      const confirmation = String(body.confirmation || "");
      if (confirmation !== "RESET INVESTMENT") return NextResponse.json({ error: "Confirmation text is required." }, { status: 400 });
      const result = await prisma.$transaction(async tx => {
        const accountIds = (await tx.investmentAccount.findMany({ select: { id: true } })).map(x => x.id);
        await tx.investmentCashMovement.deleteMany({ where: {} });
        await tx.investmentTransaction.deleteMany({ where: {} });
        await tx.investmentHolding.deleteMany({ where: {} });
        await tx.investmentCashAccount.deleteMany({ where: {} });
        await tx.investmentAccount.deleteMany({ where: {} });
        await tx.investmentFeeRule.deleteMany({ where: {} });
        await tx.investmentProvider.deleteMany({ where: {} });
        await tx.investmentAsset.deleteMany({ where: {} });
        return { accountsDeleted: accountIds.length };
      });
      return NextResponse.json(serialize({ ok: true, ...result }));
    }

    if (action === "account.create") {
      const rdnBankName = String(body.rdnBankName || "").trim();
      const rdnAccountNumber = String(body.rdnAccountNumber || "").trim();
      const buyFeePct = Number(body.buyFeePct || 0);
      const sellFeePct = Number(body.sellFeePct || 0);
      if (!Number.isFinite(buyFeePct) || buyFeePct < 0 || !Number.isFinite(sellFeePct) || sellFeePct < 0) return NextResponse.json({ error: "Trading fees cannot be negative." }, { status: 400 });
      const createCashAccount = body.createCashAccount !== false;
      const accountName = String(body.accountName || "").trim() || `${String(body.providerName || "").trim()}${rdnBankName ? ` · RDN ${rdnBankName}` : ""}`;
      const monthlyGoldFee = Number(body.monthlyGoldFee || 0);
      const goldFeeFrequency = body.goldFeeFrequency === "YEARLY" ? "YEARLY" : "MONTHLY";
      const goldFeeWithdrawalDate = String(body.goldFeeWithdrawalDate || "");
      if (!Number.isFinite(monthlyGoldFee) || monthlyGoldFee < 0) return NextResponse.json({ error: "Gold account fee cannot be negative." }, { status: 400 });
      if (goldFeeWithdrawalDate && (!/^\d{4}-\d{2}-\d{2}$/.test(goldFeeWithdrawalDate) || Number.isNaN(new Date(`${goldFeeWithdrawalDate}T12:00:00.000Z`).getTime()) || new Date(`${goldFeeWithdrawalDate}T12:00:00.000Z`).toISOString().slice(0, 10) !== goldFeeWithdrawalDate)) return NextResponse.json({ error: "Select a valid gold fee withdrawal date." }, { status: 400 });
      const investmentType = String(body.investmentType || InvestmentAssetType.STOCK) as InvestmentAssetType;
      if (!Object.values(InvestmentAssetType).includes(investmentType)) return NextResponse.json({ error: "Select a valid investment type." }, { status: 400 });
      const providerName = String(body.providerName || "").trim();
      if (!providerName || !accountName || !body.currencyId) return NextResponse.json({ error: "Provider, account name and currency are required." }, { status: 400 });
      const provider = await createInvestmentProvider({ name: providerName, countryCode: String(body.countryCode || "ID"), websiteUrl: body.websiteUrl ? String(body.websiteUrl) : undefined });
      await addDefaultFeeRules(provider.id);
      const account = await prisma.investmentAccount.create({ data: { providerId: provider.id, name: accountName, accountType: createCashAccount ? InvestmentAccountType.COMBINED : InvestmentAccountType.PORTFOLIO, currencyId: String(body.currencyId), accountNumberMasked: rdnAccountNumber || null, note: JSON.stringify({ investmentType, rdnBankName, rdnAccountNumber, buyFeePct, sellFeePct, monthlyGoldFee, goldFeeFrequency, goldFeeWithdrawalDate }) } });
      const cashAccount = createCashAccount ? await prisma.investmentCashAccount.create({ data: { accountId: account.id } }) : null;
      return NextResponse.json(serialize({ account, cashAccount }));
    }

    if (action === "account.update") {
      const accountId = String(body.accountId || "");
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId }, include: { provider: true, cashAccount: true, transactions: { select: { id: true }, take: 1 }, holdings: { select: { quantity: true }, take: 1 } } });
      if (!account) return NextResponse.json({ error: "Investment account not found." }, { status: 404 });
      const currencyId = String(body.currencyId || account.currencyId);
      if (currencyId !== account.currencyId && (account.transactions.length || account.holdings.length)) return NextResponse.json({ error: "Currency cannot be changed after the account has transactions or holdings." }, { status: 400 });
      const providerName = String(body.providerName || account.provider.name).trim();
      if (!providerName) return NextResponse.json({ error: "Provider name is required." }, { status: 400 });
      const rdnBankName = String(body.rdnBankName || "").trim();
      const rdnAccountNumber = String(body.rdnAccountNumber || "").trim();
      const buyFeePct = Number(body.buyFeePct || 0);
      const sellFeePct = Number(body.sellFeePct || 0);
      if (!Number.isFinite(buyFeePct) || buyFeePct < 0 || !Number.isFinite(sellFeePct) || sellFeePct < 0) return NextResponse.json({ error: "Trading fees cannot be negative." }, { status: 400 });
      const monthlyGoldFee = Number(body.monthlyGoldFee || 0);
      const goldFeeFrequency = body.goldFeeFrequency === "YEARLY" ? "YEARLY" : "MONTHLY";
      const goldFeeWithdrawalDate = String(body.goldFeeWithdrawalDate || "");
      if (!Number.isFinite(monthlyGoldFee) || monthlyGoldFee < 0) return NextResponse.json({ error: "Gold account fee cannot be negative." }, { status: 400 });
      if (goldFeeWithdrawalDate && (!/^\d{4}-\d{2}-\d{2}$/.test(goldFeeWithdrawalDate) || Number.isNaN(new Date(`${goldFeeWithdrawalDate}T12:00:00.000Z`).getTime()) || new Date(`${goldFeeWithdrawalDate}T12:00:00.000Z`).toISOString().slice(0, 10) !== goldFeeWithdrawalDate)) return NextResponse.json({ error: "Select a valid gold fee withdrawal date." }, { status: 400 });
      const investmentType = String(body.investmentType || investmentTypeFromNote(account.note)) as InvestmentAssetType;
      if (!Object.values(InvestmentAssetType).includes(investmentType)) return NextResponse.json({ error: "Select a valid investment type." }, { status: 400 });
      const updated = await prisma.$transaction(async tx => {
        const provider = await tx.investmentProvider.update({ where: { id: account.providerId }, data: { name: providerName, websiteUrl: body.websiteUrl ? String(body.websiteUrl).trim() : null } });
        const cashAccount = account.cashAccount || (body.createCashAccount === true ? await tx.investmentCashAccount.create({ data: { accountId: account.id } }) : null);
        return tx.investmentAccount.update({ where: { id: account.id }, data: { name: String(body.accountName || "").trim() || `${provider.name}${rdnBankName ? ` · RDN ${rdnBankName}` : ""}`, accountType: cashAccount ? InvestmentAccountType.COMBINED : InvestmentAccountType.PORTFOLIO, currencyId, accountNumberMasked: rdnAccountNumber || null, note: JSON.stringify({ investmentType, rdnBankName, rdnAccountNumber, buyFeePct, sellFeePct, monthlyGoldFee, goldFeeFrequency, goldFeeWithdrawalDate }) } });
      });
      return NextResponse.json(serialize(updated));
    }

    if (action === "account.close") {
      const accountId = String(body.accountId || "");
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId } });
      if (!account) return NextResponse.json({ error: "Investment account not found." }, { status: 404 });
      const updated = await prisma.investmentAccount.update({ where: { id: accountId }, data: { isActive: false } });
      return NextResponse.json(serialize(updated));
    }

    if (action === "account.delete") {
      const accountId = String(body.accountId || "");
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId }, include: { cashAccount: true, transactions: { select: { id: true }, take: 1 }, holdings: { select: { quantity: true }, take: 1 } } });
      if (!account) return NextResponse.json({ error: "Investment account not found." }, { status: 404 });
      if (account.transactions.length || account.holdings.some(h => !h.quantity.isZero()) || !account.cashAccount?.balance.isZero()) return NextResponse.json({ error: "Account has historical data or a non-zero RDN balance. Use Close Account instead of Delete." }, { status: 400 });
      await prisma.investmentAccount.delete({ where: { id: accountId } });
      return NextResponse.json({ ok: true });
    }

    if (action === "asset.create") {
      const asset = await prisma.investmentAsset.create({ data: { symbol: body.symbol ? String(body.symbol).trim().toUpperCase() : null, name: String(body.name).trim(), assetType: String(body.assetType) as InvestmentAssetType, countryCode: body.countryCode ? String(body.countryCode).toUpperCase() : null, currencyId: String(body.currencyId), unitName: String(body.unitName || "share").trim() } });
      return NextResponse.json(serialize(asset));
    }

    if (action === "asset.resolve") {
      const accountId = String(body.accountId || "");
      const symbol = String(body.symbol || "").trim().toUpperCase();
      const assetType = String(body.assetType || "STOCK") as InvestmentAssetType;
      const currencyId = String(body.currencyId || "");
      if (!accountId || !symbol || !currencyId) return NextResponse.json({ error: "Account, asset symbol and currency are required." }, { status: 400 });
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId }, include: { currency: true } });
      if (!account) return NextResponse.json({ error: "Investment account not found." }, { status: 404 });
      const countryCode = String(body.countryCode || body.market || (account.currency.code.toUpperCase() === "USD" ? "US" : "ID")).toUpperCase();
      const existing = await prisma.investmentAsset.findFirst({ where: { symbol, currencyId, countryCode, assetType } });
      if (existing) return NextResponse.json(serialize(existing));
      const asset = await prisma.investmentAsset.create({ data: { symbol, name: String(body.name || symbol).trim(), assetType, countryCode: ["STOCK", "ETF"].includes(assetType) ? countryCode : null, currencyId, unitName: String(body.unitName || (assetType === "STOCK" ? "share" : "unit")).trim() } });
      return NextResponse.json(serialize(asset));
    }

    if (action === "dividend.create" || action === "dividend.update") {
      const accountId = String(body.accountId || "");
      const assetId = String(body.assetId || "");
      const amount = Number(body.amount || 0);
      const transactionDate = new Date(body.transactionDate);
      if (!accountId || !assetId || !Number.isFinite(amount) || amount <= 0 || Number.isNaN(transactionDate.getTime())) return NextResponse.json({ error: "Valid account, asset, amount and date are required." }, { status: 400 });
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId }, include: { cashAccount: true } });
      if (!account) return NextResponse.json({ error: "Investment account not found." }, { status: 404 });
      const data = { accountId, assetId, transactionType: InvestmentTransactionType.DIVIDEND, transactionDate, quantity: new D(0), unitPrice: new D(0), grossAmount: new D(amount), feeAmount: new D(0), taxAmount: new D(0), otherCharges: new D(0), totalCashAmount: new D(amount), netCashAmount: new D(amount), costBasisAmount: new D(0), currencyId: account.currencyId, fundingCashAccountId: account.cashAccount?.id };
      if (action === "dividend.update") {
        const transactionId = String(body.transactionId || "");
        const existing = await prisma.investmentTransaction.findUnique({ where: { id: transactionId } });
        if (!existing || existing.transactionType !== InvestmentTransactionType.DIVIDEND) return NextResponse.json({ error: "Dividend transaction not found." }, { status: 404 });
        const result = await prisma.$transaction(async tx => {
          const delta = new D(amount).minus(existing.netCashAmount);
          if (account.cashAccount) await tx.investmentCashAccount.update({ where: { id: account.cashAccount.id }, data: { balance: { increment: delta } } });
          return tx.investmentTransaction.update({ where: { id: transactionId }, data });
        });
        return NextResponse.json(serialize(result));
      }
      const result = await prisma.$transaction(async tx => {
        const transaction = await tx.investmentTransaction.create({ data });
        if (account.cashAccount) await tx.investmentCashAccount.update({ where: { id: account.cashAccount.id }, data: { balance: { increment: amount } } });
        return transaction;
      });
      return NextResponse.json(serialize(result));
    }

    if (action === "dividend.delete") {
      const transactionId = String(body.transactionId || "");
      const target = await prisma.investmentTransaction.findUnique({ where: { id: transactionId }, include: { account: { include: { cashAccount: true } } } });
      if (!target || target.transactionType !== InvestmentTransactionType.DIVIDEND) return NextResponse.json({ error: "Dividend transaction not found." }, { status: 404 });
      await prisma.$transaction(async tx => {
        if (target.account.cashAccount) await tx.investmentCashAccount.update({ where: { id: target.account.cashAccount.id }, data: { balance: { decrement: target.netCashAmount } } });
        await tx.investmentTransaction.delete({ where: { id: target.id } });
      });
      return NextResponse.json({ ok: true });
    }

    if (action === "transaction.create") {
      const account = await prisma.investmentAccount.findUnique({ where: { id: String(body.accountId) }, include: { cashAccount: true } });
      if (!account || !account.isActive) return NextResponse.json({ error: "Investment account not found or already closed." }, { status: 400 });
      return NextResponse.json(serialize(await createInvestmentTransactionV3({ ...body, transactionType: String(body.transactionType) as "BUY" | "SELL", transactionDate: new Date(body.transactionDate), quantity: Number(body.quantity), unitPrice: Number(body.unitPrice), feeAmount: Number(body.feeAmount || 0), taxAmount: Number(body.taxAmount || 0), otherCharges: Number(body.otherCharges || 0), fundingCashAccountId: body.fundingCashAccountId || (!body.fundingWalletId ? account.cashAccount?.id : undefined), fundingWalletId: body.fundingWalletId ? String(body.fundingWalletId) : undefined, sourceLotId: body.sourceLotId ? String(body.sourceLotId) : undefined })));
    }

    if (action === "gold.monthlyFee.record") {
      const accountId = String(body.accountId || "");
      const period = body.period === "YEARLY" ? "YEARLY" : "MONTHLY";
      const periodKey = String(body.periodKey || body.month || "");
      const defaultWithdrawalDate = `${periodKey}${period === "YEARLY" ? "-01-01" : "-01"}`;
      const withdrawalDate = String(body.withdrawalDate || defaultWithdrawalDate);
      const amount = Number(body.amount || 0);
      const paymentMethod = body.paymentMethod === "GOLD_BALANCE" ? "GOLD_BALANCE" : "WALLET";
      const goldQuantity = Number(body.goldQuantity || 0);
      const fundingWalletId = String(body.fundingWalletId || "");
      const fundingCashAccountId = String(body.fundingCashAccountId || "");
      const validPeriodKey = period === "YEARLY" ? /^\d{4}$/.test(periodKey) : /^\d{4}-\d{2}$/.test(periodKey);
      if (!validPeriodKey || !Number.isFinite(amount) || amount <= 0 || (paymentMethod === "WALLET" && !fundingWalletId && !fundingCashAccountId) || (paymentMethod === "GOLD_BALANCE" && (!Number.isFinite(goldQuantity) || goldQuantity <= 0))) return NextResponse.json({ error: "Account, valid fee period, positive fee amount, and payment details are required." }, { status: 400 });
      if (period === "MONTHLY") {
        const monthNumber = Number(periodKey.slice(5, 7));
        if (monthNumber < 1 || monthNumber > 12) return NextResponse.json({ error: "Select a valid fee month." }, { status: 400 });
      }
      const date = new Date(`${withdrawalDate}T12:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(withdrawalDate) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== withdrawalDate) return NextResponse.json({ error: "Select a valid fee withdrawal date." }, { status: 400 });
      if (period === "MONTHLY" ? withdrawalDate.slice(0, 7) !== periodKey : withdrawalDate.slice(0, 4) !== periodKey) return NextResponse.json({ error: "The fee withdrawal date must fall within the selected fee period." }, { status: 400 });
      const marker = `__OKANE_GOLD_FEE__:${period}:${periodKey}`;
      const legacyMarker = period === "MONTHLY" ? `__OKANE_GOLD_MONTHLY_FEE__:${periodKey}` : null;
      const account = await prisma.investmentAccount.findUnique({ where: { id: accountId }, include: { holdings: { where: { quantity: { gt: 0 } }, include: { asset: true } } } });
      if (!account || !account.isActive) return NextResponse.json({ error: "Active investment account not found." }, { status: 404 });
      const goldHolding = account.holdings.find((holding) => holding.asset.assetType === InvestmentAssetType.GOLD && holding.asset.currencyId === account.currencyId);
      if (!goldHolding) return NextResponse.json({ error: "This account does not have a gold holding yet." }, { status: 400 });
      const duplicate = await prisma.investmentTransaction.findFirst({ where: { accountId, transactionType: InvestmentTransactionType.FEE, OR: [{ note: { contains: marker } }, ...(legacyMarker ? [{ note: { contains: legacyMarker } }] : [])] }, select: { id: true } });
      if (duplicate) return NextResponse.json({ error: `Gold fee for ${periodKey} has already been recorded.` }, { status: 409 });
      if (paymentMethod === "GOLD_BALANCE") {
        const result = await createGoldBalanceFee({ accountId, transactionDate: date, amount, quantity: goldQuantity, note: `${marker} ${period === "YEARLY" ? "Yearly" : "Monthly"} gold account fee deducted from gold balance __OKANE_GOLD_BALANCE_FEE__` });
        return NextResponse.json(serialize(result));
      }
      const result = await prisma.$transaction(async (tx) => {
        let wallet = null;
        let cash = null;
        if (fundingWalletId) {
          wallet = await tx.wallet.findUnique({ where: { id: fundingWalletId } });
          if (!wallet || !wallet.isActive || wallet.currencyId !== account.currencyId) throw new Error("Select an active wallet in the same currency as the investment account.");
          if (wallet.currentBalance.lt(amount)) throw new Error(`Insufficient wallet balance to pay the ${period.toLowerCase()} fee.`);
          await tx.wallet.update({ where: { id: wallet.id }, data: { currentBalance: { decrement: amount } } });
        } else {
          cash = await tx.investmentCashAccount.findUnique({ where: { id: fundingCashAccountId }, include: { account: true } });
          if (!cash || cash.account.currencyId !== account.currencyId || cash.account.providerId !== account.providerId) throw new Error("Selected investment cash account is not compatible.");
          if (cash.balance.lt(amount)) throw new Error(`Insufficient investment cash to pay the ${period.toLowerCase()} fee.`);
          await tx.investmentCashAccount.update({ where: { id: cash.id }, data: { balance: { decrement: amount } } });
        }
        const fee = new D(amount);
        const description = period === "YEARLY" ? "Yearly" : "Monthly";
        const transaction = await tx.investmentTransaction.create({ data: { accountId, assetId: goldHolding.assetId, transactionType: InvestmentTransactionType.FEE, transactionDate: date, quantity: new D(0), unitPrice: new D(0), grossAmount: fee, feeAmount: fee, taxAmount: new D(0), otherCharges: new D(0), totalCashAmount: fee, netCashAmount: fee.neg(), costBasisAmount: new D(0), currencyId: account.currencyId, fundingWalletId: wallet?.id ?? null, fundingCashAccountId: cash?.id ?? null, note: `${marker} ${description} gold account fee` } });
        if (cash) await tx.investmentCashMovement.create({ data: { cashAccountId: cash.id, movementType: "ADJUSTMENT", amount: fee, movementDate: date, investmentTransactionId: transaction.id, note: marker } });
        return transaction;
      });
      return NextResponse.json(serialize(result));
    }

    if (action === "gold.transaction.update") {
      const transactionId = String(body.transactionId || "");
      const quantity = Number(body.quantity || 0);
      const totalAmount = Number(body.totalAmount || 0);
      const transactionDate = new Date(body.transactionDate);
      if (!transactionId || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(totalAmount) || totalAmount <= 0 || Number.isNaN(transactionDate.getTime())) return NextResponse.json({ error: "Tanggal, jumlah gram, dan harga total harus valid." }, { status: 400 });
      const target = await prisma.investmentTransaction.findUnique({ where: { id: transactionId }, include: { account: { include: { provider: true } }, asset: true, holding: true, cashMovements: true } });
      if (!target || target.transactionType !== InvestmentTransactionType.BUY || target.asset.assetType !== InvestmentAssetType.GOLD || !target.account.provider.name.toLowerCase().includes("brimo")) return NextResponse.json({ error: "Transaksi pembelian emas BRImo tidak ditemukan." }, { status: 404 });
      const note = target.note || "";
      const lotMarker = "__OKANE_LOT__";
      const lotStart = note.indexOf(lotMarker);
      let lotId = target.id;
      if (lotStart >= 0) {
        try { const raw = note.slice(lotStart + lotMarker.length); const end = raw.indexOf("}"); lotId = (JSON.parse(end >= 0 ? raw.slice(0, end + 1) : raw) as { lotId?: string }).lotId || target.id; } catch { /* Fall back to transaction id for older lots. */ }
      }
      const sales = await prisma.investmentTransaction.findMany({ where: { accountId: target.accountId, assetId: target.assetId, transactionType: InvestmentTransactionType.SELL }, select: { note: true } });
      if (sales.some(sale => (sale.note || "").includes(`\"lotId\":\"${lotId}\"`))) return NextResponse.json({ error: "Pembelian ini sudah terkait dengan penjualan. Hapus atau koreksi penjualannya terlebih dahulu." }, { status: 409 });
      const total = new D(totalAmount).toDecimalPlaces(2);
      const grams = new D(quantity);
      const unitPrice = total.div(grams);
      const result = await prisma.$transaction(async tx => {
        const holding = target.holdingId ? await tx.investmentHolding.findUnique({ where: { id: target.holdingId } }) : null;
        if (holding && holding.quantity.lt(target.quantity)) throw new Error("Pembelian ini tidak dapat diedit karena gram emasnya sudah terpakai.");
        const cashDelta = total.minus(target.totalCashAmount);
        let updatedNote = target.note;
        if (target.fundingWalletId) {
          const wallet = await tx.wallet.findUnique({ where: { id: target.fundingWalletId } });
          if (!wallet) throw new Error("Wallet pembayaran tidak ditemukan.");
          const previouslyApplied = walletBalanceWasApplied(target.note, !wallet.balanceAsOf || target.createdAt > wallet.balanceAsOf);
          const now = new Date();
          const shouldApply = affectsCurrentWalletBalance(transactionDate, now, wallet.balanceAsOf);
          const walletAdjustment = (previouslyApplied ? target.totalCashAmount : new D(0)).minus(shouldApply ? total : new D(0));
          if (walletAdjustment.lt(0) && wallet.currentBalance.lt(walletAdjustment.neg())) throw new Error("Saldo wallet tidak cukup untuk menambah nilai pembelian.");
          if (!walletAdjustment.isZero()) await tx.wallet.update({ where: { id: wallet.id }, data: { currentBalance: walletAdjustment.gt(0) ? { increment: walletAdjustment } : { decrement: walletAdjustment.neg() } } });
          updatedNote = withWalletBalanceMeta(target.note, shouldApply);
        } else if (target.fundingCashAccountId) {
          const cash = await tx.investmentCashAccount.findUnique({ where: { id: target.fundingCashAccountId } });
          if (!cash) throw new Error("Saldo kas investasi tidak ditemukan.");
          if (cashDelta.gt(0) && cash.balance.lt(cashDelta)) throw new Error("Saldo kas tidak cukup untuk menambah nilai pembelian.");
          await tx.investmentCashAccount.update({ where: { id: cash.id }, data: { balance: cashDelta.gt(0) ? { decrement: cashDelta } : { increment: cashDelta.neg() } } });
        }
        if (holding) await tx.investmentHolding.update({ where: { id: holding.id }, data: { quantity: holding.quantity.minus(target.quantity).plus(grams), costBasis: holding.costBasis.minus(target.costBasisAmount).plus(total) } });
        await tx.investmentCashMovement.updateMany({ where: { investmentTransactionId: target.id }, data: { amount: total, movementDate: transactionDate } });
        return tx.investmentTransaction.update({ where: { id: target.id }, data: { transactionDate, quantity: grams, unitPrice, grossAmount: total, feeAmount: new D(0), taxAmount: new D(0), otherCharges: new D(0), totalCashAmount: total, netCashAmount: total.neg(), costBasisAmount: total, note: updatedNote } });
      });
      return NextResponse.json(serialize(result));
    }

    if (action === "gold.balanceFee.delete") {
      const transactionId = String(body.transactionId || "");
      if (!transactionId) return NextResponse.json({ error: "transactionId is required." }, { status: 400 });
      return NextResponse.json(serialize(await deleteGoldBalanceFee(transactionId)));
    }

    if (action === "transaction.delete") {
      const transactionId = String(body.transactionId || "");
      if (!transactionId) return NextResponse.json({ error: "transactionId is required." }, { status: 400 });
      const result = await prisma.$transaction(async tx => {
        // The UI normally sends the BUY transaction id. Also accept the internal
        // lot id so imported/manual ledger rows remain deletable even when the
        // source row was reconstructed from its lot metadata.
        let target = await tx.investmentTransaction.findUnique({ where: { id: transactionId }, include: { account: true, asset: true, holding: true, cashMovements: true } });
        if (!target) {
          const candidates = await tx.investmentTransaction.findMany({
            where: { transactionType: InvestmentTransactionType.BUY },
            include: { account: true, asset: true, holding: true, cashMovements: true },
          });
          target = candidates.find((candidate) => {
            const note = candidate.note || "";
            const marker = "__OKANE_LOT__";
            const start = note.indexOf(marker);
            if (start < 0) return false;
            try {
              const raw = note.slice(start + marker.length);
              const end = raw.indexOf("}");
              const parsed = JSON.parse(end >= 0 ? raw.slice(0, end + 1) : raw) as { lotId?: string };
              return parsed.lotId === transactionId;
            } catch {
              return false;
            }
          }) || null;
        }
        if (!target) throw new Error("Investment transaction not found.");
        if (target.transactionType !== InvestmentTransactionType.BUY) throw new Error("Only BUY lot rows can be deleted from this ledger.");
        const marker = "__OKANE_LOT__";
        const note = target.note || "";
        const start = note.indexOf(marker);
        let lotId = target.id;
        if (start >= 0) {
          try {
            const raw = note.slice(start + marker.length);
            const end = raw.indexOf("}");
            const parsed = JSON.parse(end >= 0 ? raw.slice(0, end + 1) : raw) as { lotId?: string };
            if (parsed.lotId) lotId = parsed.lotId;
          } catch {}
        }
        const sells = await tx.investmentTransaction.findMany({ where: { accountId: target.accountId, assetId: target.assetId, transactionType: InvestmentTransactionType.SELL } });
        const linked = sells.some(s => (s.note || "").includes(`\"lotId\":\"${lotId}\"`));
        if (linked) throw new Error("This purchase lot has linked sales. Delete or reverse those sales first.");
        const holding = target.holdingId ? await tx.investmentHolding.findUnique({ where: { id: target.holdingId } }) : null;
        if (holding && holding.quantity.lt(target.quantity)) throw new Error("This purchase cannot be deleted because its quantity has already been consumed.");
        if (target.fundingCashAccountId) {
          const cash = await tx.investmentCashAccount.findUnique({ where: { id: target.fundingCashAccountId } });
          if (!cash) throw new Error("Investment cash account not found.");
          await tx.investmentCashAccount.update({ where: { id: cash.id }, data: { balance: { increment: target.totalCashAmount } } });
        } else if (target.fundingWalletId) {
          const wallet = await tx.wallet.findUnique({ where: { id: target.fundingWalletId } });
          if (!wallet) throw new Error("Funding wallet not found.");
          const wasApplied = walletBalanceWasApplied(target.note, !wallet.balanceAsOf || target.createdAt > wallet.balanceAsOf);
          if (wasApplied) await tx.wallet.update({ where: { id: wallet.id }, data: { currentBalance: { increment: target.totalCashAmount } } });
        }
        if (holding) await tx.investmentHolding.update({ where: { id: holding.id }, data: { quantity: holding.quantity.minus(target.quantity), costBasis: holding.costBasis.minus(target.costBasisAmount) } });
        await tx.investmentCashMovement.deleteMany({ where: { investmentTransactionId: target.id } });
        await tx.investmentTransaction.delete({ where: { id: target.id } });
        return { id: target.id };
      });
      return NextResponse.json(serialize(result));
    }

    if (action === "cash.setBalance") return NextResponse.json(serialize(await setInvestmentCashBalance({ cashAccountId: String(body.cashAccountId), balance: Number(body.balance), date: new Date(body.date), note: body.note ? String(body.note) : undefined })));
    if (action === "market.refresh") return NextResponse.json(serialize(await refreshInvestmentStockPrices({ accountId: body.accountId ? String(body.accountId) : undefined, staleAfterMinutes: Number.isFinite(Number(body.staleAfterMinutes)) ? Math.max(0, Number(body.staleAfterMinutes)) : 0 })));
    return NextResponse.json({ error: "Unknown investment v2 action." }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Investment v2 operation failed." }, { status: 400 });
  }
}
