import type { Holding } from "@/domain/portfolio/holdings"
import { defined } from "@/domain/required";

export type FireHolding = Pick<Holding, "symbol" | "name" | "instrumentType"> & {
  value: number
}

export interface FireInputs {
  currency: string
  currentPortfolio: number
  currentYear: number
  currentMonth: number
  displayRate: number
  brlPerUsd: number | null
  savings: Record<3 | 6 | 12, number | null>
  holdings: FireHolding[]
  history: { year: number; returnPct: number }[]
}

// Scenario assumptions, not measured volatilities or a covariance model.
export const exposures = {
  stocks: { label: "Equities", volatility: 18 },
  bonds: { label: "Bonds", volatility: 7 },
  cash: { label: "Cash & equivalents", volatility: 1 },
  property: { label: "Real estate", volatility: 20 },
  commodities: { label: "Commodities", volatility: 22 },
  crypto: { label: "Crypto", volatility: 60 },
  other: { label: "Unclassified", volatility: null },
} as const

export type Exposure = keyof typeof exposures
export type ExposureOverrides = Partial<Record<string, Exposure>>

export function isExposure(value: unknown): value is Exposure {
  return typeof value === "string" && Object.hasOwn(exposures, value)
}

interface ExposureRule {
  exposure: Exposure
  symbol?: RegExp
  name: RegExp
}

/** Checked in order; the first rule that matches the ticker or the name wins. */
const RULES: ExposureRule[] = [
  {
    exposure: "cash",
    symbol: /^(SGOV|BIL|USFR|TFLO|SHV)$/,
    name: /money market|0-3 month treasury/i,
  },
  {
    exposure: "crypto",
    symbol: /^(IBIT|FBTC|GBTC|ETHE|ETHA|BITO|[A-Z0-9]+-(USD|BRL))$/,
    name: /\b(bitcoin|ether|ethereum)\b/i,
  },
  {
    exposure: "bonds",
    symbol:
      /^(BND|BNDX|AGG|IEF|TLT|TIP|VGIT|VGLT|VCSH|LQD|HYG|SHY|VTIP|IMAB11\.SA|B5P211\.SA)$/,
    name: /\b(bonds?|treasur(y|ies)|fixed income|renda fixa)\b/i,
  },
  {
    exposure: "property",
    symbol: /^(VNQ|VNQI|SCHH|IYR|XLRE)$/,
    name: /\b(REITs?|FII|real estate|imobili[áa]rio)\b/i,
  },
  {
    exposure: "commodities",
    symbol: /^(GLD|IAU|SLV|GLDM|DBC|PDBC|GOLD11\.SA)$/,
    name: /\b(commodit(y|ies)|gold trust|physical (gold|silver))\b/i,
  },
  {
    exposure: "other",
    name: /\b(multi.asset|balanced|target (date|retirement)|allocation|leveraged|inverse)\b/i,
  },
]

export function classifyExposure(holding: FireHolding): Exposure {
  if (holding.instrumentType === "BOND") return "bonds"
  const symbol = holding.symbol.toUpperCase()
  const name = holding.name ?? ""
  const rule = RULES.find((r) => r.symbol?.test(symbol) || r.name.test(name))
  return rule?.exposure ?? "stocks"
}

export function summarizeExposure(holdings: FireHolding[], overrides: ExposureOverrides) {
  const totals = new Map<Exposure, number>()
  let total = 0
  for (const holding of holdings) {
    const override = overrides[holding.symbol]
    const key = isExposure(override) ? override : classifyExposure(holding)
    totals.set(key, (totals.get(key) ?? 0) + holding.value)
    total += holding.value
  }
  const buckets = Array.from(totals, ([key, value]) => ({
    key,
    label: exposures[key].label,
    value,
    pct: total > 0 ? (value / total) * 100 : 0,
  })).sort((a, b) => b.value - a.value)
  const volatilityPct =
    total > 0 && !totals.has("other")
      ? buckets.reduce((sum, { key, pct }) => sum + (pct / 100) * defined(exposures[key].volatility), 0)
      : null
  return { buckets, volatilityPct }
}
