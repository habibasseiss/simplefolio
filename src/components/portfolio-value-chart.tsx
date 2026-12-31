"use client"

import {
  TimeRangeToggle,
  useTimeRange,
} from "@/components/chart-time-range"
import { gainLossClass } from "@/components/gain-loss"
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart"
import { getCurrencyLocale } from "@/lib/format"
import type { ChartPoint } from "@/domain/portfolio/chart"

const chartConfig = {
  value: {
    label: "Market Value",
    color: "var(--chart-1)",
  },
  cost: {
    label: "Cost Basis",
    color: "var(--chart-2)",
  },
} satisfies ChartConfig

interface PortfolioValueChartProps {
  data: ChartPoint[]
  title?: string
  description?: string
  currency?: string
}

/** `day` is an ISO date. */
function formatUtcDay(day: string, options: Intl.DateTimeFormatOptions) {
  return new Date(day + "T00:00:00Z").toLocaleDateString("en-US", {
    ...options,
    timeZone: "UTC",
  })
}

export function PortfolioValueChart({
  data,
  title,
  description = "Weekly market value vs cost basis",
  currency = "USD",
}: PortfolioValueChartProps) {
  const { timeRange, setTimeRange, filteredData } = useTimeRange(data)

  if (filteredData.length === 0) {
    return null
  }

  const fmt = new Intl.NumberFormat(getCurrencyLocale(currency), { style: "currency", currency, maximumFractionDigits: 0 })

  const formatted = filteredData.map((d) => ({
    ...d,
    value: Math.max(0, d.value),
    cost: Math.max(0, d.cost),
  }))

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between pb-2">
        <ValueSummary
          latest={data[data.length - 1]}
          title={title}
          description={description}
          format={fmt.format}
        />
        <TimeRangeToggle value={timeRange} onChange={setTimeRange} />
      </CardHeader>
      <CardContent className="px-2 pt-4 sm:px-6 sm:pt-6">
        <ValueAreas data={formatted} format={fmt.format} />
      </CardContent>
    </Card>
  )
}

/** The latest value and its gain over cost. */
function ValueSummary({
  latest,
  title,
  description,
  format,
}: {
  latest: ChartPoint | undefined
  title?: string
  description: string
  format: (value: number) => string
}) {
  // PnL based on the original data so it doesn't artificially drop when zooming in
  const pnl = latest ? latest.value - latest.cost : 0
  const pnlPct = latest && latest.cost > 0 ? (pnl / latest.cost) * 100 : 0

  return (
    <div className="flex flex-col gap-1">
      <CardDescription>{description}</CardDescription>
      <CardTitle className="flex items-baseline gap-2 text-2xl tabular-nums">
        {title && <span className="text-lg font-semibold">{title}</span>}
        {format(latest?.value ?? 0)}
        {latest && (
          <span className={`text-sm font-normal ${gainLossClass(pnl)}`}>
            {pnl >= 0 ? "+" : ""}
            {format(pnl)} ({pnlPct >= 0 ? "+" : ""}
            {pnlPct.toFixed(2)}%)
          </span>
        )}
      </CardTitle>
    </div>
  )
}

function FadeGradient({
  id,
  color,
  opacity,
}: {
  id: string
  color: string
  opacity: number
}) {
  return (
    <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
      <stop offset="5%" stopColor={color} stopOpacity={opacity} />
      <stop offset="95%" stopColor={color} stopOpacity={0.0} />
    </linearGradient>
  )
}

function ValueAreas({
  data,
  format,
}: {
  data: ChartPoint[]
  format: (value: number) => string
}) {
  return (
    <ChartContainer
      config={chartConfig}
      className="aspect-auto h-62.5 w-full"
    >
      <AreaChart data={data}>
        <defs>
          <FadeGradient id="fillValue" color="var(--chart-1)" opacity={0.3} />
          <FadeGradient id="fillCost" color="var(--chart-2)" opacity={0.2} />
        </defs>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="date"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={32}
          tickFormatter={(v: string) =>
            formatUtcDay(v, { month: "short", year: "2-digit" })
          }
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          width={70}
          tickFormatter={(v: number) => format(v)}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              labelFormatter={(label) =>
                formatUtcDay(String(label), {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })
              }
              formatter={(value: unknown) =>
                format(typeof value === "number" ? value : 0)
              }
              indicator="dot"
            />
          }
        />
        <ReferenceLine y={0} stroke="var(--border)" />
        <Area
          dataKey="cost"
          type="monotone"
          fill="url(#fillCost)"
          stroke="var(--chart-2)"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          dot={false}
        />
        <Area
          dataKey="value"
          type="monotone"
          fill="url(#fillValue)"
          stroke="var(--chart-1)"
          strokeWidth={2}
          dot={false}
        />
      </AreaChart>
    </ChartContainer>
  )
}
