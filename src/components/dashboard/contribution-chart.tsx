"use client"

import Link from "next/link"
import { Area, AreaChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts"

import { TimeRangeToggle, useTimeRange } from "@/components/chart-time-range"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip } from "@/components/ui/chart"
import { formatCurrency, getCurrencyLocale } from "@/lib/format"

const config = {
  value: { label: "Market value", color: "var(--chart-1)" },
  contributions: { label: "Net contributions", color: "var(--chart-2)" },
}

const dates = new Intl.DateTimeFormat("en-US", {
  month: "short", year: "2-digit", timeZone: "UTC",
})

export function ContributionChart({
  data,
  currency,
}: {
  data: { date: string; value: number; contributions: number }[]
  currency: string
}) {
  const { timeRange, setTimeRange, filteredData } = useTimeRange(data)
  const axis = new Intl.NumberFormat(getCurrencyLocale(currency), {
    notation: "compact", style: "currency", currency, maximumFractionDigits: 1,
  })

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Portfolio Value</CardTitle>
        <TimeRangeToggle value={timeRange} onChange={setTimeRange} />
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3">
        {filteredData.length ? (
          <>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {Object.entries(config).map(([key, { label, color }]) => (
                <span className="flex items-center gap-2" key={key}>
                  <span className="size-2.5 rounded-full" style={{ backgroundColor: color }} />
                  {label}
                </span>
              ))}
            </div>
            <ChartContainer config={config} className="aspect-auto min-h-56 w-full flex-1">
              <AreaChart data={filteredData}>
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="date"
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  minTickGap={32}
                  tickFormatter={(date: string) => dates.format(new Date(date))}
                />
                <YAxis tickLine={false} axisLine={false} tickFormatter={axis.format} width={68} />
                <ChartTooltip
                  formatter={(value, name) => [
                    typeof value === "number" ? formatCurrency(value, currency) : "—",
                    name === "value" ? config.value.label : config.contributions.label,
                  ]}
                  contentStyle={{ backgroundColor: "var(--popover)", borderColor: "var(--border)" }}
                />
                <ReferenceLine y={0} stroke="var(--border)" />
                <Area
                  dataKey="value"
                  stroke="var(--color-value)"
                  strokeWidth={2}
                  fill="var(--color-value)"
                  fillOpacity={0.1}
                  dot={filteredData.length === 1}
                />
                <Area
                  dataKey="contributions"
                  stroke="var(--color-contributions)"
                  strokeWidth={2}
                  strokeDasharray="4 4"
                  fill="none"
                  dot={filteredData.length === 1}
                />
              </AreaChart>
            </ChartContainer>
            <CardDescription className="text-xs">
              Net contributions equal purchases less sales, excluding reinvested dividends.
            </CardDescription>
          </>
        ) : (
          <CardDescription>Sync price history to see portfolio value over time.</CardDescription>
        )}
        <Link className="text-sm text-primary hover:underline" href={`/performance?currency=${currency}`}>
          View performance →
        </Link>
      </CardContent>
    </Card>
  )
}
