import {
  applyTrade,
  averageCost,
  emptyPosition,
  type Position,
  sortLedger,
  ZERO_POSITION_EPSILON,
} from "@/domain/portfolio/position";
import type { LedgerEntry } from "@/domain/portfolio/types";
import {
  addDividend,
  emptyDividend,
  foreignValue,
  pickRate,
  rateDateOf,
  toCapitalGain,
  toPtaxEvent,
  withheldTax,
} from "./tax-conversion";
import {
  type AssetIncome,
  bySymbol,
  FIRST_ANNUAL_TAX_YEAR,
  settleYear,
  sumOf,
  taxTotals,
  toAssetResult,
} from "./tax-results";
import type {
  AssetSummary,
  CapitalGainEvent,
  DividendSummary,
  MissingRate,
  PtaxEvent,
  PtaxQuote,
  TaxReport,
  UncoveredSale,
} from "./tax-types";

export { rateDateOf } from "./tax-conversion";
export { FIRST_ANNUAL_TAX_YEAR } from "./tax-results";
export type * from "./tax-types";

interface TrackedAsset {
  /** After every recorded trade, settled or not. */
  position: Position;
  /** Cost basis at the end of the year before the base year. */
  prevYearCost: number;
  /** Sold in the base year but settled later, so still held on December 31. */
  unsettled: Position;
}

interface LedgerItem<T> {
  tx: T;
  quote: PtaxQuote | null;
  /** The year that taxes it. */
  year: number;
  /** Whether its sale or dividend counts towards this report. */
  hasIncome: boolean;
}

/** What the ledger adds up to, filled one transaction at a time. */
interface Tally {
  assets: Map<string, TrackedAsset>;
  dividends: Map<string, DividendSummary>;
  incomeByYear: Map<number, Map<string, AssetIncome>>;
  capitalGains: CapitalGainEvent[];
  uncoveredSales: UncoveredSale[];
  ptaxHistory: PtaxEvent[];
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
  const ledger = prepareLedger(baseYear, transactions, rateFor);
  const missingRates = findMissingRates(ledger);
  const omittedSymbols = new Set(missingRates.map(({ symbol }) => symbol));
  const tally = tallyLedger(
    baseYear,
    ledger.filter(({ tx }) => !omittedSymbols.has(tx.symbol)),
  );
  return {
    ...summarize(baseYear, tally, refundableSymbols),
    missingRates,
    yearEndTransactions: ledger
      .filter(({ tx, year }) => year >= baseYear - 1 && mayArriveNextYear(tx))
      .map(({ tx: { symbol, date, type } }) => ({ symbol, date, type })),
  };
}

function prepareLedger<T extends LedgerEntry>(
  baseYear: number,
  transactions: readonly T[],
  rateFor: (transaction: T) => PtaxQuote | null,
): LedgerItem<T>[] {
  return sortLedger(transactions).map((tx) => {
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
}

/** Older sales and dividends are never converted, so they need no rate. */
function findMissingRates(
  ledger: readonly LedgerItem<LedgerEntry>[],
): MissingRate[] {
  return ledger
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
}

function tallyLedger(
  baseYear: number,
  ledger: readonly LedgerItem<LedgerEntry>[],
): Tally {
  const tally: Tally = {
    assets: new Map(),
    dividends: new Map(),
    incomeByYear: new Map(),
    capitalGains: [],
    uncoveredSales: [],
    ptaxHistory: [],
  };
  for (const item of ledger) {
    const { tx, quote, year } = item;
    // Null only for the older sales and dividends that are never converted.
    const rate = quote ? pickRate(tx.type, year, quote) : 0;
    const taxRate = quote?.buy ?? 0;
    if (tx.type !== "DIVIDEND") recordTrade(tally, baseYear, item, rate);
    else if (item.hasIncome) recordDividend(tally, baseYear, item, rate, taxRate);
    if (year === baseYear) {
      tally.ptaxHistory.push(toPtaxEvent(tx, rate, taxRate));
    }
  }
  return tally;
}

function incomeOf(
  tally: Tally,
  year: number,
  symbol: string,
): AssetIncome {
  return getOrCreate(
    getOrCreate(tally.incomeByYear, year, () => new Map<string, AssetIncome>()),
    symbol,
    () => ({ salesGain: 0, dividends: 0, foreignTax: 0 }),
  );
}

function recordTrade(
  tally: Tally,
  baseYear: number,
  { tx, year, hasIncome }: LedgerItem<LedgerEntry>,
  rate: number,
) {
  const asset = getOrCreate(tally.assets, tx.symbol, () => ({
    position: emptyPosition(),
    prevYearCost: 0,
    unsettled: emptyPosition(),
  }));
  const heldQuantity = asset.position.shares;
  const isUncovered =
    tx.type === "SELL" && tx.quantity > heldQuantity + ZERO_POSITION_EPSILON;
  if (isUncovered) {
    const { symbol, date, quantity } = tx;
    tally.uncoveredSales.push({ symbol, date, quantity, heldQuantity });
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
    incomeOf(tally, year, tx.symbol).salesGain += gain.gainLossBrl ?? 0;
    if (year === baseYear) tally.capitalGains.push(gain);
  }
}

function recordDividend(
  tally: Tally,
  baseYear: number,
  { tx, year }: LedgerItem<LedgerEntry>,
  rate: number,
  taxRate: number,
) {
  const gross = foreignValue(tx);
  const income = incomeOf(tally, year, tx.symbol);
  income.dividends += gross * rate;
  income.foreignTax += withheldTax(tx) * taxRate;
  if (year !== baseYear) return;
  const { currency } = tx.account;
  const total = getOrCreate(tally.dividends, `${tx.symbol}|${currency}`, () =>
    emptyDividend(tx.symbol, currency),
  );
  addDividend(total, tx, rate, taxRate);
}

/** Sorts what was tallied, settles each year in turn and adds the totals. */
function summarize(
  baseYear: number,
  tally: Tally,
  refundableSymbols: ReadonlySet<string>,
): Omit<TaxReport, "missingRates" | "yearEndTransactions"> {
  const resultsOf = (year: number) =>
    [...(tally.incomeByYear.get(year) ?? [])]
      .map(([symbol, income]) =>
        toAssetResult(symbol, income, year, refundableSymbols.has(symbol)),
      )
      .sort(bySymbol);

  let previousLosses = 0;
  for (let year = FIRST_ANNUAL_TAX_YEAR; year < baseYear; year++) {
    const { lossCarriedForward } = settleYear(resultsOf(year), previousLosses);
    previousLosses = lossCarriedForward;
  }

  const assets = summarizeAssets(tally.assets);
  const assetResults = resultsOf(baseYear);
  return {
    assets,
    capitalGains: tally.capitalGains,
    dividends: [...tally.dividends.values()].sort(
      (a, b) => bySymbol(a, b) || a.currency.localeCompare(b.currency),
    ),
    assetResults,
    totals: {
      costBrl: sumOf(assets, (asset) => asset.totalCostBrl),
      prevYearCostBrl: sumOf(assets, (asset) => asset.prevYearTotalCostBrl),
      salesNetGainBrl: sumOf(assetResults, (asset) => asset.salesGainBrl),
      dividendsGrossBrl: sumOf(assetResults, (asset) => asset.dividendsBrl),
      taxWithheldBrl: sumOf(assetResults, (asset) => asset.foreignTaxBrl),
      ...taxTotals(baseYear, assetResults, previousLosses),
    },
    ptaxHistory: tally.ptaxHistory,
    uncoveredSales: tally.uncoveredSales,
  };
}

/** Imported dividends carry the ex-date, which can be weeks before payment. */
function mayArriveNextYear({ type, date }: LedgerEntry): boolean {
  return type === "DIVIDEND" && date.getUTCMonth() === 11;
}

/** Selling more than is recorded must not carry a negative position forward. */
function clearIfSoldOut(position: Position) {
  if (position.shares > ZERO_POSITION_EPSILON) return;
  position.shares = 0;
  position.cost = 0;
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

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}
