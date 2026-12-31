"use client"

import {
  classifyExposure,
  exposures,
  isExposure,
  summarizeExposure,
  type Exposure,
  type ExposureOverrides,
  type FireHolding,
} from "@/domain/fire/exposure"
import { formatCurrency } from "@/lib/format"

const colors: Record<Exposure, string> = {
  stocks: "bg-blue-500",
  bonds: "bg-teal-500",
  cash: "bg-slate-400",
  property: "bg-orange-500",
  commodities: "bg-amber-400",
  crypto: "bg-violet-500",
  other: "bg-stone-400",
}

interface ExposurePanelProps {
  holdings: FireHolding[]
  overrides: ExposureOverrides
  onChange: (overrides: ExposureOverrides) => void
  currency: string
}

export function ExposurePanel({ holdings, overrides, onChange, currency }: ExposurePanelProps) {
  const { buckets, volatilityPct } = summarizeExposure(holdings, overrides)

  function setExposure(symbol: string, value: string) {
    const next = { ...overrides }
    if (isExposure(value)) next[symbol] = value
    else delete next[symbol]
    onChange(next)
  }

  return (
    <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4 text-sm">
      <h2 className="text-base font-medium">Portfolio exposure</h2>
      {!buckets.length ? (
        <p className="text-muted-foreground">No priced holdings to classify.</p>
      ) : (
        <>
          <div aria-hidden="true" className="flex h-2 gap-px overflow-hidden rounded-full">
            {buckets.map(({ key, pct }) => (
              <div key={key} className={colors[key]} style={{ width: pct + "%" }} />
            ))}
          </div>
          <ul className="space-y-2 tabular-nums">
            {buckets.map(({ key, label, value, pct }) => (
              <li key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-2">
                  <span className={`size-2 rounded-full ${colors[key]}`} />
                  {label}
                </span>
                <span className="ml-auto text-muted-foreground">{pct.toFixed(1)}%</span>
                <span>{formatCurrency(value, currency)}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {volatilityPct === null
              ? "Classify all priced holdings with a positive total to estimate volatility."
              : `Illustrative annual volatility of ${volatilityPct.toFixed(1)}% uses a weighted average of the assumptions below and assumes no diversification benefit.`}{" "}
            Check fund exposures before using this estimate.
          </p>
          <details>
            <summary className="cursor-pointer font-medium">
              Review classifications ({holdings.length})
            </summary>
            <p className="my-3 text-xs leading-relaxed text-muted-foreground">
              Automatic labels use ticker, instrument type and name. Set one asset class per holding
              for this planner. Volatility assumptions are illustrative, independent of past
              performance.
            </p>
            <div className="divide-y">
              {holdings.map((holding) => (
                <ClassificationRow
                  key={holding.symbol}
                  holding={holding}
                  currency={currency}
                  value={overrides[holding.symbol] ?? ""}
                  onChange={(value) => setExposure(holding.symbol, value)}
                />
              ))}
            </div>
          </details>
        </>
      )}
    </section>
  )
}

function ClassificationRow({
  holding,
  currency,
  value,
  onChange,
}: {
  holding: FireHolding
  currency: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label
      className="grid gap-2 py-2 sm:grid-cols-2 sm:items-center"
    >
      <span className="min-w-0 break-all">
        {holding.symbol}
        <span className="block text-xs text-muted-foreground">
          {formatCurrency(holding.value, currency)}
        </span>
      </span>
      <select
        className="w-full min-w-0 rounded-md border bg-background p-2 text-sm"
        aria-label={`Exposure for ${holding.symbol}`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Auto · {exposures[classifyExposure(holding)].label}</option>
        {Object.entries(exposures).map(([key, { label, volatility }]) => (
          <option key={key} value={key}>
            {label}
            {volatility === null ? "" : ` · ${volatility}%`}
          </option>
        ))}
      </select>
    </label>
  )
}
