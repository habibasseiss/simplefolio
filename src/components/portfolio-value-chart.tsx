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

  // PnL based on the original data so it doesn't artificially drop when zooming in
  const latestOriginal = data[data.length - 1]
  const pnl = latestOriginal ? latestOriginal.value - latestOriginal.cost : 0
  const pnlPct = latestOriginal && latestOriginal.cost > 0 ? (pnl / latestOriginal.cost) * 100 : 0

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between pb-2">
        <div className="flex flex-col gap-1">
          <CardDescription>{description}</CardDescription>
          <CardTitle className="flex items-baseline gap-2 text-2xl tabular-nums">
            {title && <span className="text-lg font-semibold">{title}</span>}
            {fmt.format(latestOriginal?.value ?? 0)}
            {latestOriginal && (
              <span
                className={`text-sm font-normal ${gainLossClass(pnl)}`}
              >
                {pnl >= 0 ? "+" : ""}
                {fmt.format(pnl)} ({pnlPct >= 0 ? "+" : ""}
                {pnlPct.toFixed(2)}%)
              </span>
            )}
          </CardTitle>
        </div>
        <TimeRangeToggle value={timeRange} onChange={setTimeRange} />
      </CardHeader>
      <CardContent className="px-2 pt-4 sm:px-6 sm:pt-6">
        <ChartContainer
          config={chartConfig}
          className="aspect-auto h-62.5 w-full"
        >
          <AreaChart data={formatted}>
            <defs>
              <linearGradient id="fillValue" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.3} />
                <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0.0} />
              </linearGradient>
              <linearGradient id="fillCost" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--chart-2)" stopOpacity={0.2} />
                <stop offset="95%" stopColor="var(--chart-2)" stopOpacity={0.0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="date"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={32}
              tickFormatter={(v: string) => {
                const d = new Date(v + "T00:00:00Z")
                return d.toLocaleDateString("en-US", {
                  month: "short",
                  year: "2-digit",
                  timeZone: "UTC",
                })
              }}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              width={70}
              tickFormatter={(v: number) => fmt.format(v)}
            />
            <ChartTooltip
              cursor={false}
              content={
                <ChartTooltipContent
                  labelFormatter={(label) => {
                    const d = new Date(String(label) + "T00:00:00Z")
                    return d.toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                      timeZone: "UTC",
                    })
                  }}
                  formatter={(value: unknown) =>
                    fmt.format(typeof value === "number" ? value : 0)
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
      </CardContent>
    </Card>
  )
}
