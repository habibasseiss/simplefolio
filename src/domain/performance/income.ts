import { toUtcMidnight } from "@/domain/dates";
import type { RateOf } from "@/domain/money";
import type { ChartPoint } from "@/domain/portfolio/chart";
import { summarizeDividends } from "@/domain/portfolio/dividend-income";
import type { LedgerEntry } from "@/domain/portfolio/types";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import { defined } from "@/domain/required";

/** Exclusive opening date. Clamp the 29th–31st to the target month's end. */
export function monthsAgo(date: Date, count: number): Date {
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - count + 1, 0));
  end.setUTCDate(Math.min(date.getUTCDate(), end.getUTCDate()));
  return end;
}

export function trailingIncome(
  transactions: readonly LedgerEntry[],
  rateOf: RateOf,
  asOf: Date,
): number {
  const from = monthsAgo(asOf, 12);
  return summarizeDividends(
    transactions.filter(tx => tx.date > from && tx.date <= asOf), rateOf,
  ).net;
}

// Each day's value is the last known close. Require an opening valuation so
// portfolios with only a few months of data don't imply a full year of history.
function averageValue(chart: ChartPoint[], asOf: Date): number | null {
  const end = toUtcMidnight(asOf).getTime();
  const start = monthsAgo(asOf, 12).getTime();
  let until = end;
  let weighted = 0;
  for (let i = chart.length - 1; i >= 0; i--) {
    const point = defined(chart[i]);
    const time = Date.parse(point.date);
    if (time > end) continue;
    // A point observed on the last day is valid for that day as well.
    const previousDay = Math.max(start, time - 86_400_000);
    weighted += (until - previousDay) * point.value;
    if (previousDay === start) return weighted / (end - start);
    until = previousDay;
  }
  return null;
}

/** Gross dividends per symbol and account currency, largest first. */
function dividendsBySymbol(transactions: readonly LedgerEntry[], rateOf: RateOf) {
  const symbols = new Map<string, {symbol: string; currency: string; amount: number}>();
  for (const tx of transactions) {
    if (tx.type !== "DIVIDEND") continue;
    const { symbol, account: {currency} } = tx;
    const key = `${symbol}:${currency}`;
    const entry = symbols.get(key) ?? {symbol, currency, amount: 0};
    entry.amount += calcTransactionTotal(tx) * rateOf(currency);
    symbols.set(key, entry);
  }
  return [...symbols.values()].sort((a,b) => b.amount - a.amount);
}

export function incomeMetrics({
  transactions, selected, rateOf, asOf, chart, totals, months,
}: {
  transactions: readonly LedgerEntry[];
  selected: readonly LedgerEntry[];
  rateOf: RateOf;
  asOf: Date;
  chart: ChartPoint[];
  totals: { value: number; cost: number } | null;
  months: number;
}) {
  const { net, tax } = summarizeDividends(selected, rateOf);
  const ttm = trailingIncome(transactions, rateOf, asOf);
  const previous = trailingIncome(transactions, rateOf, monthsAgo(asOf, 12));
  const average = totals && averageValue(chart, asOf);
  return {
    net,
    withheld: tax,
    averageMonthly: months ? net / months : null,
    ttm,
    ttmYield: totals && totals.value > 0 ? ttm / totals.value : null,
    ttmYieldOnAverageValue: average !== null && average > 0 ? ttm / average : null,
    yieldOnCost: totals && totals.cost > 0 ? ttm / totals.cost : null,
    growth: previous > 0 ? ttm / previous - 1 : null,
    bySymbol: dividendsBySymbol(selected, rateOf),
  };
}
