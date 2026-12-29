"use client"

import { useDeferredValue, useMemo, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { FireInputs } from "@/domain/fire/exposure"
import { estimateMonths, simulate, TRIALS } from "@/domain/fire/simulation"
import { getCurrencyLocale } from "@/lib/format"
import { AccumulationTab, duration, panel } from "./accumulation-tab"
import { PlanControls } from "./plan-controls"
import { RetirementPanel } from "./retirement-panel"
import { ExposurePanel } from "./exposure-panel"
import {
  LEGACY_KEY,
  STORAGE_KEY,
  parseReturns,
  resolveScenario,
  restore,
  type Scenario,
  type Workspace,
} from "./saved-assumptions"

const subscribe = () => () => {}

export function FirePlanner(inputs: FireInputs) {
  // Wait for browser storage before computing or displaying personal forecasts.
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
  return hydrated ? <Planner inputs={inputs} /> : <p>Loading plan…</p>
}

function Planner({ inputs }: { inputs: FireInputs }) {
  const { currentPortfolio, currency, displayRate, currentYear } = inputs
  const [workspace, setWorkspace] = useState(() => {
    try {
      return restore(localStorage.getItem(STORAGE_KEY), localStorage.getItem(LEGACY_KEY), inputs)
    } catch {
      return restore(null, null, inputs)
    }
  })
  const [persisted, setPersisted] = useState(true)
  const [name, setName] = useState("")
  const [csv, setCsv] = useState("")
  const [fileError, setFileError] = useState(false)
  const { active, saved } = workspace
  const deferred = useDeferredValue(active)
  const history = useMemo(() => (csv ? parseReturns(csv) : inputs.history), [csv, inputs.history])
  const plan = useMemo(() => resolveScenario(deferred, inputs), [deferred, inputs])
  const result = useMemo(
    () =>
      plan &&
      simulate(
        currentPortfolio,
        plan,
        history?.map((row) => row.returnPct),
      ),
    [plan, currentPortfolio, history],
  )
  const formatter = new Intl.NumberFormat(getCurrencyLocale(currency), {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  })
  const money = (v: number) => formatter.format(v)
  function save(next: Workspace) {
    setWorkspace(next)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      setPersisted(true)
    } catch {
      setPersisted(false)
    }
  }
  const change = (patch: Partial<Scenario>) => save({ saved, active: { ...active, ...patch } })
  const setSavings = (value: number) =>
    change({ source: "custom", plan: { ...active.plan, monthlySavings: value / displayRate } })
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_19rem]">
      <div id="fire-results" className="grid min-w-0 content-start gap-4">
        <a href="#fire-controls" className="text-sm underline lg:hidden">
          Edit assumptions
        </a>
        {!persisted && (
          <p role="alert">Browser storage unavailable. Changes will last only for this session.</p>
        )}
        <Tabs defaultValue="accumulation" className="min-w-0 gap-4">
          <TabsList className="h-auto max-w-full flex-wrap">
            <TabsTrigger value="accumulation">Accumulation</TabsTrigger>
            <TabsTrigger value="withdrawal">Withdrawal</TabsTrigger>
            <TabsTrigger value="backtest">Backtest</TabsTrigger>
            <TabsTrigger value="compare">Scenarios</TabsTrigger>
          </TabsList>
          {plan && result ? (
            <div className="grid min-w-0 gap-4" aria-busy={active !== deferred}>
              <p className="text-xs text-muted-foreground">
                Today’s {currency} · {deferred.spending} spending power ·{" "}
                {TRIALS.toLocaleString("en-US")} simulations {active !== deferred && "· Updating…"}
              </p>
              <TabsContent value="accumulation" className="grid min-w-0 gap-4">
                <AccumulationTab
                  inputs={inputs}
                  plan={plan}
                  result={result}
                  money={money}
                  setSavings={setSavings}
                />
                <ExposurePanel
                  holdings={inputs.holdings}
                  currency={currency}
                  overrides={active.overrides}
                  onChange={(overrides) => change({ overrides })}
                />
              </TabsContent>
              <TabsContent value="withdrawal" className="min-w-0">
                <RetirementPanel
                  plan={plan}
                  currency={currency}
                  result={result}
                  year={currentYear}
                  onChange={(patch) => change({ plan: { ...active.plan, ...patch } })}
                />
              </TabsContent>
              <TabsContent value="backtest" className={panel}>
                <h2 className="font-semibold">Historical retirement replay</h2>
                <p className="text-sm">
                  Start with {money(result.retirementBalance)} before any crash. Replay each
                  complete {plan.endAge - plan.retirementAge}-year sequence of nominal USD returns
                  using your spending, inflation and FX assumptions.
                </p>
                <p className="text-xs text-muted-foreground">
                  {csv ? "Imported history" : "Portfolio time-weighted returns at current FX"} ·{" "}
                  {history?.length ?? 0} complete years{" "}
                  {history?.length ? "(" + history[0].year + "–" + history.at(-1)!.year + ")" : ""}
                </p>
                <label className="grid gap-2 text-sm">
                  Load annual total returns locally (CSV)
                  <Input
                    type="file"
                    accept=".csv,.txt"
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ""
                      if (!file) return
                      try {
                        const raw = file.size <= 64000 ? await file.text() : ""
                        if (!parseReturns(raw)) throw new Error()
                        setCsv(raw)
                        setFileError(false)
                      } catch {
                        setFileError(true)
                      }
                    }}
                  />
                </label>
                <p className="text-xs text-muted-foreground">
                  One row per consecutive year, oldest first, e.g. 2001,-11.9. Up to 500 years. File
                  contents stay in this tab.
                </p>
                {fileError && (
                  <p role="alert">
                    Invalid CSV. Check years and percentages. Previous history retained.
                  </p>
                )}
                {csv && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setCsv("")
                      setFileError(false)
                    }}
                  >
                    Use portfolio history
                  </Button>
                )}
                {result.history.length ? (
                  <>
                    <p>
                      {result.history.filter((h) => h.success).length} of {result.history.length}{" "}
                      windows covered essentials every year.
                    </p>
                    <div className="max-h-96 overflow-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr>
                            <th>Start</th>
                            <th>Essentials</th>
                            <th>Avg. spending</th>
                            <th>End balance</th>
                          </tr>
                        </thead>
                        <tbody>
                          {result.history.map((h) => (
                            <tr key={h.startIndex} className="border-t">
                              <td className="py-2">{history?.[h.startIndex].year}</td>
                              <td>{h.success ? "Met" : "Shortfall"}</td>
                              <td>{money(h.averageSpending)}</td>
                              <td>{money(h.end)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : (
                  <p>
                    Insufficient history for this retirement duration. Load a longer series to
                    replay it.
                  </p>
                )}
              </TabsContent>
            </div>
          ) : (
            <p role="alert">
              A selected input is unavailable. Check spending currency, contribution history and
              allocation coverage.
            </p>
          )}
          <TabsContent value="compare" className={panel}>
            <h2 className="font-semibold">Compare plans</h2>
            <p className="text-xs text-muted-foreground">
              Saved in this browser. All plans use today’s portfolio. Linked contribution averages
              and allocation update with your holdings.
            </p>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (!name.trim()) return
                save({ active, saved: [...saved, { name: name.trim(), scenario: active }] })
                setName("")
              }}
            >
              <Input
                maxLength={48}
                aria-label="Scenario name"
                placeholder="Scenario name"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <Button disabled={!name.trim() || saved.some((s) => s.name === name.trim())}>
                Save plan
              </Button>
            </form>
            {[{ name: "Current", scenario: active }, ...saved].map(({ name, scenario }, index) => {
              const p = resolveScenario(scenario, inputs)
              return (
                <div key={index} className="grid gap-2 border-t pt-3 text-sm">
                  <strong className="break-words">{name}</strong>
                  {p ? (
                    <>
                      <span>
                        {duration(estimateMonths(currentPortfolio, p))} to FIRE · retire at{" "}
                        {p.retirementAge} · {p.strategy}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {money(p.monthlySavings)}/mo saved · {money(p.annualExpenses)}/yr spent ·{" "}
                        {p.withdrawalRatePct}% draw · {p.expectedReturnPct}% return
                      </span>
                    </>
                  ) : (
                    "Missing inputs"
                  )}
                  {index > 0 && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => save({ saved, active: scenario })}
                      >
                        Load
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          save({ active, saved: saved.filter((_, i) => i !== index - 1) })
                        }
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
          </TabsContent>
        </Tabs>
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
      </div>
      <PlanControls scenario={active} inputs={inputs} change={change} />
    </div>
  )
}
