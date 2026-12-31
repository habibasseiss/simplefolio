import { DEFAULT_PLAN, validPlan, type Plan } from "@/domain/fire/model"
import {
  isExposure,
  summarizeExposure,
  type ExposureOverrides,
  type FireInputs,
} from "@/domain/fire/exposure"
import { defined } from "@/domain/required";

export const STORAGE_KEY = "simplefolio.fire.plans.v2"
export const LEGACY_KEY = "simplefolio.fire.assumptions.v1"

export interface Scenario {
  // Expenses and pension stay in the chosen spending currency. Savings stay in USD.
  plan: Plan
  spending: "USD" | "BRL"
  source: "custom" | 3 | 6 | 12
  useAllocation: boolean
  overrides: ExposureOverrides
}
export interface Workspace {
  active: Scenario
  saved: { name: string; scenario: Scenario }[]
}

export function parseSavedAssumptions(raw: string | null) {
  const patch: Partial<Plan> = {}
  try {
    const parsed = JSON.parse(raw ?? "null")
    for (const key of [
      "annualExpenses",
      "monthlySavings",
      "expectedReturnPct",
      "inflationPct",
      "currentAge",
      "withdrawalRatePct",
    ] as const) {
      if (Number.isFinite(parsed?.[key])) patch[key] = parsed[key]
    }
  } catch {
    /* Ignore malformed legacy settings. */
  }
  return patch
}

function isScenario(value: unknown): value is Scenario {
  if (!value || typeof value !== "object") return false
  const s: Partial<Scenario> = value
  return (
    !!s.plan &&
    validPlan(s.plan) &&
    isSpending(s.spending) &&
    isSource(s.source) &&
    typeof s.useAllocation === "boolean" &&
    isOverrides(s.overrides)
  )
}

const isSpending = (value: unknown) => value === "USD" || value === "BRL"

const isSource = (value: unknown) =>
  value === "custom" || value === 3 || value === 6 || value === 12

function isOverrides(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(isExposure)
  )
}

export function restore(raw: string | null, legacy: string | null, inputs: FireInputs): Workspace {
  try {
    const data = JSON.parse(raw ?? "null")
    if (
      isScenario(data?.active) &&
      Array.isArray(data.saved) &&
      data.saved.every(
        (item: { name?: unknown; scenario?: unknown } | null) =>
          typeof item?.name === "string" && isScenario(item.scenario),
      )
    )
      return data
  } catch {
    /* Recover from an unreadable saved workspace. */
  }
  const patch = parseSavedAssumptions(legacy)
  const plan = { ...DEFAULT_PLAN, ...patch }
  plan.retirementAge = Math.max(plan.retirementAge, plan.currentAge)
  plan.endAge = Math.max(plan.endAge, plan.retirementAge + 1)
  return {
    active: {
      plan: validPlan(plan) ? plan : DEFAULT_PLAN,
      spending: "USD",
      source: patch.monthlySavings === undefined && (inputs.savings[12] ?? -1) >= 0 ? 12 : "custom",
      useAllocation: false,
      overrides: {},
    },
    saved: [],
  }
}

export function resolveScenario(s: Scenario, inputs: FireInputs): Plan | null {
  const rate = s.spending === "USD" ? 1 : inputs.brlPerUsd
  const savings = s.source === "custom" ? s.plan.monthlySavings : inputs.savings[s.source]
  const volatility = s.useAllocation
    ? summarizeExposure(inputs.holdings, s.overrides).volatilityPct
    : s.plan.volatilityPct
  if (!rate || savings === null || savings < 0 || volatility === null) return null
  return {
    ...s.plan,
    annualExpenses: (s.plan.annualExpenses / rate) * inputs.displayRate,
    pensionAnnual: (s.plan.pensionAnnual / rate) * inputs.displayRate,
    monthlySavings: savings * inputs.displayRate,
    volatilityPct: volatility,
    fxPct: s.spending === "BRL" ? s.plan.fxPct : 0,
  }
}

export function parseReturns(raw: string) {
  const lines = raw.trim().split(/\r?\n/)
  if (/^year[,;\t]/i.test(lines[0] ?? "")) lines.shift()
  const rows: FireInputs["history"] = []
  for (const line of lines) {
    const match = line.trim().match(/^(\d{4})[,;\t]\s*([-+]?\d+(?:\.\d+)?)%?$/)
    if (!match) return null
    const year = Number(match[1])
    const returnPct = Number(match[2])
    if (returnPct < -100 || returnPct > 1000 || (rows.length && defined(rows.at(-1)).year + 1 !== year))
      return null
    rows.push({ year, returnPct })
  }
  return rows.length && rows.length <= 500 ? rows : null
}
