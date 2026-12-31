import type { ChartPoint } from "@/domain/portfolio/chart"
import type { FireInputs } from "./exposure"
import { defined } from "@/domain/required";

/**
 * Nominal portfolio time-weighted returns at the chart's FX rates. A replay
 * needs consecutive years, so keep the latest uninterrupted block. Require
 * prices in each December and do not include the current (partial) year.
 */
export function annualHistory(
  chart: readonly ChartPoint[],
  currentYear: number,
): FireInputs["history"] {
  const december = new Map<number, ChartPoint>()
  for (const point of chart) {
    const year = Number(point.date.slice(0, 4))
    if (year < currentYear && point.date.slice(5, 7) === "12") {
      december.set(year, point)
    }
  }
  const years: FireInputs["history"] = []
  for (const [year, end] of december) {
    const start = december.get(year - 1)
    if (!start || start.value <= 0 || start.twr <= -1 || end.value <= 0) continue
    const returnPct = ((1 + end.twr) / (1 + start.twr) - 1) * 100
    if (!Number.isFinite(returnPct)) continue
    if (years.length && defined(years.at(-1)).year !== year - 1) years.length = 0
    years.push({ year, returnPct })
  }
  return years
}
