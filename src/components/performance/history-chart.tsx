"use client"

import { Area, AreaChart, Bar, BarChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts"

import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart"
import { formatCurrency, formatDate, getCurrencyLocale } from "@/lib/format"

type HistoryProps = {
  data: { date: string; value: number }[]
  label: string
} & (
  | { series: "return" | "drawdown" }
  | { series: "income" | "contributions"; currency: string }
)

const colors = {
  return: "var(--chart-1)",
  drawdown: "var(--destructive)",
  income: "var(--chart-3)",
  contributions: "var(--chart-2)",
}

export function HistoryChart(props: HistoryProps) {
  const { data, series, label } = props
  const currency = "currency" in props ? props.currency : undefined
  const color = colors[series]
  const tick = new Intl.NumberFormat(currency ? getCurrencyLocale(currency) : "en-US", {
    ...(currency ? { style: "currency", currency, notation: "compact" } : { style: "percent" }),
    maximumFractionDigits: 1,
  })
  const month = new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit", timeZone: "UTC" })
  const shortRange = !currency && data.length <= 13
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
  const formatTick = (date: string) => (shortRange ? day : month).format(new Date(date))

  const axes = (
    <>
      <CartesianGrid vertical={false} />
      <XAxis dataKey="date" tickFormatter={formatTick} axisLine={false} tickLine={false}
        tickMargin={10} minTickGap={24} />
      <YAxis tickFormatter={tick.format} axisLine={false} tickLine={false}
        tickMargin={6} width="auto" domain={series === "drawdown" ? ["auto", 0] : undefined} />
      <ReferenceLine y={0} stroke="var(--border)" />
      <ChartTooltip
        cursor={false}
        content={
          <ChartTooltipContent
            labelFormatter={(date) => currency ? formatTick(String(date)) : formatDate(new Date(String(date)))}
            formatter={(value) => typeof value !== "number" ? "—"
              : currency ? formatCurrency(value, currency) : `${(100 * value).toFixed(2)}%`}
          />
        }
      />
    </>
  )

  return (
    <ChartContainer config={{ value: { label, color } }} className="aspect-auto h-60 w-full">
      {currency ? (
        <BarChart data={data} aria-label={label}>
          {axes}
          <Bar dataKey="value" fill={color} maxBarSize={52} radius={3} />
        </BarChart>
      ) : (
        <AreaChart data={data} aria-label={label}>
          {axes}
          <Area dataKey="value" stroke={color} fill={color} strokeWidth={2}
            fillOpacity={0.12} dot={data.length === 1} />
        </AreaChart>
      )}
    </ChartContainer>
  )
}
