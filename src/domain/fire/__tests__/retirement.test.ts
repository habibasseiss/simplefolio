import { describe, expect, it } from "vitest"
import { DEFAULT_PLAN, type Plan } from "../model"
import { retirementStep, retirementTable } from "../retirement"

const plan: Plan = {
  ...DEFAULT_PLAN,
  strategy: "fixed",
  annualExpenses: 40_000,
  retirementAge: 50,
  endAge: 53,
  pensionAge: 52,
  pensionAnnual: 0,
  taxPct: 0,
  essentialPct: 75,
  crashPct: 0,
  withdrawalRatePct: 4,
}

function step(patch: Partial<Plan>, balance = 1_000_000) {
  return retirementStep({
    plan: { ...plan, ...patch },
    balance,
    initialBalance: 1_000_000,
    previousSpending: 40_000,
    age: 50,
    returnRate: 0.1,
  })
}

describe("real retirement cash flows", () => {
  it("grosses up the gap after pension and invests only the unspent balance", () => {
    const row = step({ taxPct: 20, pensionAnnual: 8_000, pensionAge: 50 })
    expect(row).toMatchObject({
      withdrawal: 40_000,
      tax: 8_000,
      spending: 40_000,
      growth: 96_000,
      end: 1_056_000,
    })
  })

  it("limits withdrawals to available funds, reporting unmet needs separately", () => {
    expect(step({}, 20_000)).toMatchObject({
      spending: 20_000,
      withdrawal: 20_000,
      shortfall: 10_000,
      end: 0,
    })
    expect(step({}, 35_000)).toMatchObject({ shortfall: 0, spending: 35_000 })
  })

  it("lets a pension cover spending without requiring investments", () => {
    const rows = retirementTable({ ...plan, pensionAnnual: 45_000 }, 0, 0)
    expect(rows.map((row) => row.spending)).toEqual([0, 0, 40_000])
    expect(rows[2]).toMatchObject({ withdrawal: 0, shortfall: 0 })
  })

  it.each(["guardrails", "flexible"] as const)(
    "restores the full budget under %s when a later pension can fund it",
    (strategy) => {
      const rows = retirementTable({ ...plan, strategy, pensionAnnual: 45_000 }, 0, 0)
      expect(rows[2]).toMatchObject({ withdrawal: 0, spending: 40_000, shortfall: 0 })
    },
  )

  it("scales a percentage withdrawal to the current balance and taxes the draw", () => {
    expect(step({ strategy: "percentage", taxPct: 10 }, 500_000)).toMatchObject({
      withdrawal: 20_000,
      spending: 18_000,
      shortfall: 12_000,
    })
  })

  it("uses guardrails to cut, hold or raise spending, protecting essentials", () => {
    const strategy = "guardrails"
    expect(step({ strategy }, 750_000).spending).toBe(36_000)
    expect(step({ strategy }).spending).toBe(40_000)
    expect(step({ strategy }, 1_500_000).spending).toBe(44_000)
    const rows = retirementTable({ ...plan, strategy }, 500_000, 0)
    expect(rows.map((row) => row.spending)).toEqual([36_000, 32_400, 30_000])
  })

  it("scales discretionary spending after a shock, applying the shock only once", () => {
    const rows = retirementTable({ ...plan, strategy: "flexible", crashPct: 50 }, 1_000_000, 0)
    expect(rows[0]).toMatchObject({ age: 50, start: 500_000, spending: 35_000, end: 465_000 })
    expect(rows[1]).toMatchObject({ age: 51, start: 465_000, spending: 34_650 })
    expect(rows.at(-1)?.age).toBe(52)
    expect(step({ strategy: "flexible" }, 2_000_000).spending).toBe(40_000)
  })
})
