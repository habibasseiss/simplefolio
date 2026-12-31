import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TabsContent } from "@/components/ui/tabs"
import type { FireInputs } from "@/domain/fire/exposure"
import type { Plan } from "@/domain/fire/model"
import type { Simulation } from "@/domain/fire/simulation"
import { panel } from "./accumulation-tab"
import { parseReturns } from "./saved-assumptions"

type History = FireInputs["history"] | null

export function BacktestTab({
  plan,
  result,
  money,
  history,
  csv,
  fileError,
  onCsv,
  onFileError,
}: {
  plan: Plan
  result: Simulation
  money: (value: number) => string
  history: History
  /** Imported returns, or empty while the portfolio's own are used */
  csv: string
  fileError: boolean
  onCsv: (csv: string) => void
  onFileError: (failed: boolean) => void
}) {
  async function load(file: File) {
    try {
      const raw = file.size <= 64000 ? await file.text() : ""
      if (!parseReturns(raw)) throw new Error()
      onCsv(raw)
      onFileError(false)
    } catch {
      onFileError(true)
    }
  }

  return (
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
        {history?.length ? "(" + history[0]?.year + "–" + history.at(-1)?.year + ")" : ""}
      </p>
      <label className="grid gap-2 text-sm">
        Load annual total returns locally (CSV)
        <Input
          type="file"
          accept=".csv,.txt"
          onChange={async (e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (file) await load(file)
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
            onCsv("")
            onFileError(false)
          }}
        >
          Use portfolio history
        </Button>
      )}
      <ReplayResults result={result} history={history} money={money} />
    </TabsContent>
  )
}

function ReplayResults({
  result,
  history,
  money,
}: {
  result: Simulation
  history: History
  money: (value: number) => string
}) {
  if (!result.history.length) {
    return (
      <p>
        Insufficient history for this retirement duration. Load a longer series to
        replay it.
      </p>
    )
  }
  return (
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
                <td className="py-2">{history?.[h.startIndex]?.year}</td>
                <td>{h.success ? "Met" : "Shortfall"}</td>
                <td>{money(h.averageSpending)}</td>
                <td>{money(h.end)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
