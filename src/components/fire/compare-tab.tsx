import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TabsContent } from "@/components/ui/tabs"
import type { FireInputs } from "@/domain/fire/exposure"
import type { Plan } from "@/domain/fire/model"
import { estimateMonths } from "@/domain/fire/simulation"
import { duration, panel } from "./accumulation-tab"
import { resolveScenario, type Workspace } from "./saved-assumptions"

export function CompareTab({
  inputs,
  workspace: { active, saved },
  money,
  name,
  onName,
  save,
}: {
  inputs: FireInputs
  workspace: Workspace
  money: (value: number) => string
  /** Draft name of the plan to save */
  name: string
  onName: (name: string) => void
  save: (next: Workspace) => void
}) {
  return (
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
          onName("")
        }}
      >
        <Input
          maxLength={48}
          aria-label="Scenario name"
          placeholder="Scenario name"
          value={name}
          onChange={(e) => onName(e.target.value)}
        />
        <Button disabled={!name.trim() || saved.some((s) => s.name === name.trim())}>
          Save plan
        </Button>
      </form>
      {[{ name: "Current", scenario: active }, ...saved].map(({ name, scenario }, index) => (
        <ScenarioSummary
          key={index}
          name={name}
          plan={resolveScenario(scenario, inputs)}
          portfolio={inputs.currentPortfolio}
          money={money}
        >
          {index > 0 && (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => save({ saved, active: scenario })}>
                Load
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => save({ active, saved: saved.filter((_, i) => i !== index - 1) })}
              >
                Remove
              </Button>
            </div>
          )}
        </ScenarioSummary>
      ))}
    </TabsContent>
  )
}

function ScenarioSummary({
  name,
  plan: p,
  portfolio,
  money,
  children,
}: {
  name: string
  plan: Plan | null
  portfolio: number
  money: (value: number) => string
  children: ReactNode
}) {
  return (
    <div className="grid gap-2 border-t pt-3 text-sm">
      <strong className="break-words">{name}</strong>
      {p ? (
        <>
          <span>
            {duration(estimateMonths(portfolio, p))} to FIRE · retire at{" "}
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
      {children}
    </div>
  )
}
