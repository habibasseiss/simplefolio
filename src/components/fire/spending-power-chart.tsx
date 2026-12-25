"use client"

import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts"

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
import type { SpendingPowerPoint } from "@/domain/fire/fire.types"

const spendingPowerChartConfig = {
  nominal: {
    label: "Nominal",
    color: "var(--chart-1)",
  },
  real: {
    label: "Real",
    color: "var(--chart-4)",
  },
} satisfies ChartConfig

interface SpendingPowerChartProps {
  data: SpendingPowerPoint[]
  currency: string
}

export function SpendingPowerChart({
  data,
  currency,
}: SpendingPowerChartProps) {
  const fmt = currencyFormatter(currency)
  const formatted = data.map((point) => ({
    ...point,
    nominal: sanitizeMoney(point.nominal),
    real: sanitizeMoney(point.real),
  }))

  return (
    <ChartContainer
      config={spendingPowerChartConfig}
      className="aspect-auto h-64 w-full"
    >
      <BarChart data={formatted} margin={{ left: 8, right: 8 }}>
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
              indicator="dot"
            />
          }
        />
        <Bar
          dataKey="nominal"
          fill="var(--color-nominal)"
          radius={[4, 4, 0, 0]}
        />
        <Bar dataKey="real" fill="var(--color-real)" radius={[4, 4, 0, 0]} />
      </BarChart>
    </ChartContainer>
  )
}
