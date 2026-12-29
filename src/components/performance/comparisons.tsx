"use client"

import { useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { compareReturns, sharpeRatio } from "@/domain/performance/comparisons"
import { formatDate } from "@/lib/format"

function percent(text: string) {
  return text.trim() && Number.isFinite(Number(text)) ? Number(text) / 100 : null
}

function Comparison({
  label, result, unit, calculate,
}: {
  label: string
  result: string
  unit: string
  calculate: (rate: number | null) => number | null
}) {
  const [input, setInput] = useState("")
  const value = calculate(percent(input))
  return (
    <div className="flex flex-wrap items-end gap-4">
      <label className="grid gap-2 text-sm">
        {label} (%)
        <Input type="number" step="any" value={input} onChange={event => setInput(event.target.value)}
          className="w-36" placeholder="Enter rate" />
      </label>
      <div className="grid gap-2 text-sm">
        {result}
        <output className="flex h-9 items-center text-lg font-semibold tabular-nums">
          {value === null ? "—" : (value * (unit ? 100 : 1)).toFixed(2) + unit}
        </output>
      </div>
    </div>
  )
}

export function Comparisons({
  tab, currency, from, to, twr, weeklyMean, volatility,
}: {
  tab: "returns" | "risk"
  currency: string
  from: string
  to: string
  twr: number
  weeklyMean: number | null
  volatility: number | null
}) {
  const risk = tab === "risk"
  if (risk && !volatility) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>{risk ? "Sharpe ratio" : "Compare returns"}</CardTitle>
        <CardDescription>
          {formatDate(new Date(from))} – {formatDate(new Date(to))} · {currency}.{" "}
          {risk
            ? "Enter an effective annual risk-free rate for this currency. The ratio uses weekly returns."
            : "Enter cumulative rates for these dates. The difference is measured in percentage points."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5 lg:grid-cols-2">
        {risk ? (
          <Comparison label="Annual risk-free rate" result="Annualized Sharpe" unit=""
            calculate={rate => sharpeRatio(weeklyMean, volatility, rate)} />
        ) : (
          <>
            <Comparison label="Benchmark return" result="TWR difference" unit=" pp"
              calculate={rate => compareReturns(twr, rate, null).difference} />
            <Comparison label="Inflation" result="Real return" unit="%"
              calculate={rate => compareReturns(twr, null, rate).real} />
          </>
        )}
      </CardContent>
    </Card>
  )
}
