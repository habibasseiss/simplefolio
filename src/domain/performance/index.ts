import { addDays, toIsoDate, toUtcMidnight } from "@/domain/dates";
import { buildXirrCashFlows } from "@/domain/portfolio/cashflows";
import { computeChart, type ChartPoint } from "@/domain/portfolio/chart";
import { sumHoldings } from "@/domain/portfolio/holdings";
import type { summarizePortfolio } from "@/domain/portfolio/summary";
import { xirr } from "@/domain/portfolio/xirr";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import { incomeMetrics, monthsAgo } from "./income";
import { riskMetrics } from "./risk";
import { defined } from "@/domain/required";

type Portfolio = Parameters<typeof summarizePortfolio>[0];
export type PerformancePeriod = "1M" | "3M" | "6M" | "YTD" | "1Y" | "ALL";
export type Performance = ReturnType<typeof computePerformance>;

function periodBoundary(period: PerformancePeriod, end: Date) {
  if (period === "ALL") return null;
  if (period === "YTD") return new Date(Date.UTC(end.getUTCFullYear(), 0, 0));
  return monthsAgo(end, { "1M": 1, "3M": 3, "6M": 6, "1Y": 12 }[period]);
}

function calendar(
  selected: Portfolio["transactions"],
  rateOf: Portfolio["rateOf"],
  chart: ChartPoint[],
  firstDay: Date,
  end: Date,
) {
  const months = new Map<string, {
    month: string; income: number; contributions: number; twr: number | null;
  }>();
  const years = new Map<string, { year: string; income: number; twr: number | null }>();
  const cursor = new Date(Date.UTC(firstDay.getUTCFullYear(), firstDay.getUTCMonth(), 1));
  while (cursor <= end) {
    const month = toIsoDate(cursor).slice(0, 7);
    const year = month.slice(0, 4);
    months.set(month, { month, income: 0, contributions: 0, twr: null });
    years.set(year, { year, income: 0, twr: null });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  for (const tx of selected) {
    const date = toIsoDate(tx.date);
    const month = defined(months.get(date.slice(0, 7)));
    const amount = calcTransactionTotal(tx) * rateOf(tx.account.currency);
    if (tx.type === "DIVIDEND") {
      month.income += amount;
      defined(years.get(date.slice(0, 4))).income += amount;
    } else if (!tx.isDrip) {
      month.contributions += tx.type === "BUY" ? amount : -amount;
    }
  }

  let previous = 1;
  let monthStart = 1;
  let yearStart = 1;
  for (const point of chart) {
    const month = defined(months.get(point.date.slice(0, 7)));
    const year = defined(years.get(point.date.slice(0, 4)));
    if (month.twr === null) monthStart = previous;
    if (year.twr === null) yearStart = previous;
    previous = 1 + point.twr;
    month.twr = monthStart > 0 ? previous / monthStart - 1 : null;
    year.twr = yearStart > 0 ? previous / yearStart - 1 : null;
  }
  return { monthly: [...months.values()], yearly: [...years.values()] };
}

/** The part of `history` after the boundary, with returns restarted at the opening. */
function periodChart(
  history: ChartPoint[],
  transactions: Portfolio["transactions"],
  boundary: Date | null,
) {
  const cutoff = boundary && toIsoDate(boundary);
  const opening = cutoff ? history.findLast(p => p.date <= cutoff) : undefined;
  const base = 1 + (opening?.twr ?? 0);
  const missingOpening = boundary && !opening &&
    transactions.some(tx => tx.type === "BUY" && tx.date <= boundary);
  const chart = !missingOpening && base > 0
    ? history.filter(p => !cutoff || p.date > cutoff)
        .map(p => ({ ...p, twr: (1 + p.twr) / base - 1 }))
    : [];
  return { opening, chart };
}

// Open at the last observed valuation, including subsequent cash flows
// even if the requested calendar boundary falls between weekly prices.
function periodCashFlows(
  transactions: Portfolio["transactions"],
  rateOf: Portfolio["rateOf"],
  unpriced: Set<string>,
  opening: ChartPoint | undefined,
  value: number,
  end: Date,
) {
  const flows = buildXirrCashFlows(
    transactions.filter(tx => !unpriced.has(tx.symbol) && (!opening || toIsoDate(tx.date) > opening.date)),
    rateOf, value, end,
  );
  if (opening && opening.value > 0) {
    flows.unshift({ amount: -opening.value, date: new Date(opening.date) });
  }
  return flows;
}

/** Null when there is no chart, or no cash flow before the end. */
function moneyWeightedReturn(
  chart: ChartPoint[],
  flows: ReturnType<typeof periodCashFlows>,
  end: Date,
) {
  return chart.length && flows.some(flow => flow.date < end) ? xirr(flows) : null;
}

function earliestDate(transactions: Portfolio["transactions"]) {
  return transactions.reduce<Date | undefined>(
    (earliest, tx) => !earliest || tx.date < earliest ? tx.date : earliest, undefined,
  );
}

/** Dates are UTC, percentage fields are ratios. Holdings are current as of asOf. */
export function computePerformance(portfolio: Portfolio, period: PerformancePeriod, asOf: Date) {
  const { holdings, prices, rateOf } = portfolio;
  const end = toUtcMidnight(asOf);
  const boundary = periodBoundary(period, end);
  const transactions = portfolio.transactions.filter(tx => tx.date <= end);
  const selected = transactions.filter(tx => !boundary || tx.date > boundary);
  const { value, cost } = sumHoldings(holdings);
  const endDate = toIsoDate(end);
  const history = computeChart(transactions, prices, rateOf)
    .filter(point => point.date <= endDate);
  const { opening, chart } = periodChart(history, transactions, boundary);

  const unpriced = new Set(holdings.filter(h => h.value === null).map(h => h.symbol));
  const flows = periodCashFlows(transactions, rateOf, unpriced, opening, value, end);
  const annualizedReturn = moneyWeightedReturn(chart, flows, end);

  const first = earliestDate(transactions);
  const firstDay = boundary && first && first <= boundary
    ? addDays(boundary, 1)
    : first;
  const breakdown = firstDay
    ? calendar(selected, rateOf, chart, firstDay, end)
    : { monthly: [], yearly: [] };

  return {
    ...breakdown,
    netContributions: breakdown.monthly.reduce((sum, month) => sum + month.contributions, 0),
    ...riskMetrics(chart, opening?.date ?? (first && toIsoDate(first))),
    twr: chart.at(-1)?.twr ?? null,
    annualizedReturn,
    income: incomeMetrics({
      transactions, selected, rateOf, asOf: end, chart: history,
      totals: unpriced.size ? null : { value, cost },
      months: breakdown.monthly.length,
    }),
  };
}
