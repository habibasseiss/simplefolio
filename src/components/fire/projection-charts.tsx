"use client"

import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts"

import {
  currencyFormatter,
  sanitizeMoney,
  yearLabelFormatter,
} from "@/components/fire/chart-format"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart"
import type {
  FireProjectionPoint,
  WithdrawalProjectionPoint,
} from "@/domain/fire/fire.types"

const scenarioChartConfig = {
  bull: {
    label: "Bull",
    color: "var(--chart-2)",
  },
  base: {
    label: "Base",
    color: "var(--chart-1)",
  },
  bear: {
    label: "Bear",
    color: "var(--chart-3)",
  },
  fireTarget: {
    label: "FIRE target",
    color: "var(--chart-5)",
  },
} satisfies ChartConfig

interface FireProjectionChartProps {
  data: FireProjectionPoint[]
  currency: string
}

export function FireProjectionChart({
  data,
  currency,
}: FireProjectionChartProps) {
  const fmt = currencyFormatter(currency)
  const formatted = data.map((point) => ({
    ...point,
    bear: sanitizeMoney(point.bear),
    base: sanitizeMoney(point.base),
    bull: sanitizeMoney(point.bull),
    fireTarget: sanitizeMoney(point.fireTarget),
  }))

  return (
    <ChartContainer
      config={scenarioChartConfig}
      className="aspect-auto h-72 w-full"
    >
      <LineChart data={formatted} margin={{ left: 8, right: 8 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="year"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          width={72}
          tickFormatter={(value: number) => fmt.format(value)}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              labelFormatter={yearLabelFormatter}
              formatter={(value) => fmt.format(Number(value))}
              indicator="line"
            />
          }
        />
        <Line
          dataKey="bear"
          type="monotone"
          stroke="var(--color-bear)"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          dot={false}
        />
        <Line
          dataKey="base"
          type="monotone"
          stroke="var(--color-base)"
          strokeWidth={2}
          dot={false}
        />
        <Line
          dataKey="bull"
          type="monotone"
          stroke="var(--color-bull)"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          dot={false}
        />
        <Line
          dataKey="fireTarget"
          type="monotone"
          stroke="var(--color-fireTarget)"
          strokeWidth={1.5}
          strokeDasharray="6 4"
          dot={false}
        />
      </LineChart>
    </ChartContainer>
  )
}

interface WithdrawalProjectionChartProps {
  data: WithdrawalProjectionPoint[]
  currency: string
}

export function WithdrawalProjectionChart({
  data,
  currency,
}: WithdrawalProjectionChartProps) {
  const fmt = currencyFormatter(currency)
  const formatted = data.map((point) => ({
    ...point,
    bear: sanitizeMoney(point.bear),
    base: sanitizeMoney(point.base),
    bull: sanitizeMoney(point.bull),
  }))

  return (
    <ChartContainer
      config={scenarioChartConfig}
      className="aspect-auto h-72 w-full"
    >
      <AreaChart data={formatted} margin={{ left: 8, right: 8 }}>
        <defs>
          <linearGradient id="fire-withdrawal-base" x1="0" y1="0" x2="0" y2="1">
            <stop
              offset="5%"
              stopColor="var(--color-base)"
              stopOpacity={0.28}
            />
            <stop
              offset="95%"
              stopColor="var(--color-base)"
              stopOpacity={0}
            />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="year"
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          minTickGap={24}
        />
        <YAxis
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          width={72}
          tickFormatter={(value: number) => fmt.format(value)}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              labelFormatter={yearLabelFormatter}
              formatter={(value) => fmt.format(Number(value))}
              indicator="line"
            />
          }
        />
        <Area
          dataKey="base"
          type="monotone"
          fill="url(#fire-withdrawal-base)"
          stroke="var(--color-base)"
          strokeWidth={2}
          dot={false}
        />
        <Line
          dataKey="bear"
          type="monotone"
          stroke="var(--color-bear)"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          dot={false}
        />
        <Line
          dataKey="bull"
          type="monotone"
          stroke="var(--color-bull)"
          strokeWidth={1.5}
          strokeDasharray="4 4"
          dot={false}
        />
      </AreaChart>
    </ChartContainer>
  )
}
