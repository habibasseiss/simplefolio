import type { ChartPoint } from "@/domain/portfolio/chart";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

// Prices from different markets can arrive on different weekdays. Use the
// last observation in each UTC week and skip intervals spanning missing weeks.
function weeklyStats(points: ChartPoint[]) {
  const weekly = new Map<number, number>();
  for (const point of points) {
    const mondayWeek = Math.floor((Date.parse(point.date) + 3 * DAY) / WEEK);
    weekly.set(mondayWeek, 1 + point.twr);
  }

  const returns: number[] = [];
  for (const [week, growth] of weekly) {
    const previous = weekly.get(week - 1);
    if (previous !== undefined && previous > 0) returns.push(growth / previous - 1);
  }
  if (returns.length < 2) return { weeklyMean: null, volatility: null };
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const squared = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0);
  return { weeklyMean: mean, volatility: Math.sqrt(52 * squared / (returns.length - 1)) };
}

/** Input is the period's rebased total return series, independent of deposits. */
export function riskMetrics(points: ChartPoint[], openingDate?: string) {
  let peak = 1;
  let peakDate = openingDate;
  let maxDrawdown: number | null = null;
  let recoveryDays: number | null = null;
  let recoveringFrom: string | undefined;
  const chart: (ChartPoint & { drawdown: number })[] = [];
  for (const point of points) {
    const growth = 1 + point.twr;
    if (growth >= peak) {
      if (recoveringFrom) {
        recoveryDays = (Date.parse(point.date) - Date.parse(recoveringFrom)) / DAY;
        recoveringFrom = undefined;
      }
      peak = growth;
      peakDate = point.date;
    }
    const drawdown = growth / peak - 1;
    if (maxDrawdown === null || drawdown < maxDrawdown) {
      maxDrawdown = drawdown;
      if (drawdown < 0) {
        recoveringFrom = peakDate;
        recoveryDays = null;
      }
    }
    chart.push({ ...point, drawdown });
  }
  return {
    chart,
    maxDrawdown,
    currentDrawdown: chart.at(-1)?.drawdown ?? null,
    recoveryDays,
    openingDate,
    ...weeklyStats(points),
  };
}
