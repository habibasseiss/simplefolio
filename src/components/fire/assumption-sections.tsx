import type { Plan } from "@/domain/fire/model"
import type { summarizeExposure } from "@/domain/fire/exposure"
import { PlanField } from "./plan-field"
import type { Scenario } from "./saved-assumptions"

export function MarketAssumptions({
  scenario,
  brlPerUsd,
  volatilityPct,
  change,
}: {
  scenario: Scenario
  brlPerUsd: number | null
  /** Of the current allocation; null when it cannot be estimated */
  volatilityPct: ReturnType<typeof summarizeExposure>["volatilityPct"]
  change: (patch: Partial<Scenario>) => void
}) {
  const { plan: p, spending } = scenario
  const update = (patch: Partial<Plan>) => change({ plan: { ...p, ...patch } })
  return (
    <details open className="border-t pt-3">
      <summary className="cursor-pointer text-sm font-medium">Market assumptions</summary>
      <div className="mt-3 grid gap-3">
        <PlanField
          plan={p}
          update={update}
          name="expectedReturnPct"
          label="Nominal USD return %"
          min={-50}
          max={50}
          step={0.01}
          slider={{ max: 20, step: 0.25 }}
        />
        <PlanField
          plan={p}
          update={update}
          name="inflationPct"
          label={spending + " spending inflation %"}
          min={-10}
          max={50}
        />
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={scenario.useAllocation}
            disabled={volatilityPct === null && !scenario.useAllocation}
            onChange={(e) => change({ useAllocation: e.target.checked })}
          />
          Use allocation volatility{" "}
          {volatilityPct !== null && "· " + volatilityPct.toFixed(1) + "%"}
        </label>
        {!scenario.useAllocation && (
          <PlanField
            plan={p}
            update={update}
            name="volatilityPct"
            label="Annual volatility %"
            min={0}
            max={100}
          />
        )}
        <PlanField
          plan={p}
          update={update}
          name="crashPct"
          label="Loss at retirement %"
          min={0}
          max={100}
        />
        {spending === "BRL" && (
          <CurrencyDrift plan={p} update={update} brlPerUsd={brlPerUsd} />
        )}
      </div>
    </details>
  )
}

function CurrencyDrift({
  plan,
  update,
  brlPerUsd,
}: {
  plan: Plan
  update: (patch: Partial<Plan>) => void
  brlPerUsd: number | null
}) {
  return (
    <>
      <PlanField
        plan={plan}
        update={update}
        name="fxPct"
        label="Annual USD appreciation vs BRL %"
        min={-50}
        max={50}
      />
      <small>
        Today’s BRL per USD · {brlPerUsd?.toFixed(4) ?? "unavailable"}. Positive
        appreciation increases local purchasing power.
      </small>
    </>
  )
}

export function TaxAndPension({
  scenario: { plan: p, spending },
  update,
}: {
  scenario: Scenario
  update: (patch: Partial<Plan>) => void
}) {
  return (
    <details className="border-t pt-3">
      <summary className="cursor-pointer text-sm font-medium">Taxes &amp; pension</summary>
      <div className="mt-3 grid gap-3">
        <PlanField
          plan={p}
          update={update}
          name="taxPct"
          label="Effective tax on gross withdrawals %"
          min={0}
          max={99}
        />
        <PlanField
          plan={p}
          update={update}
          name="pensionAnnual"
          label={"Annual net pension / INSS · " + spending}
          min={0}
          max={1e10}
        />
        <PlanField
          plan={p}
          update={update}
          name="pensionAge"
          label="Pension begins at age"
          min={0}
          max={120}
          step={1}
        />
        <small>
          Pension offsets retirement spending from this age. The FIRE target excludes pension
          income.
        </small>
      </div>
    </details>
  )
}
