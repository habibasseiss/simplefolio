"use client"

import { Cell, Pie, PieChart } from "recharts"

import {
  currencyFormatter,
  sanitizeMoney,
} from "@/components/fire/chart-format"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart"
import type { AllocationBucket } from "@/domain/fire/fire.types"

const allocationColors = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
]

interface FireAllocationDonutProps {
  data: AllocationBucket[]
  currency: string
}

export function FireAllocationDonut({
  data,
  currency,
}: FireAllocationDonutProps) {
  const fmt = currencyFormatter(currency)
  const total = data.reduce((sum, bucket) => sum + sanitizeMoney(bucket.value), 0)
  const chartData = data.map((bucket, index) => ({
    ...bucket,
    value: sanitizeMoney(bucket.value),
    pct: Number.isFinite(bucket.pct) ? Math.max(0, bucket.pct) : 0,
    fill: allocationColors[index % allocationColors.length],
  }))
  const chartConfig: ChartConfig = Object.fromEntries(
    chartData.map((bucket, index) => [
      bucket.key,
      {
        label: bucket.label,
        color: allocationColors[index % allocationColors.length],
      },
    ])
  )

  if (total === 0) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
        No allocation data yet.
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <ChartContainer
        config={chartConfig}
        className="mx-auto aspect-square h-56 max-h-56"
      >
        <PieChart>
          <ChartTooltip
            content={
              <ChartTooltipContent
                hideLabel
                nameKey="key"
                formatter={(value, name, item) => {
                  const payload = item.payload as AllocationBucket | undefined

                  return (
                    <span className="flex items-center gap-2">
                      <span className="font-medium">
                        {payload?.label ?? String(name)}
                      </span>
                      <span className="font-mono tabular-nums">
                        {fmt.format(Number(value))}
                      </span>
                    </span>
                  )
                }}
              />
            }
          />
          <Pie
            data={chartData}
            dataKey="value"
            nameKey="key"
            innerRadius="58%"
            outerRadius="82%"
            strokeWidth={2}
          >
            {chartData.map((bucket) => (
              <Cell key={bucket.key} fill={bucket.fill} />
            ))}
          </Pie>
        </PieChart>
      </ChartContainer>

      <div className="space-y-3">
        {chartData.map((bucket) => {
          const pct = total > 0 ? (bucket.value / total) * 100 : bucket.pct

          return (
            <div key={bucket.key} className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-sm">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: bucket.fill }}
                  />
                  <span className="truncate font-medium">{bucket.label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-3 tabular-nums">
                  <span className="text-muted-foreground">
                    {pct.toFixed(1)}%
                  </span>
                  <span className="w-24 text-right font-medium">
                    {fmt.format(bucket.value)}
                  </span>
                </div>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.min(100, pct)}%`,
                    backgroundColor: bucket.fill,
                  }}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
