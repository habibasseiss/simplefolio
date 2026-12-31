import { TRIALS } from "@/domain/fire/simulation"

export function ProjectionNotes() {
  return (
    <details className="text-xs leading-relaxed text-muted-foreground">
      <summary className="cursor-pointer">How these projections work</summary>
      <p className="mt-2">
        Base case compounds the annual nominal USD return adjusted for FX and spending
        inflation. Monthly deposits are constant in purchasing power and made at month end. Age
        is treated as exact today. Retirement begins at your chosen age, even if the target is
        missed.
      </p>
      <p className="mt-2">
        Monte Carlo uses {TRIALS} reproducible paths of independent lognormal annual returns,
        smoothed within each year. Inflation, currency drift and effective tax rates are
        constant. The bands describe simulated balances. Outcomes depend on these assumptions
        and may understate prolonged downturns. No taxes are computed from actual tax lots.
      </p>
    </details>
  )
}
