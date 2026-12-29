import { toIsoDate } from "@/domain/dates";
import type { RateOf } from "@/domain/money";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import { applyTrade, emptyPosition, sortLedger } from "./position";
import type { LedgerEntry, PricePoint } from "./types";

export interface ChartPoint {
  /** ISO date (YYYY-MM-DD) */
  date: string;
  /** Market value */
  value: number;
  /** Cost basis of the shares held */
  cost: number;
  /** Cumulative time-weighted return (0.1 = 10%) */
  twr: number;
}

/** Money moving into the portfolio: buys add, sales and dividends take out. */
function cashFlow(entry: LedgerEntry, rate: number): number {
  const total = calcTransactionTotal(entry) * rate;
  return entry.type === "BUY" ? total : -total;
}

/**
 * Growth factor for one period. Deposits count from the start of the period and
 * withdrawals from the end, so selling everything does not leave a near-zero
 * base that would distort the return.
 */
function periodGrowth(startValue: number, endValue: number, flow: number) {
  const base = startValue + Math.max(flow, 0);
  const result = endValue + Math.max(-flow, 0);
  return base > 0 ? result / base : 1;
}

/**
 * Tracks one symbol while the chart walks forward in time. Cursors only move
 * ahead, so every transaction and price is visited once.
 */
class SymbolCursor {
  private readonly position = emptyPosition();
  private nextEntry = 0;
  private nextPrice = 0;
  private pendingFlow = 0;
  private pendingContributions = 0;
  private price: PricePoint | null = null;

  constructor(
    private readonly entries: (LedgerEntry & { isDrip?: boolean })[],
    private readonly prices: readonly PricePoint[],
    private readonly rateOf: RateOf,
  ) {}

  /** Moves to `time` and returns the symbol's contribution since the last call. */
  advanceTo(time: number) {
    while (
      this.nextEntry < this.entries.length &&
      this.entries[this.nextEntry].date.getTime() <= time
    ) {
      const entry = this.entries[this.nextEntry++];
      const rate = this.rateOf(entry.account.currency);
      applyTrade(this.position, entry, rate);
      const flow = cashFlow(entry, rate);
      this.pendingFlow += flow;
      if (entry.type !== "DIVIDEND" && !entry.isDrip) {
        this.pendingContributions += flow;
      }
    }
    while (
      this.nextPrice < this.prices.length &&
      this.prices[this.nextPrice].date.getTime() <= time
    ) {
      this.price = this.prices[this.nextPrice++];
    }

    // Until a first price exists the position has no value. Hold its flows back
    // too, otherwise the return would show the purchase as a loss.
    if (!this.price) return { value: 0, cost: 0, flow: 0, contributions: 0 };

    const flow = this.pendingFlow;
    const contributions = this.pendingContributions;
    this.pendingFlow = 0;
    this.pendingContributions = 0;
    return {
      value:
        this.position.shares *
        this.price.close *
        this.rateOf(this.price.currency),
      cost: this.position.cost,
      flow,
      contributions,
    };
  }
}

/**
 * Builds the value, cost and return series for a set of transactions, with one
 * point per date in `pricesBySymbol` from the first buy onwards. Prices never
 * look ahead: each point uses the latest close at or before its date.
 */
export function computeChart(
  entries: readonly LedgerEntry[],
  pricesBySymbol: ReadonlyMap<string, readonly PricePoint[]>,
  rateOf: RateOf = () => 1,
): ChartPoint[] {
  return walkChart(entries, pricesBySymbol, rateOf, (point) => point);
}

/** Matches net contributions to the same priced positions as each valuation. */
export function computeContributionChart(
  entries: readonly (LedgerEntry & { isDrip: boolean })[],
  pricesBySymbol: ReadonlyMap<string, readonly PricePoint[]>,
  rateOf: RateOf,
) {
  return walkChart(entries, pricesBySymbol, rateOf, ({ date, value }, contributions) => ({
    date,
    value,
    contributions,
  }));
}

function walkChart<T>(
  entries: readonly LedgerEntry[],
  pricesBySymbol: ReadonlyMap<string, readonly PricePoint[]>,
  rateOf: RateOf,
  project: (point: ChartPoint, contributions: number) => T,
): T[] {
  const ledger = sortLedger(entries);
  const firstBuy = ledger.find((entry) => entry.type === "BUY");
  if (!firstBuy) return [];

  const entriesBySymbol = Map.groupBy(ledger, (entry) => entry.symbol);
  const cursors: SymbolCursor[] = [];
  const times = new Set<number>();

  for (const [symbol, symbolEntries] of entriesBySymbol) {
    const prices = pricesBySymbol.get(symbol) ?? [];
    if (prices.length === 0) continue;
    cursors.push(new SymbolCursor(symbolEntries, prices, rateOf));
    for (const { date } of prices) {
      if (date >= firstBuy.date) times.add(date.getTime());
    }
  }

  let previousValue = 0;
  let growth = 1;
  let contributions = 0;

  return [...times].sort((a, b) => a - b).map((time) => {
    let value = 0;
    let cost = 0;
    let flow = 0;
    for (const cursor of cursors) {
      const contribution = cursor.advanceTo(time);
      value += contribution.value;
      cost += contribution.cost;
      flow += contribution.flow;
      contributions += contribution.contributions;
    }

    growth *= periodGrowth(previousValue, value, flow);
    previousValue = value;

    return project(
      { date: toIsoDate(new Date(time)), value, cost, twr: growth - 1 },
      contributions,
    );
  });
}

/** Limits a computed series to an inclusive range of ISO dates. */
export function sliceChart(
  points: ChartPoint[],
  from?: string,
  to?: string,
): ChartPoint[] {
  if (!from && !to) return points;
  return points.filter(
    ({ date }) => (!from || date >= from) && (!to || date <= to),
  );
}
