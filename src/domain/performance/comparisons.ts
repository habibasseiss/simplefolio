/** Inputs are ratios over the same measurement period, except the annual risk-free rate. */
export function compareReturns(twr: number, benchmark: number | null, inflation: number | null) {
  return {
    difference: benchmark !== null && benchmark >= -1 ? twr - benchmark : null,
    real: inflation !== null && inflation > -1 ? (1 + twr) / (1 + inflation) - 1 : null,
  }
}

/** Annualize the weekly arithmetic excess return using the same 52-week basis as volatility. */
export function sharpeRatio(
  weeklyMean: number | null,
  volatility: number | null,
  annualRiskFree: number | null,
) {
  if (weeklyMean === null || !volatility || annualRiskFree === null || annualRiskFree <= -1) return null
  const weeklyRate = Math.expm1(Math.log1p(annualRiskFree) / 52)
  return (weeklyMean - weeklyRate) * 52 / volatility
}
