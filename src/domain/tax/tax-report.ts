import {
  applyTrade,
  averageCost,
  emptyPosition,
  type Position,
  sortLedger,
  ZERO_POSITION_EPSILON,
} from "@/domain/portfolio/position";
import type { LedgerEntry } from "@/domain/portfolio/types";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { estimateSettlementDate } from "./settlement";

const TAX_RATE = 0.15;
/** When Lei 14.754/2023 took effect; earlier years had monthly rules. */
export const FIRST_ANNUAL_TAX_YEAR = 2024;

export interface AssetSummary {
  symbol: string;
  quantity: number;
  totalCostBrl: number;
  avgCostBrl: number;
  prevYearTotalCostBrl: number;
  variationBrl: number;
}

export interface CapitalGainEvent {
  /** Trade date. */
  date: Date;
  /** Estimated; sets the exchange rate and the year the sale is taxed in. */
  settlementDate: Date;
  symbol: string;
  quantity: number;
  saleValueBrl: number;
  /** Null for an uncovered sale: part of its cost was never recorded. */
  costBrl: number | null;
  gainLossBrl: number | null;
}

/** Dividends of one symbol in one currency. */
export interface DividendSummary {
  symbol: string;
  currency: string;
  /** In `currency`, before withholding, like `taxWithheld`. */
  gross: number;
  grossBrl: number;
  taxWithheld: number;
  taxWithheldBrl: number;
}

/**
 * Taxable result of one asset in the year, calculated like the IRPF program:
 * each asset uses its own credit before losses offset other assets. The last
 * three fields are null for years before the annual regime.
 */
export interface AssetTaxResult {
  symbol: string;
  /** Gains minus losses. */
  salesGainBrl: number;
  /** Before withholding. */
  dividendsBrl: number;
  incomeBrl: number;
  /** Withheld abroad, whether or not it gives a credit. */
  foreignTaxBrl: number;
  isWithholdingRefundable: boolean;
  /** 15% of a positive income, before the credit. */
  taxBrl: number | null;
  /** Limited to `taxBrl`; zero if the withheld tax is refundable abroad. */
  foreignTaxCreditBrl: number | null;
  /** Income not covered by the credit, or the loss if negative. */
  resultBrl: number | null;
}

export interface PtaxEvent {
  date: Date;
  /** Day of the exchange rate: the settlement of a sale, or else `date`. */
  rateDate: Date;
  type: TransactionType;
  symbol: string;
  currency: string;
  /** In `currency`: fees included, before tax withheld from a dividend. */
  amount: number;
  ptaxRate: number;
  brlValue: number;
  /** Tax withheld from a dividend, which has its own rate. Null for trades. */
  taxWithheld: number | null;
  taxPtaxRate: number | null;
  taxWithheldBrl: number | null;
}

export interface MissingRate {
  symbol: string;
  date: Date;
  /** Day of the missing rate. A sale has none until it settles. */
  rateDate: Date;
  type: TransactionType;
  currency: string;
}

/** A sale of more shares than were recorded, so its full cost is unknown. */
export interface UncoveredSale {
  symbol: string;
  date: Date;
  quantity: number;
  /** Shares recorded just before the sale. */
  heldQuantity: number;
}

/**
 * Yearly totals. They leave out `missingRates` symbols and the gain of
 * `uncoveredSales`. Tax is null for years before the annual regime.
 */
export interface TaxTotals {
  costBrl: number;
  prevYearCostBrl: number;
  /** Gains minus losses; negative in a losing year. */
  salesNetGainBrl: number;
  dividendsGrossBrl: number;
  taxWithheldBrl: number;
  foreignTaxCreditBrl: number | null;
  /** Sum of the assets' results: losses offset any foreign income. */
  resultBrl: number | null;
  /** Unused losses of earlier years, from 2024 on, as a positive number. */
  previousLossesBrl: number | null;
  /** `resultBrl` minus `previousLossesBrl`, never below zero. */
  taxableBrl: number | null;
  taxOwedBrl: number | null;
  lossCarriedForwardBrl: number | null;
}

/** A dividend that may have been paid in the following year. */
export interface YearEndTransaction {
  symbol: string;
  date: Date;
  type: TransactionType;
}

export interface TaxReport {
  assets: AssetSummary[];
  capitalGains: CapitalGainEvent[];
  dividends: DividendSummary[];
  assetResults: AssetTaxResult[];
  totals: TaxTotals;
  /** The rate and result of every conversion of the base year. */
  ptaxHistory: PtaxEvent[];
  /** Transactions without a PTAX rate. Their symbols are left out above. */
  missingRates: MissingRate[];
  /** Up to the end of the base year; earlier ones also affect balances. */
  uncoveredSales: UncoveredSale[];
  /** From the end of the base year and of the year before it. */
  yearEndTransactions: YearEndTransaction[];
}

/** BRL per unit of foreign currency. */
export interface PtaxQuote {
  buy: number;
  sell: number;
}

interface TrackedAsset {
  /** After every recorded trade, settled or not. */
  position: Position;
  /** Cost basis at the end of the year before the base year. */
  prevYearCost: number;
  /** Sold in the base year but settled later, so still held on December 31. */
  unsettled: Position;
}

/** What one asset earned in one year, in BRL. */
interface AssetIncome {
  salesGain: number;
  dividends: number;
  foreignTax: number;
}

/**
 * Yearly report for the Brazilian income tax return, in BRL. Expects the
 * transactions of non-BRL accounts up to the end of `baseYear`. Tax withheld
 * from `refundableSymbols` can be recovered abroad, so it gives no credit.
 */
export function buildTaxReport<T extends LedgerEntry>(
  baseYear: number,
  transactions: readonly T[],
  rateFor: (transaction: T) => PtaxQuote | null,
  refundableSymbols: ReadonlySet<string> = new Set(),
): TaxReport {
  const ledger = sortLedger(transactions).map((tx) => {
    const year = rateDateOf(tx).getUTCFullYear();
    return {
      tx,
      quote: rateFor(tx),
      year,
      // Earlier years of the annual regime can leave losses to carry forward.
      hasIncome:
        year === baseYear ||
        (year >= FIRST_ANNUAL_TAX_YEAR && year < baseYear),
    };
  });

  // Older sales and dividends are never converted, so they need no rate.
  const missingRates = ledger
    .filter(
      ({ tx, quote, hasIncome }) =>
        quote === null && (tx.type === "BUY" || hasIncome),
    )
    .map(({ tx }) => ({
      symbol: tx.symbol,
      date: tx.date,
      rateDate: rateDateOf(tx),
      type: tx.type,
      currency: tx.account.currency,
    }));
  const omittedSymbols = new Set(missingRates.map(({ symbol }) => symbol));

  const assets = new Map<string, TrackedAsset>();
  const dividends = new Map<string, DividendSummary>();
  const incomeByYear = new Map<number, Map<string, AssetIncome>>();
  const capitalGains: CapitalGainEvent[] = [];
  const uncoveredSales: UncoveredSale[] = [];
  const ptaxHistory: PtaxEvent[] = [];

  for (const { tx, quote, year, hasIncome } of ledger) {
    if (omittedSymbols.has(tx.symbol)) continue;
    const inBaseYear = year === baseYear;
    // Null only for the older sales and dividends that are never converted.
    const rate = quote ? pickRate(tx.type, year, quote) : 0;
    const taxRate = quote?.buy ?? 0;
    const getIncome = () =>
      getOrCreate(
        getOrCreate(incomeByYear, year, () => new Map<string, AssetIncome>()),
        tx.symbol,
        () => ({ salesGain: 0, dividends: 0, foreignTax: 0 }),
      );

    if (tx.type !== "DIVIDEND") {
      const asset = getOrCreate(assets, tx.symbol, () => ({
        position: emptyPosition(),
        prevYearCost: 0,
        unsettled: emptyPosition(),
      }));
      const heldQuantity = asset.position.shares;
      const isUncovered =
        tx.type === "SELL" &&
        tx.quantity > heldQuantity + ZERO_POSITION_EPSILON;
      if (isUncovered) {
        const { symbol, date, quantity } = tx;
        uncoveredSales.push({ symbol, date, quantity, heldQuantity });
      }
      const heldCost = asset.position.cost;
      const releasedCost = applyTrade(asset.position, tx, rate);
      clearIfSoldOut(asset.position);

      const isTradedBefore = tx.date.getUTCFullYear() < baseYear;
      if (isTradedBefore && year < baseYear) {
        asset.prevYearCost += asset.position.cost - heldCost;
      } else if (!isTradedBefore && year > baseYear) {
        asset.unsettled.shares += heldQuantity - asset.position.shares;
        asset.unsettled.cost += heldCost - asset.position.cost;
      }
      if (tx.type === "SELL" && hasIncome) {
        const gain = toCapitalGain(tx, rate, isUncovered ? null : releasedCost);
        getIncome().salesGain += gain.gainLossBrl ?? 0;
        if (inBaseYear) capitalGains.push(gain);
      }
    } else if (hasIncome) {
      const gross = foreignValue(tx);
      const income = getIncome();
      income.dividends += gross * rate;
      income.foreignTax += withheldTax(tx) * taxRate;
      if (inBaseYear) {
        const { currency } = tx.account;
        const total = getOrCreate(dividends, `${tx.symbol}|${currency}`, () =>
          emptyDividend(tx.symbol, currency),
        );
        addDividend(total, tx, rate, taxRate);
      }
    }

    if (inBaseYear) ptaxHistory.push(toPtaxEvent(tx, rate, taxRate));
  }

  const resultsOf = (year: number) =>
    [...(incomeByYear.get(year) ?? [])]
      .map(([symbol, income]) =>
        toAssetResult(symbol, income, year, refundableSymbols.has(symbol)),
      )
      .sort(bySymbol);

  let previousLosses = 0;
  for (let year = FIRST_ANNUAL_TAX_YEAR; year < baseYear; year++) {
    const { lossCarriedForward } = settleYear(resultsOf(year), previousLosses);
    previousLosses = lossCarriedForward;
  }

  const assetSummaries = summarizeAssets(assets);
  const assetResults = resultsOf(baseYear);
  return {
    assets: assetSummaries,
    capitalGains,
    dividends: [...dividends.values()].sort(
      (a, b) => bySymbol(a, b) || a.currency.localeCompare(b.currency),
    ),
    assetResults,
    totals: {
      costBrl: sumOf(assetSummaries, (asset) => asset.totalCostBrl),
      prevYearCostBrl: sumOf(
        assetSummaries,
        (asset) => asset.prevYearTotalCostBrl,
      ),
      salesNetGainBrl: sumOf(assetResults, (asset) => asset.salesGainBrl),
      dividendsGrossBrl: sumOf(assetResults, (asset) => asset.dividendsBrl),
      taxWithheldBrl: sumOf(assetResults, (asset) => asset.foreignTaxBrl),
      ...taxTotals(baseYear, assetResults, previousLosses),
    },
    ptaxHistory,
    missingRates,
    uncoveredSales,
    yearEndTransactions: ledger
      .filter(({ tx, year }) => year >= baseYear - 1 && mayArriveNextYear(tx))
      .map(({ tx: { symbol, date, type } }) => ({ symbol, date, type })),
  };
}

function toAssetResult(
  symbol: string,
  { salesGain, dividends, foreignTax }: AssetIncome,
  year: number,
  isWithholdingRefundable: boolean,
): AssetTaxResult {
  const income = salesGain + dividends;
  const tax = Math.max(income, 0) * TAX_RATE;
  const credit = isWithholdingRefundable ? 0 : Math.min(foreignTax, tax);
  const isTaxed = year >= FIRST_ANNUAL_TAX_YEAR;
  // The part of the income whose tax the credit already pays leaves the base.
  const result =
    income > 0 && credit === tax ? 0 : income - credit / TAX_RATE;
  return {
    symbol,
    salesGainBrl: salesGain,
    dividendsBrl: dividends,
    incomeBrl: income,
    foreignTaxBrl: foreignTax,
    isWithholdingRefundable,
    taxBrl: isTaxed ? tax : null,
    foreignTaxCreditBrl: isTaxed ? credit : null,
    resultBrl: isTaxed ? result : null,
  };
}

/** Results of all assets offset each other, and then earlier losses apply. */
function settleYear(
  results: readonly AssetTaxResult[],
  previousLosses: number,
) {
  const result = sumOf(results, (asset) => asset.resultBrl);
  const balance = result - previousLosses;
  return {
    result,
    taxable: Math.max(balance, 0),
    lossCarriedForward: Math.max(-balance, 0),
  };
}

function taxTotals(
  baseYear: number,
  results: readonly AssetTaxResult[],
  previousLosses: number,
) {
  if (baseYear < FIRST_ANNUAL_TAX_YEAR) {
    return {
      foreignTaxCreditBrl: null,
      resultBrl: null,
      previousLossesBrl: null,
      taxableBrl: null,
      taxOwedBrl: null,
      lossCarriedForwardBrl: null,
    };
  }
  const { result, taxable, lossCarriedForward } = settleYear(
    results,
    previousLosses,
  );
  return {
    foreignTaxCreditBrl: sumOf(results, (asset) => asset.foreignTaxCreditBrl),
    resultBrl: result,
    previousLossesBrl: previousLosses,
    taxableBrl: taxable,
    taxOwedBrl: taxable * TAX_RATE,
    lossCarriedForwardBrl: lossCarriedForward,
  };
}

/**
 * The day whose PTAX rate converts a transaction, and whose year taxes it.
 * Income counts when it is received, so a sale waits for its settlement.
 */
export function rateDateOf({
  type,
  symbol,
  date,
}: Pick<LedgerEntry, "type" | "symbol" | "date">): Date {
  return type === "SELL" ? estimateSettlementDate(symbol, date) : date;
}

/** Imported dividends carry the ex-date, which can be weeks before payment. */
function mayArriveNextYear({ type, date }: LedgerEntry): boolean {
  return type === "DIVIDEND" && date.getUTCMonth() === 11;
}

function sumOf<T>(
  items: readonly T[],
  pick: (item: T) => number | null,
): number {
  return items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
}

/**
 * Lei 14.754/2023, art. 15: the PTAX sell rate for every amount except foreign
 * tax, which uses the buy rate (art. 4, § 2). Before 2024, sales and dividends
 * used the buy rate.
 */
function pickRate(
  type: TransactionType,
  year: number,
  { buy, sell }: PtaxQuote,
): number {
  return type === "BUY" || year >= FIRST_ANNUAL_TAX_YEAR ? sell : buy;
}

/** Selling more than is recorded must not carry a negative position forward. */
function clearIfSoldOut(position: Position) {
  if (position.shares > ZERO_POSITION_EPSILON) return;
  position.shares = 0;
  position.cost = 0;
}

/** Amount in the account currency: fees add to a cost and reduce proceeds. */
function foreignValue(tx: LedgerEntry): number {
  const gross = tx.quantity * tx.unitPrice;
  if (tx.type === "BUY") return gross + tx.fee;
  if (tx.type === "SELL") return gross - tx.fee;
  return gross;
}

/** In the account currency. */
function withheldTax(tx: LedgerEntry): number {
  return foreignValue(tx) * (tx.nraTax ?? 0);
}

function toPtaxEvent(
  tx: LedgerEntry,
  rate: number,
  taxRate: number,
): PtaxEvent {
  const amount = foreignValue(tx);
  const taxWithheld = tx.type === "DIVIDEND" ? withheldTax(tx) : null;
  return {
    date: tx.date,
    rateDate: rateDateOf(tx),
    type: tx.type,
    symbol: tx.symbol,
    currency: tx.account.currency,
    amount,
    ptaxRate: rate,
    brlValue: amount * rate,
    taxWithheld,
    taxPtaxRate: taxWithheld === null ? null : taxRate,
    taxWithheldBrl: taxWithheld === null ? null : taxWithheld * taxRate,
  };
}

function toCapitalGain(
  tx: LedgerEntry,
  rate: number,
  costBrl: number | null,
): CapitalGainEvent {
  const saleValueBrl = foreignValue(tx) * rate;
  return {
    date: tx.date,
    settlementDate: rateDateOf(tx),
    symbol: tx.symbol,
    quantity: tx.quantity,
    saleValueBrl,
    costBrl,
    gainLossBrl: costBrl === null ? null : saleValueBrl - costBrl,
  };
}

function emptyDividend(symbol: string, currency: string): DividendSummary {
  return {
    symbol,
    currency,
    gross: 0,
    grossBrl: 0,
    taxWithheld: 0,
    taxWithheldBrl: 0,
  };
}

function addDividend(
  total: DividendSummary,
  tx: LedgerEntry,
  rate: number,
  taxRate: number,
) {
  const gross = foreignValue(tx);
  const taxWithheld = withheldTax(tx);
  total.gross += gross;
  total.grossBrl += gross * rate;
  total.taxWithheld += taxWithheld;
  total.taxWithheldBrl += taxWithheld * taxRate;
}

/** Assets held at the end of either the base year or the year before it. */
function summarizeAssets(
  assets: ReadonlyMap<string, TrackedAsset>,
): AssetSummary[] {
  return [...assets]
    .map(([symbol, { position, unsettled, prevYearCost }]) => ({
      symbol,
      prevYearCost,
      closing: {
        shares: position.shares + unsettled.shares,
        cost: position.cost + unsettled.cost,
      },
    }))
    .filter(
      ({ closing, prevYearCost }) =>
        closing.shares > 0 || prevYearCost > ZERO_POSITION_EPSILON,
    )
    .map(({ symbol, closing, prevYearCost }) => ({
      symbol,
      quantity: closing.shares,
      totalCostBrl: closing.cost,
      avgCostBrl: averageCost(closing),
      prevYearTotalCostBrl: prevYearCost,
      variationBrl: closing.cost - prevYearCost,
    }))
    .sort(bySymbol);
}

function bySymbol(a: { symbol: string }, b: { symbol: string }): number {
  return a.symbol.localeCompare(b.symbol);
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}
