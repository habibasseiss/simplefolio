import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { FirePlanner } from "../fire-planner"
import { LEGACY_KEY, parseReturns, restore, resolveScenario } from "../saved-assumptions"
import type { FireInputs } from "@/domain/fire/exposure"

vi.mock("../projection-band", () => ({ ProjectionBand: () => null }))

const inputs: FireInputs = {
  currentPortfolio: 200000,
  currentYear: 2026,
  currentMonth: 12,
  currency: "USD",
  displayRate: 1,
  brlPerUsd: 5,
  holdings: [],
  savings: { 3: 700, 6: 900, 12: 1000 },
  history: [],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("recalculates the target and preserves a BRL spending budget and saved scenarios", () => {
  const storage = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  })
  localStorage.setItem(LEGACY_KEY, JSON.stringify({ currentAge: 40, monthlySavings: 1100 }))
  const view = render(<FirePlanner {...inputs} />)
  expect(screen.getByLabelText("Current age")).toHaveValue(40)
  const rate = screen.getByLabelText("Withdrawal %")
  fireEvent.change(rate, { target: { value: "3" } })
  fireEvent.blur(rate)
  expect(screen.getAllByText("$1,666,667").length).toBeGreaterThan(0)
  fireEvent.change(screen.getByLabelText("Spending currency"), { target: { value: "BRL" } })
  expect(screen.getByLabelText("Annual spending · BRL")).toHaveValue(250000)
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Scenarios" }), { button: 0 })
  fireEvent.change(screen.getByLabelText("Scenario name"), { target: { value: "Conservative" } })
  fireEvent.click(screen.getByText("Save plan"))
  expect(screen.getByText("Conservative")).toBeInTheDocument()
  view.unmount()
  render(<FirePlanner {...inputs} brlPerUsd={4} />)
  expect(screen.getByLabelText("Annual spending · BRL")).toHaveValue(250000)
  expect(screen.getAllByText("$2,083,333").length).toBeGreaterThan(0)
})

it("uses complete consecutive years for CSV replay and rejects gaps", () => {
  expect(parseReturns("year,return\n2000,-10%\n2001,2")).toEqual([
    { year: 2000, returnPct: -10 },
    { year: 2001, returnPct: 2 },
  ])
  expect(parseReturns("2000,1\n2002,2")).toBeNull()
  expect(parseReturns("2000,-101")).toBeNull()
})

it("uses live savings and refuses missing FX instead of inventing a rate", () => {
  const { active } = restore(null, null, inputs)
  expect(resolveScenario(active, inputs)?.monthlySavings).toBe(1000)
  expect(resolveScenario({ ...active, spending: "BRL" }, { ...inputs, brlPerUsd: null })).toBeNull()
})

it("replays only complete windows from a locally selected return series", async () => {
  render(<FirePlanner {...inputs} />)
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Backtest" }), { button: 0 })
  expect(screen.getByText(/Insufficient history/)).toBeInTheDocument()
  const raw = Array.from({ length: 46 }, (_, i) => 1970 + i + ",5").join("\n")
  fireEvent.change(screen.getByLabelText(/Load annual total returns/), {
    target: { files: [{ size: raw.length, text: async () => raw }] },
  })
  expect(await screen.findByText(/of 2 windows covered/)).toBeInTheDocument()
  fireEvent.click(screen.getByText("Use portfolio history"))
  expect(screen.getByText(/Insufficient history/)).toBeInTheDocument()
})
