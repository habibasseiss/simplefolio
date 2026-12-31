import { type Plan, validPlan } from "./model"
import { retirementStep } from "./retirement"
import { defined } from "../required"

export const TRIALS = 1000

function rates(plan: Plan) {
  const mean = 1 + plan.expectedReturnPct / 100
  const conversion = (1 + plan.fxPct / 100) / (1 + plan.inflationPct / 100)
  const annual = mean * conversion
  return { mean, conversion, annual, monthly: annual ** (1 / 12) }
}

// FIRE funds the entire spending goal independently of future pension income.
function fireTarget(plan: Plan) {
  return plan.annualExpenses / (1 - plan.taxPct / 100) / (plan.withdrawalRatePct / 100)
}

function reached(balance: number, target: number) {
  return balance >= target * (1 - 1e-12)
}

function monthsUntil(portfolio: number, plan: Plan, target: number, coast = false) {
  const { monthly } = rates(plan)
  const limit = 12 * ((coast ? plan.retirementAge : plan.endAge) - plan.currentAge)
  let balance = portfolio
  for (let month = 0; month <= limit; month++) {
    const threshold = coast ? target / monthly ** (limit - month) : target
    if (reached(balance, threshold)) return month
    balance = balance * monthly + plan.monthlySavings
  }
  return null
}

export function estimateMonths(portfolio: number, plan: Plan) {
  return monthsUntil(portfolio, plan, fireTarget(plan))
}

// Solve the annuity equation using the same end-of-month timing as the chart.
function savingsNeeded(portfolio: number, plan: Plan, target: number) {
  const months = 12 * (plan.retirementAge - plan.currentAge)
  const { monthly } = rates(plan)
  const future = portfolio * monthly ** months
  if (reached(future, target)) return 0
  if (!months) return null
  const factor = monthly === 1 ? months : Math.expm1(months * Math.log(monthly)) / (monthly - 1)
  return (target - future) / factor
}

function milestones(portfolio: number, plan: Plan, target: number) {
  const coast = target / rates(plan).annual ** (plan.retirementAge - plan.currentAge)
  const points = [
    { name: "Lean FIRE", target: 0.6 * target },
    { name: "Full FIRE", target },
    { name: "Fat FIRE", target: 1.32 * target },
  ]
  return [
    { name: "Coast FIRE", target: coast, months: monthsUntil(portfolio, plan, target, true) },
    ...points.map((point) => ({ ...point, months: monthsUntil(portfolio, plan, point.target) })),
  ]
}

function sensitivity(portfolio: number, plan: Plan) {
  const baseline = plan.monthlySavings || plan.annualExpenses / 12
  const amounts = new Set([0, baseline * 0.75, baseline, baseline * 1.25, baseline * 1.5])
  return Array.from(amounts, (savings) => ({
    savings,
    months: estimateMonths(portfolio, { ...plan, monthlySavings: savings }),
  }))
}

// Same seed across scenarios for reproducible comparisons. Match the arithmetic
// mean and standard deviation of gross returns, not those of log returns.
function sampleReturn(plan: Plan) {
  const { mean, annual } = rates(plan)
  if (!plan.volatilityPct) return () => annual
  const variance = Math.log1p((plan.volatilityPct / 100 / mean) ** 2)
  const sigma = Math.sqrt(variance)
  const median = annual * Math.exp(-variance / 2)
  let seed = 314159
  function uniform() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed + 0.5) / 4294967296
  }
  return () => {
    const z = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform())
    return median * Math.exp(sigma * z)
  }
}

function interval(values: Float64Array) {
  values.sort()
  const percentile = (fraction: number) => defined(values[Math.ceil(values.length * fraction) - 1])
  return { low: percentile(0.1), median: percentile(0.5), high: percentile(0.9) }
}

function accumulate(portfolio: number, plan: Plan, target: number, sample: () => number) {
  const { currentAge, retirementAge, endAge, monthlySavings } = plan
  const { monthly } = rates(plan)
  const paths = Array.from({ length: endAge - currentAge + 1 }, () => new Float64Array(TRIALS))
  const ages = new Float64Array(TRIALS).fill(Infinity)
  function runTrial(trial: number) {
    let balance = portfolio
    defined(paths[0])[trial] = balance
    if (reached(balance, target)) ages[trial] = currentAge
    for (let year = 1; year < paths.length; year++) {
      const growth = sample() ** (1 / 12)
      for (let month = 1; month <= 12; month++) {
        balance = balance * growth + monthlySavings
        if (ages[trial] === Infinity && reached(balance, target)) {
          ages[trial] = currentAge + year - 1 + month / 12
        }
      }
      defined(paths[year])[trial] = balance
    }
  }
  for (let trial = 0; trial < TRIALS; trial++) runTrial(trial)

  // Copy before sorting the chart samples. Each retirement starts from its
  // own simulated balance on the planned date, including underfunded paths.
  const balances = defined(paths[retirementAge - currentAge]).slice()
  const funded = balances.filter((value) => reached(value, target)).length
  const dates = interval(ages)
  let base = portfolio
  const accumulation = paths.map((values, year) => {
    if (year) {
      for (let i = 0; i < 12; i++) base = base * monthly + monthlySavings
    }
    return { age: currentAge + year, base, target, ...interval(values) }
  })
  return {
    balances,
    accumulation,
    retirementBalance: defined(accumulation[retirementAge - currentAge]).base,
    byGoalPct: (funded * 100) / TRIALS,
    age10: Number.isFinite(dates.low) ? dates.low : null,
    age50: Number.isFinite(dates.median) ? dates.median : null,
    age90: Number.isFinite(dates.high) ? dates.high : null,
  }
}

function spend(
  plan: Plan,
  initialBalance: number,
  growth: (year: number) => number,
  record?: (year: number, balance: number, essentials: boolean, full: boolean) => void,
) {
  let balance = initialBalance * (1 - plan.crashPct / 100)
  let spending = plan.annualExpenses
  let total = 0
  let success = true
  let full = true
  record?.(0, balance, true, true)
  for (let age = plan.retirementAge; age < plan.endAge; age++) {
    const year = age - plan.retirementAge
    const step = retirementStep({
      plan,
      age,
      balance,
      initialBalance,
      previousSpending: spending,
      returnRate: growth(year) - 1,
    })
    spending = step.spending
    balance = step.end
    total += spending
    const met = spending + 0.005 >= plan.annualExpenses
    if (step.shortfall > 0) success = false
    if (!met) full = false
    record?.(year + 1, balance, step.shortfall <= 0, met)
  }
  return {
    end: balance,
    success,
    full,
    averageSpending: total / (plan.endAge - plan.retirementAge),
  }
}

function retire(plan: Plan, initial: number, balances: Float64Array, sample: () => number) {
  const paths = Array.from({ length: plan.endAge - plan.retirementAge + 1 }, () => ({
    base: 0,
    essentials: 0,
    spending: 0,
    values: new Float64Array(TRIALS),
  }))
  const { annual } = rates(plan)
  spend(
    plan,
    initial,
    () => annual,
    (year, balance) => {
      defined(paths[year]).base = balance
    },
  )
  let success = 0
  let full = 0
  let depleted = 0
  let total = 0
  for (let trial = 0; trial < TRIALS; trial++) {
    const result = spend(plan, defined(balances[trial]), sample, (year, balance, essentials, met) => {
      const point = defined(paths[year])
      point.values[trial] = balance
      if (essentials) point.essentials++
      if (met) point.spending++
    })
    if (result.success) success++
    if (result.full) full++
    if (result.end === 0) depleted++
    total += result.averageSpending
  }
  const retirement = paths.map((point, year) => ({
    age: plan.retirementAge + year,
    base: point.base,
    ...interval(point.values),
    essentialsPct: (point.essentials * 100) / TRIALS,
    spendingPct: (point.spending * 100) / TRIALS,
  }))
  return {
    retirement,
    medianEnd: defined(retirement.at(-1)).median,
    successPct: (success * 100) / TRIALS,
    depletionPct: (depleted * 100) / TRIALS,
    spendingSuccessPct: (full * 100) / TRIALS,
    averageSpending: total / TRIALS,
  }
}

// Annual nominal total returns in chronological order, expressed in percent.
// Replay only complete retirement windows, without wrapping or padding.
function backtest(plan: Plan, initial: number, returns: number[]) {
  const { conversion } = rates(plan)
  const windows = returns.length - (plan.endAge - plan.retirementAge) + 1
  return Array.from({ length: Math.max(0, windows) }, (_, startIndex) => ({
    startIndex,
    ...spend(plan, initial, (year) => (1 + defined(returns[startIndex + year]) / 100) * conversion),
  }))
}

export function simulate(portfolio: number, plan: Plan, historicalReturns: number[] = []) {
  if (!validPlan(plan) || !Number.isFinite(portfolio) || portfolio < 0) {
    throw new RangeError("Invalid FIRE projection inputs")
  }
  if (historicalReturns.some((value) => !Number.isFinite(value) || value < -100)) {
    throw new RangeError("Invalid historical returns")
  }
  const target = fireTarget(plan)
  const points = milestones(portfolio, plan, target)
  const sample = sampleReturn(plan)
  const { balances, ...growth } = accumulate(portfolio, plan, target, sample)
  return {
    target,
    coast: defined(points[0]).target,
    months: estimateMonths(portfolio, plan),
    requiredSavings: savingsNeeded(portfolio, plan, target),
    realReturnPct: (rates(plan).annual - 1) * 100,
    milestones: points,
    sensitivity: sensitivity(portfolio, plan),
    ...growth,
    ...retire(plan, growth.retirementBalance, balances, sample),
    history: backtest(plan, growth.retirementBalance, historicalReturns),
  }
}

export type Simulation = ReturnType<typeof simulate>
