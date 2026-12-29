import { useState } from "react"
import { Input } from "@/components/ui/input"
import { DEFAULT_PLAN, type Plan } from "@/domain/fire/model"
import { summarizeExposure, type FireInputs } from "@/domain/fire/exposure"
import type { Scenario } from "./saved-assumptions"

export const selectClass = "w-full min-w-0 rounded-md border bg-background px-2 py-2 text-sm"

function Field({
  label,
  value,
  min,
  max,
  onChange,
  step = 0.01,
  slider,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (value: number) => void
  slider?: { max: number; step: number }
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const invalid =
    draft !== null &&
    (!draft ||
      Number(draft) < min ||
      Number(draft) > max ||
      (step === 1 && !Number.isInteger(Number(draft))))
  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5 text-xs font-medium">
        {label}
        <Input
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft ?? Number(value.toFixed(2))}
          aria-invalid={invalid}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur()
          }}
          onBlur={() => {
            if (draft !== null && !invalid) onChange(Number(draft))
            setDraft(null)
          }}
        />
      </label>
      {invalid && (
        <small role="alert">
          Enter {min} to {max}. Invalid edits revert.
        </small>
      )}
      {slider && (
        <input
          type="range"
          aria-label={label + " slider"}
          min={min}
          max={Math.max(slider.max, value)}
          step={slider.step}
          value={value}
          className="h-3 w-full cursor-pointer accent-primary"
          onChange={(e) => onChange(Number(e.target.value))}
        />
      )}
    </div>
  )
}

export function PlanControls({
  scenario,
  inputs,
  change,
}: {
  scenario: Scenario
  inputs: FireInputs
  change: (patch: Partial<Scenario>) => void
}) {
  const { plan: p, source, spending } = scenario
  const { currency, displayRate, brlPerUsd, savings } = inputs
  const update = (patch: Partial<Plan>) => change({ plan: { ...p, ...patch } })
  const exposure = summarizeExposure(inputs.holdings, scenario.overrides)
  const amount = (v: number) => Math.round(v * displayRate).toLocaleString("en-US")
  const field = (
    key: Exclude<keyof Plan, "strategy">,
    label: string,
    min: number,
    max: number,
    step = 0.01,
    slider?: { max: number; step: number },
  ) => (
    <Field
      label={label}
      value={p[key]}
      min={min}
      max={max}
      step={step}
      slider={slider}
      onChange={(v) => update({ [key]: v })}
    />
  )
  return (
    <aside
      id="fire-controls"
      className="bg-card grid min-w-0 gap-4 self-start rounded-xl border p-4 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto"
    >
      <h2 className="text-sm font-semibold">Plan assumptions</h2>
      <a href="#fire-results" className="text-sm underline lg:hidden">
        Back to results
      </a>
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
        {field("retirementAge", "Retire at", p.currentAge, p.endAge - 1, 1)}
      </div>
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
      {field("annualExpenses", "Annual spending · " + spending, 1, 1e10, 0.01, {
        max: 150000 * (spending === "BRL" ? 5 : 1),
        step: 500,
      })}
      <label className="grid gap-1.5 text-xs">
        Monthly savings · {currency}
        <select
          className={selectClass}
          value={source}
          onChange={(e) => {
            const v = e.target.value
            if (v === "custom")
              change({
                source: v,
                plan: {
                  ...p,
                  monthlySavings:
                    source === "custom"
                      ? p.monthlySavings
                      : Math.max(0, savings[source] ?? p.monthlySavings),
                },
              })
            else change({ source: Number(v) as 3 | 6 | 12 })
          }}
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
      <div className="grid grid-cols-2 gap-3">
        {field("withdrawalRatePct", "Withdrawal %", 0.1, 30)}
        {field("endAge", "Plan through age", p.retirementAge + 1, 120, 1)}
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
      {field("essentialPct", "Essential share of spending %", 1, 100)}
      <details open className="border-t pt-3">
        <summary className="cursor-pointer text-sm font-medium">Market assumptions</summary>
        <div className="mt-3 grid gap-3">
          {field("expectedReturnPct", "Nominal USD return %", -50, 50, 0.01, {
            max: 20,
            step: 0.25,
          })}
          {field("inflationPct", spending + " spending inflation %", -10, 50)}
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={scenario.useAllocation}
              disabled={exposure.volatilityPct === null && !scenario.useAllocation}
              onChange={(e) => change({ useAllocation: e.target.checked })}
            />
            Use allocation volatility{" "}
            {exposure.volatilityPct !== null && "· " + exposure.volatilityPct.toFixed(1) + "%"}
          </label>
          {!scenario.useAllocation && field("volatilityPct", "Annual volatility %", 0, 100)}
          {field("crashPct", "Loss at retirement %", 0, 100)}
          {spending === "BRL" && (
            <>
              {field("fxPct", "Annual USD appreciation vs BRL %", -50, 50)}
              <small>
                Today’s BRL per USD · {brlPerUsd?.toFixed(4) ?? "unavailable"}. Positive
                appreciation increases local purchasing power.
              </small>
            </>
          )}
        </div>
      </details>
      <details className="border-t pt-3">
        <summary className="cursor-pointer text-sm font-medium">Taxes &amp; pension</summary>
        <div className="mt-3 grid gap-3">
          {field("taxPct", "Effective tax on gross withdrawals %", 0, 99)}
          {field("pensionAnnual", "Annual net pension / INSS · " + spending, 0, 1e10)}
          {field("pensionAge", "Pension begins at age", 0, 120, 1)}
          <small>
            Pension offsets retirement spending from this age. The FIRE target excludes pension
            income.
          </small>
        </div>
      </details>
    </aside>
  )
}
