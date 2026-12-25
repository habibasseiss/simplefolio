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

const CAPITAL_GAINS_TAX_RATE = 0.15;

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
  costBrl: number;
  gainLossBrl: number;
  tax15Brl: number;
}

export interface DividendEvent {
  symbol: string;
  grossUsd: number;
  grossBrl: number;
  taxWithheldUsd: number;
  taxWithheldBrl: number;
}

export interface PtaxEvent {
  date: Date;
  type: TransactionType;
  usdValue: number;
  ptaxRate: number;
  brlValue: number;
}

export interface MissingRate {
  symbol: string;
  date: Date;
  type: TransactionType;
  currency: string;
}

export interface TaxReport {
  assets: AssetSummary[];
  capitalGains: CapitalGainEvent[];
  dividends: DividendEvent[];
  ptaxHistory: PtaxEvent[];
  /** Transactions without a PTAX rate. Their symbols are left out above. */
  missingRates: MissingRate[];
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
  const dividends = new Map<string, DividendEvent>();
  const capitalGains: CapitalGainEvent[] = [];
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
      const costBrl = applyTrade(asset.position, tx, rate);
      clearIfSoldOut(asset.position);

      if (!inBaseYear) asset.prevYearCost = asset.position.cost;
      else if (tx.type === "SELL") {
        capitalGains.push(toCapitalGain(tx, rate, costBrl));
      }
    } else if (inBaseYear) {
      const total = getOrCreate(dividends, tx.symbol, () =>
        emptyDividend(tx.symbol),
      );
      addDividend(total, tx, rate);
    }

    if (inBaseYear) ptaxHistory.push(toPtaxEvent(tx, rate));
  }

  return {
    assets: summarizeAssets(assets),
    capitalGains,
    dividends: [...dividends.values()].sort(bySymbol),
    ptaxHistory,
    missingRates,
  };
}

/**
 * Lei 14.754/2023 and IN RFB 2.180/2024: purchases are converted at the PTAX
 * sell rate, sale proceeds and dividends at the buy rate.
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
  const usdValue = foreignValue(tx);
  return {
    date: tx.date,
    type: tx.type,
    usdValue,
    ptaxRate: rate,
    brlValue: usdValue * rate,
  };
}

function toCapitalGain(
  tx: LedgerEntry,
  rate: number,
  costBrl: number,
): CapitalGainEvent {
  const saleValueBrl = foreignValue(tx) * rate;
  const gainLossBrl = saleValueBrl - costBrl;
  return {
    date: tx.date,
    symbol: tx.symbol,
    quantity: tx.quantity,
    saleValueBrl,
    costBrl,
    gainLossBrl,
    tax15Brl: Math.max(gainLossBrl, 0) * CAPITAL_GAINS_TAX_RATE,
  };
}

function emptyDividend(symbol: string): DividendEvent {
  return {
    symbol,
    grossUsd: 0,
    grossBrl: 0,
    taxWithheldUsd: 0,
    taxWithheldBrl: 0,
  };
}

function addDividend(total: DividendEvent, tx: LedgerEntry, rate: number) {
  const grossUsd = foreignValue(tx);
  const taxWithheldUsd = grossUsd * (tx.nraTax ?? 0);
  total.grossUsd += grossUsd;
  total.grossBrl += grossUsd * rate;
  total.taxWithheldUsd += taxWithheldUsd;
  total.taxWithheldBrl += taxWithheldUsd * rate;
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
