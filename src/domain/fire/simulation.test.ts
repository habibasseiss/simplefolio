import { describe, expect, it } from "vitest"
import { DEFAULT_PLAN, validPlan } from "./model"
import { estimateMonths, simulate } from "./simulation"
import { defined } from "@/domain/required";

const flat = {
  ...DEFAULT_PLAN,
  annualExpenses: 12_000,
  monthlySavings: 1_000,
  withdrawalRatePct: 4,
  currentAge: 40,
  retirementAge: 45,
  endAge: 48,
  volatilityPct: 0,
  expectedReturnPct: 3,
  inflationPct: 3,
}

describe("FIRE in spending-currency purchasing power", () => {
  it("ties the timeline, Coast, the chart and reverse calculator to one after-tax target", () => {
    const plan = { ...flat, taxPct: 20, withdrawalRatePct: 3 }
    const result = simulate(440_000, plan)
    expect(result.target).toBeCloseTo(500_000)
    expect(result.coast).toBeCloseTo(result.target)
    expect(result.months).toBe(60)
    expect(result.requiredSavings).toBeCloseTo(1000)
    expect(result.retirementBalance).toBeCloseTo(result.target)
    expect(result.accumulation[5]?.base).toBeCloseTo(result.target)
    expect(result.byGoalPct).toBe(100)
    expect(result.age10).toBe(45)
    expect(result.age90).toBe(45)
    expect(result.milestones.find((m) => m.name === "Full FIRE")?.months).toBe(60)
    expect(result.sensitivity.find((s) => s.savings === 1000)?.months).toBe(60)
  })

  it("converts annual growth into monthly compounding with end-of-month deposits", () => {
    const plan = { ...flat, fxPct: 10 }
    const result = simulate(100_000, plan)
    const monthly = 1.1 ** (1 / 12) - 1
    expect(result.accumulation[1]?.base).toBeCloseTo(110_000 + (1000 * 0.1) / monthly)
    expect(result.coast).toBeCloseTo(300_000 / 1.1 ** 5)
    expect(estimateMonths(100_000, { ...plan, monthlySavings: defined(result.requiredSavings) })).toBe(60)
    expect(result.age50).toBeCloseTo(40 + defined(result.months) / 12)
  })

  it("distinguishes immediate, impossible and zero-savings targets without fake dates", () => {
    const now = { ...flat, retirementAge: 40, monthlySavings: 0 }
    expect(simulate(300_000, now)).toMatchObject({ months: 0, requiredSavings: 0, byGoalPct: 100 })
    expect(simulate(100, now)).toMatchObject({ months: null, requiredSavings: null, byGoalPct: 0 })
    expect(estimateMonths(100, { ...flat, monthlySavings: 0 })).toBeNull()
  })

  it("applies a one-time retirement shock, then pays age-based pension income", () => {
    const now = { ...flat, retirementAge: 40, crashPct: 100, pensionAnnual: 12_000 }
    const covered = simulate(300_000, { ...now, pensionAge: 40 })
    expect(covered).toMatchObject({
      successPct: 100,
      spendingSuccessPct: 100,
      medianEnd: 0,
      depletionPct: 100,
    })
    expect(covered.retirement[0]?.base).toBe(0)
    const late = simulate(300_000, { ...now, pensionAge: 41 })
    expect(late.successPct).toBe(0)
    expect(late.retirement[1]?.essentialsPct).toBe(0)
    expect(late.retirement[2]?.essentialsPct).toBe(100)
  })

  it("uses complete overlapping windows in the entered order, including losses", () => {
    const plan = { ...flat, retirementAge: 40, endAge: 42 }
    const result = simulate(300_000, plan, [-100, 3, 3])
    expect(result.history).toHaveLength(2)
    expect(result.history[0]).toMatchObject({ startIndex: 0, success: false, end: 0 })
    expect(result.history[1]).toMatchObject({ startIndex: 1, success: true, end: 276_000 })
    expect(simulate(300_000, plan, [3]).history).toEqual([])
  })

  it("samples a reproducible distribution and preserves failed paths in age percentiles", () => {
    const plan = { ...flat, volatilityPct: 30 }
    const a = simulate(240_000, plan)
    expect(a).toEqual(simulate(240_000, plan))
    expect(a.age90).toBeNull()
    expect(a.byGoalPct).toBeGreaterThan(0)
    expect(a.byGoalPct).toBeLessThan(100)
    expect(a.accumulation[1]?.low).toBeLessThan(defined(a.accumulation[1]?.median))
    expect(a.accumulation[1]?.high).toBeGreaterThan(defined(a.accumulation[1]?.median))
  })

  it("rejects invalid assumptions before any projection", () => {
    expect(validPlan(DEFAULT_PLAN)).toBe(true)
    for (const patch of [
      { taxPct: 100 },
      { retirementAge: 48 },
      { annualExpenses: NaN },
      { withdrawalRatePct: 0 },
      { currentAge: 46 },
      { volatilityPct: -1 },
    ]) {
      expect(validPlan({ ...flat, ...patch })).toBe(false)
    }
  })
})
