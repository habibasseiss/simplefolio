export type Strategy = "fixed" | "percentage" | "guardrails" | "flexible"

// Amounts are in today's spending currency. All percentages are in points.
// Expected return is nominal, before FX and local inflation.
export type Plan = {
  annualExpenses: number
  monthlySavings: number
  expectedReturnPct: number
  inflationPct: number
  volatilityPct: number
  withdrawalRatePct: number
  currentAge: number
  retirementAge: number
  endAge: number
  taxPct: number
  pensionAnnual: number
  pensionAge: number
  fxPct: number
  crashPct: number
  essentialPct: number
  strategy: Strategy
}

export const DEFAULT_PLAN: Plan = {
  annualExpenses: 50_000,
  monthlySavings: 0,
  expectedReturnPct: 7,
  inflationPct: 3,
  volatilityPct: 15,
  withdrawalRatePct: 4,
  currentAge: 35,
  retirementAge: 50,
  endAge: 95,
  taxPct: 0,
  pensionAnnual: 0,
  pensionAge: 65,
  fxPct: 0,
  crashPct: 0,
  essentialPct: 80,
  strategy: "fixed",
}

const AGES = ["currentAge", "retirementAge", "endAge", "pensionAge"] as const

function hasValidTypes(plan: Plan): boolean {
  return (
    (Object.keys(DEFAULT_PLAN) as (keyof Plan)[]).every(
      (key) => key === "strategy" || Number.isFinite(plan[key]),
    ) && ["fixed", "percentage", "guardrails", "flexible"].includes(plan.strategy)
  )
}

function hasValidAges(plan: Plan): boolean {
  return (
    AGES.every((key) => Number.isInteger(plan[key]) && plan[key] >= 0 && plan[key] <= 120) &&
    plan.currentAge <= plan.retirementAge &&
    plan.retirementAge < plan.endAge
  )
}

function hasValidAmounts(plan: Plan): boolean {
  return plan.annualExpenses > 0 && plan.monthlySavings >= 0 && plan.pensionAnnual >= 0
}

const isShare = (pct: number) => pct >= 0 && pct <= 100

function hasValidRates(plan: Plan): boolean {
  return (
    plan.withdrawalRatePct > 0 &&
    plan.withdrawalRatePct <= 100 &&
    plan.taxPct >= 0 &&
    plan.taxPct < 100 &&
    isShare(plan.crashPct) &&
    isShare(plan.essentialPct) &&
    plan.volatilityPct >= 0 &&
    plan.expectedReturnPct > -100 &&
    plan.inflationPct > -100 &&
    plan.fxPct > -100
  )
}

export function validPlan(plan: Plan): boolean {
  return (
    hasValidTypes(plan) && hasValidAges(plan) && hasValidAmounts(plan) && hasValidRates(plan)
  )
}
