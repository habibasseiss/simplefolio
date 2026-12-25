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
  date: Date;
  symbol: string;
  quantity: number;
  saleValueBrl: number;
  /** Null for an uncovered sale: part of its cost was never recorded. */
  costBrl: number | null;
  gainLossBrl: number | null;
}

/**
 * Dividends of one symbol in one currency. The tax fields are null for years
 * before the annual regime.
 */
export interface DividendSummary {
  symbol: string;
  currency: string;
  /** In `currency`, before withholding, like `taxWithheld`. */
  gross: number;
  grossBrl: number;
  taxWithheld: number;
  taxWithheldBrl: number;
  /** Brazilian tax before the credit. */
  taxBrl: number | null;
  /** Withheld tax that can be used, limited to the tax on each dividend. */
  foreignTaxCreditBrl: number | null;
  taxOwedBrl: number | null;
}

export interface PtaxEvent {
  date: Date;
  type: TransactionType;
  symbol: string;
  currency: string;
  /** In `currency`: fees included, before tax withheld from a dividend. */
  amount: number;
  ptaxRate: number;
  brlValue: number;
}

export interface MissingRate {
  symbol: string;
  date: Date;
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
  salesTaxBrl: number | null;
  dividendsGrossBrl: number;
  taxWithheldBrl: number;
  dividendsTaxBrl: number | null;
  foreignTaxCreditBrl: number | null;
  dividendsTaxOwedBrl: number | null;
  /** On sales and dividends together, after the foreign tax credit. */
  taxOwedBrl: number | null;
}

export interface TaxReport {
  assets: AssetSummary[];
  capitalGains: CapitalGainEvent[];
  dividends: DividendSummary[];
  totals: TaxTotals;
  /** The rate and result of every conversion of the base year. */
  ptaxHistory: PtaxEvent[];
  /** Transactions without a PTAX rate. Their symbols are left out above. */
  missingRates: MissingRate[];
  /** Up to the end of the base year; earlier ones also affect balances. */
  uncoveredSales: UncoveredSale[];
}

/** BRL per unit of foreign currency. */
export interface PtaxQuote {
  buy: number;
  sell: number;
}

interface TrackedAsset {
  position: Position;
  /** Cost basis at the end of the year before the base year. */
  prevYearCost: number;
}

/**
 * Yearly report for the Brazilian income tax return, in BRL. Expects the
 * transactions of non-BRL accounts up to the end of `baseYear`.
 */
export function buildTaxReport<T extends LedgerEntry>(
  baseYear: number,
  transactions: readonly T[],
  rateFor: (transaction: T) => PtaxQuote | null,
): TaxReport {
  const ledger = sortLedger(transactions).map((tx) => ({
    tx,
    rate: pickRate(tx.type, rateFor(tx)),
    inBaseYear: tx.date.getUTCFullYear() === baseYear,
  }));

  // Sales and dividends from earlier years are never converted, so a missing
  // rate matters only for purchases and for the base year.
  const missingRates = ledger
    .filter(
      ({ tx, rate, inBaseYear }) =>
        rate === null && (tx.type === "BUY" || inBaseYear),
    )
    .map(({ tx }) => ({
      symbol: tx.symbol,
      date: tx.date,
      type: tx.type,
      currency: tx.account.currency,
    }));
  const omittedSymbols = new Set(missingRates.map(({ symbol }) => symbol));

  const assets = new Map<string, TrackedAsset>();
  const dividends = new Map<string, DividendSummary>();
  const capitalGains: CapitalGainEvent[] = [];
  const uncoveredSales: UncoveredSale[] = [];
  const isTaxedAnnually = baseYear >= FIRST_ANNUAL_TAX_YEAR;
  const ptaxHistory: PtaxEvent[] = [];

  for (const { tx, rate: knownRate, inBaseYear } of ledger) {
    if (omittedSymbols.has(tx.symbol)) continue;
    // Null only for the earlier sales and dividends that are never converted.
    const rate = knownRate ?? 0;

    if (tx.type !== "DIVIDEND") {
      const asset = getOrCreate(assets, tx.symbol, () => ({
        position: emptyPosition(),
        prevYearCost: 0,
      }));
      const heldQuantity = asset.position.shares;
      const isUncovered =
        tx.type === "SELL" &&
        tx.quantity > heldQuantity + ZERO_POSITION_EPSILON;
      if (isUncovered) {
        const { symbol, date, quantity } = tx;
        uncoveredSales.push({ symbol, date, quantity, heldQuantity });
      }
      const releasedCost = applyTrade(asset.position, tx, rate);
      clearIfSoldOut(asset.position);

      if (!inBaseYear) asset.prevYearCost = asset.position.cost;
      else if (tx.type === "SELL") {
        capitalGains.push(
          toCapitalGain(tx, rate, isUncovered ? null : releasedCost),
        );
      }
    } else if (inBaseYear) {
      const { currency } = tx.account;
      const total = getOrCreate(dividends, `${tx.symbol}|${currency}`, () =>
        emptyDividend(tx.symbol, currency, isTaxedAnnually),
      );
      addDividend(total, tx, rate);
    }

    if (inBaseYear) ptaxHistory.push(toPtaxEvent(tx, rate));
  }

  const assetSummaries = summarizeAssets(assets);
  const dividendSummaries = [...dividends.values()].sort(
    (a, b) => bySymbol(a, b) || a.currency.localeCompare(b.currency),
  );
  return {
    assets: assetSummaries,
    capitalGains,
    dividends: dividendSummaries,
    totals: sumTotals(
      assetSummaries,
      capitalGains,
      dividendSummaries,
      isTaxedAnnually,
    ),
    ptaxHistory,
    missingRates,
    uncoveredSales,
  };
}

/** Losses offset gains of the same year, so sales are taxed only as a total. */
function sumTotals(
  assets: readonly AssetSummary[],
  capitalGains: readonly CapitalGainEvent[],
  dividends: readonly DividendSummary[],
  isTaxedAnnually: boolean,
): TaxTotals {
  const salesNetGainBrl = sumOf(capitalGains, (gain) => gain.gainLossBrl);
  const salesTaxBrl = Math.max(salesNetGainBrl, 0) * TAX_RATE;
  const dividendsTaxOwedBrl = sumOf(dividends, (item) => item.taxOwedBrl);
  const ifTaxed = (value: number) => (isTaxedAnnually ? value : null);

  return {
    costBrl: sumOf(assets, (asset) => asset.totalCostBrl),
    prevYearCostBrl: sumOf(assets, (asset) => asset.prevYearTotalCostBrl),
    salesNetGainBrl,
    salesTaxBrl: ifTaxed(salesTaxBrl),
    dividendsGrossBrl: sumOf(dividends, (item) => item.grossBrl),
    taxWithheldBrl: sumOf(dividends, (item) => item.taxWithheldBrl),
    dividendsTaxBrl: ifTaxed(sumOf(dividends, (item) => item.taxBrl)),
    foreignTaxCreditBrl: ifTaxed(
      sumOf(dividends, (item) => item.foreignTaxCreditBrl),
    ),
    dividendsTaxOwedBrl: ifTaxed(dividendsTaxOwedBrl),
    taxOwedBrl: ifTaxed(salesTaxBrl + dividendsTaxOwedBrl),
  };
}

/** Unknown values are skipped; `uncoveredSales` and null totals reveal them. */
function sumOf<T>(
  items: readonly T[],
  pick: (item: T) => number | null,
): number {
  return items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
}

/**
 * The project's rule, from section 4 of TAX_INSTRUCTIONS.md: purchases are
 * converted at the PTAX sell rate, sale proceeds and dividends at the buy rate.
 */
function pickRate(
  type: TransactionType,
  quote: PtaxQuote | null,
): number | null {
  if (!quote) return null;
  return type === "BUY" ? quote.sell : quote.buy;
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

function toPtaxEvent(tx: LedgerEntry, rate: number): PtaxEvent {
  const amount = foreignValue(tx);
  return {
    date: tx.date,
    type: tx.type,
    symbol: tx.symbol,
    currency: tx.account.currency,
    amount,
    ptaxRate: rate,
    brlValue: amount * rate,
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
    symbol: tx.symbol,
    quantity: tx.quantity,
    saleValueBrl,
    costBrl,
    gainLossBrl: costBrl === null ? null : saleValueBrl - costBrl,
  };
}

function emptyDividend(
  symbol: string,
  currency: string,
  isTaxedAnnually: boolean,
): DividendSummary {
  const tax = isTaxedAnnually ? 0 : null;
  return {
    symbol,
    currency,
    gross: 0,
    grossBrl: 0,
    taxWithheld: 0,
    taxWithheldBrl: 0,
    taxBrl: tax,
    foreignTaxCreditBrl: tax,
    taxOwedBrl: tax,
  };
}

/** The credit is limited per dividend: an excess cannot cover another one. */
function addDividend(total: DividendSummary, tx: LedgerEntry, rate: number) {
  const gross = foreignValue(tx);
  const withheld = gross * (tx.nraTax ?? 0);
  total.gross += gross;
  total.grossBrl += gross * rate;
  total.taxWithheld += withheld;
  total.taxWithheldBrl += withheld * rate;
  if (
    total.taxBrl === null ||
    total.foreignTaxCreditBrl === null ||
    total.taxOwedBrl === null
  ) {
    return;
  }

  const tax = gross * rate * TAX_RATE;
  const credit = Math.min(withheld * rate, tax);
  total.taxBrl += tax;
  total.foreignTaxCreditBrl += credit;
  total.taxOwedBrl += tax - credit;
}

/** Assets held at the end of either the base year or the year before it. */
function summarizeAssets(
  assets: ReadonlyMap<string, TrackedAsset>,
): AssetSummary[] {
  return [...assets]
    .filter(
      ([, { position, prevYearCost }]) =>
        position.shares > 0 || prevYearCost > 0,
    )
    .map(([symbol, { position, prevYearCost }]) => ({
      symbol,
      quantity: position.shares,
      totalCostBrl: position.cost,
      avgCostBrl: averageCost(position),
      prevYearTotalCostBrl: prevYearCost,
      variationBrl: position.cost - prevYearCost,
    }))
    .sort(bySymbol);
}

function bySymbol(a: { symbol: string }, b: { symbol: string }): number {
  return a.symbol.localeCompare(b.symbol);
}

function getOrCreate<V>(map: Map<string, V>, key: string, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}
