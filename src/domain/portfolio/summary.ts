import type { RateOf } from "@/domain/money";
import { buildXirrCashFlows } from "./cashflows";
import { type ChartPoint, computeChart } from "./chart";
import { type DividendTotals, summarizeDividends } from "./dividend-income";
import { type Holding, sumHoldings } from "./holdings";
import type { LedgerEntry, PricePoint } from "./types";
import { xirr } from "./xirr";

export interface PortfolioSummary {
  /** Market value of the holdings that have a price */
  value: number;
  /** Cost basis of the same holdings */
  cost: number;
  dividends: DividendTotals;
  /** Money-weighted return per year (0.1 = 10%) */
  annualizedReturn: number | null;
  chart: ChartPoint[];
  /** Cumulative time-weighted return (0.1 = 10%) */
  twr: number | null;
}

/** Totals and returns of a loaded portfolio, in its display currency. */
export function summarizePortfolio(
  {
    transactions,
    holdings,
    prices,
    rateOf,
  }: {
    transactions: readonly (LedgerEntry & { isDrip: boolean })[];
    holdings: readonly Holding[];
    prices: ReadonlyMap<string, readonly PricePoint[]>;
    rateOf: RateOf;
  },
  asOf: Date = new Date(),
): PortfolioSummary {
  const { value, cost } = sumHoldings(holdings);
  // A purchase without a current value would look like a total loss.
  const unpriced = new Set(
    holdings.filter((h) => h.value === null).map((h) => h.symbol),
  );
  const returnTransactions = transactions.filter(
    (tx) => !unpriced.has(tx.symbol),
  );
  const chart = computeChart(transactions, prices, rateOf);

  return {
    value,
    cost,
    dividends: summarizeDividends(transactions, rateOf),
    annualizedReturn: xirr(
      buildXirrCashFlows(returnTransactions, rateOf, value, asOf),
    ),
    chart,
    twr: chart.at(-1)?.twr ?? null,
  };
}
