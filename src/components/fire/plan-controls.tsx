import type { Plan } from "@/domain/fire/model"
import { summarizeExposure, type FireInputs } from "@/domain/fire/exposure"
import { MarketAssumptions, TaxAndPension } from "./assumption-sections"
import { AgeFields, SpendingCurrency, WithdrawalFields } from "./plan-basics"
import { PlanField } from "./plan-field"
import type { Scenario } from "./saved-assumptions"
import { SavingsFields } from "./savings-fields"

export function PlanControls({
  scenario,
  inputs,
  change,
}: {
  scenario: Scenario
  inputs: FireInputs
  change: (patch: Partial<Scenario>) => void
}) {
  const { plan: p, spending } = scenario
  const update = (patch: Partial<Plan>) => change({ plan: { ...p, ...patch } })
  const { volatilityPct } = summarizeExposure(inputs.holdings, scenario.overrides)
  return (
    <aside
      id="fire-controls"
      className="bg-card grid min-w-0 gap-4 self-start rounded-xl border p-4 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto"
    >
      <h2 className="text-sm font-semibold">Plan assumptions</h2>
      <a href="#fire-results" className="text-sm underline lg:hidden">
        Back to results
      </a>
      <AgeFields plan={p} update={update} />
      <SpendingCurrency scenario={scenario} brlPerUsd={inputs.brlPerUsd} change={change} />
      <PlanField
        plan={p}
        update={update}
        name="annualExpenses"
        label={"Annual spending · " + spending}
        min={1}
        max={1e10}
        step={0.01}
        slider={{ max: 150000 * (spending === "BRL" ? 5 : 1), step: 500 }}
      />
      <SavingsFields scenario={scenario} inputs={inputs} change={change} />
      <WithdrawalFields plan={p} update={update} />
      <MarketAssumptions
        scenario={scenario}
        brlPerUsd={inputs.brlPerUsd}
        volatilityPct={volatilityPct}
        change={change}
      />
      <TaxAndPension scenario={scenario} update={update} />
    </aside>
  )
}
