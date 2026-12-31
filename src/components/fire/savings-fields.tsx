import type { Plan } from "@/domain/fire/model"
import type { FireInputs } from "@/domain/fire/exposure"
import { Field, selectClass } from "./plan-field"
import type { Scenario } from "./saved-assumptions"

export function SavingsFields({
  scenario: { plan: p, source },
  inputs,
  change,
}: {
  scenario: Scenario
  inputs: FireInputs
  change: (patch: Partial<Scenario>) => void
}) {
  const { currency, displayRate, savings } = inputs
  const update = (patch: Partial<Plan>) => change({ plan: { ...p, ...patch } })
  const amount = (v: number) => Math.round(v * displayRate).toLocaleString("en-US")

  /** Switching to a custom amount starts from the average shown until now. */
  function selectSource(v: string) {
    if (v !== "custom") {
      change({ source: Number(v) as 3 | 6 | 12 })
      return
    }
    const monthlySavings =
      source === "custom" ? p.monthlySavings : Math.max(0, savings[source] ?? p.monthlySavings)
    change({ source: v, plan: { ...p, monthlySavings } })
  }

  return (
    <>
      <label className="grid gap-1.5 text-xs">
        Monthly savings · {currency}
        <select
          className={selectClass}
          value={source}
          onChange={(e) => selectSource(e.target.value)}
        >
          <option value="custom">Custom</option>
          {([3, 6, 12] as const).map((n) => {
            const v = savings[n]
            return (
              <option key={n} disabled={v === null || v < 0} value={n}>
                {n} months · {v === null ? "Unavailable" : amount(v)}
              </option>
            )
          })}
        </select>
      </label>
      {source === "custom" ? (
        <Field
          label={"Monthly contribution · " + currency}
          min={0}
          max={1e9}
          value={p.monthlySavings * displayRate}
          slider={{ max: 20000 * displayRate, step: 100 }}
          onChange={(value) => update({ monthlySavings: value / displayRate })}
        />
      ) : (
        <small className="text-muted-foreground">
          Average net investment over completed months, excluding reinvested income.
        </small>
      )}
    </>
  )
}
