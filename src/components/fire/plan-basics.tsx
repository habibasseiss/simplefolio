import { DEFAULT_PLAN, type Plan } from "@/domain/fire/model"
import { Field, PlanField, selectClass } from "./plan-field"
import type { Scenario } from "./saved-assumptions"

interface PlanProps {
  plan: Plan
  update: (patch: Partial<Plan>) => void
}

export function AgeFields({ plan: p, update }: PlanProps) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field
        label="Current age"
        value={p.currentAge}
        min={0}
        max={118}
        step={1}
        onChange={(age) =>
          update({
            currentAge: age,
            retirementAge: Math.max(age, p.retirementAge),
            endAge: Math.max(age + 1, p.endAge),
          })
        }
      />
      <PlanField
        plan={p}
        update={update}
        name="retirementAge"
        label="Retire at"
        min={p.currentAge}
        max={p.endAge - 1}
        step={1}
      />
    </div>
  )
}

export function SpendingCurrency({
  scenario: { plan: p, spending },
  brlPerUsd,
  change,
}: {
  scenario: Scenario
  brlPerUsd: number | null
  change: (patch: Partial<Scenario>) => void
}) {
  return (
    <>
      <label className="grid gap-1.5 text-xs">
        Spending currency
        <select
          className={selectClass}
          value={spending}
          onChange={(e) => {
            if (!brlPerUsd) return
            const factor = spending === "USD" ? brlPerUsd : 1 / brlPerUsd
            change({
              spending: e.target.value as Scenario["spending"],
              plan: {
                ...p,
                annualExpenses: p.annualExpenses * factor,
                pensionAnnual: p.pensionAnnual * factor,
              },
            })
          }}
        >
          <option value="USD" disabled={!brlPerUsd && spending === "BRL"}>
            USD
          </option>
          <option value="BRL" disabled={!brlPerUsd}>
            BRL
          </option>
        </select>
      </label>
      {!brlPerUsd && spending === "BRL" && (
        <button
          className="text-left text-xs underline"
          onClick={() =>
            change({
              spending: "USD",
              plan: { ...p, annualExpenses: DEFAULT_PLAN.annualExpenses, pensionAnnual: 0 },
            })
          }
        >
          BRL rate unavailable. Reset spending to USD 50,000 and pension to zero
        </button>
      )}
    </>
  )
}

export function WithdrawalFields({ plan: p, update }: PlanProps) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <PlanField
          plan={p}
          update={update}
          name="withdrawalRatePct"
          label="Withdrawal %"
          min={0.1}
          max={30}
        />
        <PlanField
          plan={p}
          update={update}
          name="endAge"
          label="Plan through age"
          min={p.retirementAge + 1}
          max={120}
          step={1}
        />
      </div>
      <label className="grid gap-1.5 text-xs">
        Withdrawal strategy
        <select
          className={selectClass}
          value={p.strategy}
          onChange={(e) => update({ strategy: e.target.value as Plan["strategy"] })}
        >
          <option value="fixed">Fixed real spending</option>
          <option value="percentage">Percentage of portfolio</option>
          <option value="guardrails">Guardrails</option>
          <option value="flexible">Flexible spending</option>
        </select>
      </label>
      <PlanField
        plan={p}
        update={update}
        name="essentialPct"
        label="Essential share of spending %"
        min={1}
        max={100}
      />
    </>
  )
}
