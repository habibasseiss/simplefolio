import type { Plan } from "./model"

type RetirementInput = {
  plan: Plan
  age: number
  balance: number
  /** Purchasing power immediately before any one-off retirement shock. */
  initialBalance: number
  previousSpending: number
  /** Annual real return as a decimal, after currency conversion. */
  returnRate: number
}

export type RetirementYear = ReturnType<typeof retirementStep>

/** Pay expenses at the start of the year, then invest the remaining balance.
 * All amounts are in today's spending currency. Pension income is already net.
 */
export function retirementStep({
  plan,
  age,
  balance,
  initialBalance,
  previousSpending,
  returnRate,
}: RetirementInput) {
  const essentials = (plan.annualExpenses * plan.essentialPct) / 100
  const pension = age >= plan.pensionAge ? plan.pensionAnnual : 0
  // Portfolio losses should not reduce the budget already covered by income.
  const floor = Math.max(essentials, Math.min(plan.annualExpenses, pension))
  const netFraction = 1 - plan.taxPct / 100
  const rate = plan.withdrawalRatePct / 100
  let desiredSpending = plan.annualExpenses

  switch (plan.strategy) {
    case "fixed":
      break
    case "percentage":
      desiredSpending = pension + balance * rate * netFraction
      break
    case "guardrails": {
      // Compare the gross draw needed to repeat last year's spending with
      // the selected rate. Only the portion funded by investments is at risk.
      const draw = Math.max(0, previousSpending - pension)
      const sustainable = balance * rate * netFraction
      const change = draw > sustainable * 1.2 ? 0.9 : draw < sustainable * 0.8 ? 1.1 : 1
      desiredSpending = Math.max(floor, previousSpending * change)
      break
    }
    case "flexible": {
      const discretionary = plan.annualExpenses - floor
      const fraction = initialBalance > 0 ? Math.min(1, balance / initialBalance) : 0
      desiredSpending = floor + discretionary * fraction
      break
    }
  }

  const withdrawal = Math.min(balance, Math.max(0, desiredSpending - pension) / netFraction)
  const tax = (withdrawal * plan.taxPct) / 100
  const spending = Math.min(desiredSpending, pension + withdrawal - tax)
  const growth = (balance - withdrawal) * Math.max(-1, returnRate)
  const end = balance - withdrawal + growth
  return {
    age,
    start: balance,
    desiredSpending,
    pension,
    withdrawal,
    tax,
    spending,
    growth,
    end,
    shortfall: essentials - spending > 0.005 ? essentials - spending : 0,
  }
}

/** The constant-return counterpart to an individual simulated retirement. */
export function retirementTable(plan: Plan, initialBalance: number, realReturnPct: number) {
  let balance = initialBalance * (1 - plan.crashPct / 100)
  let previousSpending = plan.annualExpenses
  const rows: RetirementYear[] = []
  for (let age = plan.retirementAge; age < plan.endAge; age++) {
    const row = retirementStep({
      plan,
      age,
      balance,
      initialBalance,
      previousSpending,
      returnRate: realReturnPct / 100,
    })
    rows.push(row)
    previousSpending = row.spending
    balance = row.end
  }
  return rows
}
