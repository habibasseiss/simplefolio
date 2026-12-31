import { Button } from "@/components/ui/button"
import type { Plan } from "@/domain/fire/model"
import type { Simulation } from "@/domain/fire/simulation"
import type { FireInputs } from "@/domain/fire/exposure"
import { ProjectionBand } from "./projection-band"

export function duration(months: number | null) {
  if (months === null) return "Beyond horizon"
  if (months === 0) return "Reached"
  return [
    Math.floor(months / 12) && Math.floor(months / 12) + " yr",
    months % 12 && (months % 12) + " mo",
  ]
    .filter(Boolean)
    .join(" ")
}

export const panel = "rounded-xl border bg-card p-4 sm:p-5 space-y-4 min-w-0"
const muted = "text-xs text-muted-foreground"

interface Props {
  inputs: FireInputs
  plan: Plan
  result: Simulation
  money: (value: number) => string
  setSavings: (value: number) => void
}

export function AccumulationTab({ inputs, plan, result, money, setSavings }: Props) {
  return (
    <div className="grid min-w-0 gap-4">
      <FundingSummary inputs={inputs} plan={plan} result={result} money={money} />
      <PathToFire inputs={inputs} plan={plan} result={result} />
      <RetirementGap plan={plan} result={result} money={money} setSavings={setSavings} />
      <Milestones plan={plan} result={result} money={money} />
    </div>
  )
}

const ageLabel = (age: number | null, plan: Plan) =>
  age === null ? "Beyond " + plan.endAge : age.toFixed(1)

function headline(months: number | null, plan: Plan) {
  if (months === null) return "Beyond age " + plan.endAge
  if (months === 0) return "Funded today"
  return "Age " + ageLabel(plan.currentAge + months / 12, plan)
}

function FundingSummary({
  inputs,
  plan,
  result: r,
  money,
}: Pick<Props, "inputs" | "plan" | "result" | "money">) {
  const { currentYear, currentMonth, currentPortfolio } = inputs
  const { months, target } = r
  const progress = (currentPortfolio / target) * 100
  const date =
    months === null ? null : new Date(Date.UTC(currentYear, currentMonth - 1 + months, 1))
  const metrics = [
    ["Portfolio", currentPortfolio],
    ["FIRE target", target],
    ["Remaining", Math.max(0, target - currentPortfolio)],
    [
      "Supported / mo",
      ((currentPortfolio * plan.withdrawalRatePct) / 1200) * (1 - plan.taxPct / 100),
    ],
  ] as const
  return (
    <section className={panel}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className={muted}>Estimated financial independence</h2>
          <p className="my-1 text-3xl font-semibold tracking-tight">
            {headline(months, plan)}
          </p>
          <p className="text-sm">
            {date &&
              date.toLocaleDateString("en-US", {
                month: "short",
                year: "numeric",
                timeZone: "UTC",
              })}{" "}
            {date && "·"} {duration(months)}
          </p>
        </div>
        <div className="rounded-lg bg-teal-500/10 p-3">
          <p className={muted}>Funded at age {plan.retirementAge}</p>
          <p className="text-2xl font-semibold text-teal-700 dark:text-teal-300">
            {r.byGoalPct.toFixed(1)}%
          </p>
          <p className={muted}>of simulations</p>
        </div>
      </div>
      <div>
        <div className="mb-2 flex justify-between text-xs">
          <span>Target funded</span>
          <strong>{progress.toFixed(1)}%</strong>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-teal-600" style={{ width: Math.min(100, progress) + "%" }} />
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {metrics.map(([label, value]) => (
          <div key={label}>
            <dt className={muted}>{label}</dt>
            <dd className="break-words text-sm font-medium tabular-nums">{money(value)}</dd>
          </div>
        ))}
      </dl>
      <p className={muted}>
        Target covers {money(plan.annualExpenses)} per year after tax at {plan.withdrawalRatePct}
        %, before pension. Monthly support uses today’s balance.
      </p>
    </section>
  )
}

function PathToFire({
  inputs: { currency },
  plan,
  result: r,
}: Pick<Props, "inputs" | "plan" | "result">) {
  const { months, target } = r
  const horizon = Math.max(
    plan.retirementAge + 2,
    plan.currentAge + 5,
    months === null ? plan.endAge : plan.currentAge + Math.ceil(months / 12) + 2,
  )
  return (
    <section className={panel}>
      <h2 className="font-semibold">Path to FIRE · {currency}</h2>
      <ProjectionBand
        points={r.accumulation.filter((p) => p.age <= horizon)}
        currency={currency}
        target={target}
        marker={plan.retirementAge}
      />
      <p className={muted}>
        Assumes continued saving, even past the planned retirement marker. Base case uses{" "}
        {r.realReturnPct.toFixed(2)}% real growth.
      </p>
      <dl className="grid grid-cols-3 gap-2 border-t pt-3">
        {(
          [
            ["Early · P10", r.age10],
            ["Median", r.age50],
            ["Late · P90", r.age90],
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <dt className={muted}>{label}</dt>
            <dd className="text-sm">
              {value !== null && "Age "}
              {ageLabel(value, plan)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function RetirementGap({
  plan,
  result: r,
  money,
  setSavings,
}: Pick<Props, "plan" | "result" | "money" | "setSavings">) {
  const { requiredSavings } = r
  return (
    <section className={panel}>
      <h2 className="font-semibold">What if I retire at {plan.retirementAge}?</h2>
      {requiredSavings === null ? (
        <p>There is no time left to close the gap with deposits. Try a later retirement age.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xl font-medium">{money(Math.ceil(requiredSavings))} / mo</p>
              <p className={muted}>
                Required in the base case · currently {money(plan.monthlySavings)}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setSavings(Math.ceil(requiredSavings))}
            >
              Use this amount
            </Button>
          </div>
        </>
      )}
      <div className="divide-y text-sm">
        {r.sensitivity.map(({ savings, months: time }) => (
          <div key={savings} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>{money(savings)} / mo</span>
            <span>{duration(time)}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={savings === plan.monthlySavings}
              onClick={() => setSavings(savings)}
            >
              {savings === plan.monthlySavings ? "Current" : "Try"}
            </Button>
          </div>
        ))}
      </div>
    </section>
  )
}

function Milestones({
  plan,
  result: r,
  money,
}: Pick<Props, "plan" | "result" | "money">) {
  return (
    <section className={panel}>
      <h2 className="font-semibold">Milestones</h2>
      {r.milestones.map((m) => (
        <div className="flex flex-wrap justify-between gap-2 border-b pb-2 text-sm" key={m.name}>
          <span>{m.name}</span>
          <span>{money(m.target)}</span>
          <span>{duration(m.months)}</span>
        </div>
      ))}
      <p className={muted}>
        Coast is the amount needed today to reach the target by {plan.retirementAge} without
        further deposits. Its threshold changes with age. Lean and Fat illustrate 60% and 132% of
        your spending.
      </p>
    </section>
  )
}
