"use client"

import { useDeferredValue, useMemo, useState, useSyncExternalStore } from "react"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { FireInputs } from "@/domain/fire/exposure"
import type { Plan } from "@/domain/fire/model"
import { simulate, type Simulation, TRIALS } from "@/domain/fire/simulation"
import { getCurrencyLocale } from "@/lib/format"
import { AccumulationTab } from "./accumulation-tab"
import { BacktestTab } from "./backtest-tab"
import { CompareTab } from "./compare-tab"
import { ExposurePanel } from "./exposure-panel"
import { PlanControls } from "./plan-controls"
import { ProjectionNotes } from "./projection-notes"
import { RetirementPanel } from "./retirement-panel"
import { parseReturns, resolveScenario, type Scenario } from "./saved-assumptions"
import { useWorkspace } from "./use-workspace"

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

/** The simulation of the active plan, computed off the urgent render path. */
function useForecast(inputs: FireInputs, active: Scenario, csv: string) {
  const deferred = useDeferredValue(active)
  const history = useMemo(() => (csv ? parseReturns(csv) : inputs.history), [csv, inputs.history])
  const plan = useMemo(() => resolveScenario(deferred, inputs), [deferred, inputs])
  const result = useMemo(
    () =>
      plan &&
      simulate(
        inputs.currentPortfolio,
        plan,
        history?.map((row) => row.returnPct),
      ),
    [plan, inputs.currentPortfolio, history],
  )
  return { deferred, history, plan, result }
}

function Planner({ inputs }: { inputs: FireInputs }) {
  const { currency } = inputs
  const { workspace, persisted, save, change } = useWorkspace(inputs)
  // Held here because inactive tabs are unmounted.
  const [name, setName] = useState("")
  const [csv, setCsv] = useState("")
  const [fileError, setFileError] = useState(false)
  const { active } = workspace
  const forecast = useForecast(inputs, active, csv)
  const { deferred, history, plan, result } = forecast
  const formatter = new Intl.NumberFormat(getCurrencyLocale(currency), {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  })
  const money = (v: number) => formatter.format(v)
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
              <ProjectionTabs
                inputs={inputs}
                active={active}
                plan={plan}
                result={result}
                money={money}
                change={change}
              />
              <BacktestTab
                plan={plan}
                result={result}
                money={money}
                history={history}
                csv={csv}
                fileError={fileError}
                onCsv={setCsv}
                onFileError={setFileError}
              />
            </div>
          ) : (
            <p role="alert">
              A selected input is unavailable. Check spending currency, contribution history and
              allocation coverage.
            </p>
          )}
          <CompareTab
            inputs={inputs}
            workspace={workspace}
            money={money}
            name={name}
            onName={setName}
            save={save}
          />
        </Tabs>
        <ProjectionNotes />
      </div>
      <PlanControls scenario={active} inputs={inputs} change={change} />
    </div>
  )
}

/** The accumulation and withdrawal tabs */
function ProjectionTabs({
  inputs,
  active,
  plan,
  result,
  money,
  change,
}: {
  inputs: FireInputs
  active: Scenario
  plan: Plan
  result: Simulation
  money: (value: number) => string
  change: (patch: Partial<Scenario>) => void
}) {
  const { currency, displayRate, currentYear } = inputs
  const setSavings = (value: number) =>
    change({ source: "custom", plan: { ...active.plan, monthlySavings: value / displayRate } })
  return (
    <>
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
    </>
  )
}
