"use client"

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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  filterAllocationByAssetTypes,
  groupBondsByType,
  type AllocationAssetType,
  type AllocationItem,
} from "@/domain/portfolio/allocation"
import { getCurrencyLocale } from "@/lib/format"
import Link from "next/link"
import { useState } from "react"
import { Cell, Pie, PieChart } from "recharts"

interface AllocationChartProps {
  data: AllocationItem[]
  currency?: string
}

// 10-slot color palette cycling through chart CSS variables
const COLORS = [1, 2, 3, 4, 5, 1, 2, 3, 4, 5].map((n) => `var(--chart-${n})`)

export function AllocationChart({
  data,
  currency = "USD",
}: AllocationChartProps) {
  const [enabledTypes, setEnabledTypes] = useState<AllocationAssetType[]>([
    "EQUITY",
    "BOND",
  ])
  const filtered = filterAllocationByAssetTypes(data, enabledTypes)
  const grouped = groupBondsByType(filtered)
  const fmt = new Intl.NumberFormat(getCurrencyLocale(currency), {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  })

  if (grouped.length === 0) {
    return (
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle>Allocation</CardTitle>
            <CardDescription>
              {data.length === 0
                ? "Sync price history to see portfolio allocation."
                : "Select at least one asset class to see allocation."}
            </CardDescription>
          </div>
          <AssetTypeToggle
            value={enabledTypes}
            onChange={setEnabledTypes}
          />
        </CardHeader>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 pb-2">
        <div>
          <CardTitle>Allocation</CardTitle>
          <CardDescription>Portfolio breakdown by position value</CardDescription>
        </div>
        <AssetTypeToggle
          value={enabledTypes}
          onChange={setEnabledTypes}
        />
      </CardHeader>
      <CardContent>
        <AllocationPie items={grouped} format={fmt.format} />

        <AllocationLegend items={grouped} format={fmt.format} />
      </CardContent>
    </Card>
  )
}

function AllocationPie({
  items,
  format,
}: {
  items: AllocationItem[]
  format: (value: number) => string
}) {
  const chartConfig: ChartConfig = Object.fromEntries(
    items.map((item, i) => [
      item.symbol,
      { label: item.symbol, color: COLORS[i % COLORS.length] },
    ]),
  )

  return (
    <ChartContainer
      config={chartConfig}
      className="mx-auto aspect-square max-h-44"
    >
      <PieChart>
        <ChartTooltip
          content={
            <ChartTooltipContent
              hideLabel
              formatter={(value, name) => (
                <span className="flex items-center gap-2">
                  <span className="font-mono font-semibold">{name}</span>
                  <span>{format(value as number)}</span>
                </span>
              )}
            />
          }
        />
        <Pie
          data={items}
          dataKey="value"
          nameKey="symbol"
          innerRadius="56%"
          strokeWidth={2}
        >
          {items.map((_, i) => (
            <Cell key={i} fill={COLORS[i % COLORS.length]} />
          ))}
        </Pie>
      </PieChart>
    </ChartContainer>
  )
}

function AllocationLegend({
  items,
  format,
}: {
  items: AllocationItem[]
  format: (value: number) => string
}) {
  return (
    <div className="mt-4 max-h-34 space-y-2 overflow-y-auto">
      {items.map((item, i) => (
        <div
          key={item.symbol}
          className="flex items-center justify-between gap-2 text-sm"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: COLORS[i % COLORS.length] }}
            />
            <Link
              href={
                item.instrumentType === "BOND"
                  ? "/holdings"
                  : `/symbol/${item.symbol}`
              }
              className="font-semibold hover:underline"
            >
              {item.instrumentType === "BOND" ? item.name : item.symbol}
            </Link>
            {item.instrumentType === "EQUITY" && item.name && (
              <span className="truncate text-muted-foreground">
                {item.name}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-3 text-right">
            <span className="text-muted-foreground">
              {item.pct.toFixed(1)}%
            </span>
            <span className="w-20 font-medium tabular-nums">
              {format(item.value)}
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

function AssetTypeToggle({
  value,
  onChange,
}: {
  value: AllocationAssetType[]
  onChange: (value: AllocationAssetType[]) => void
}) {
  return (
    <ToggleGroup
      type="multiple"
      value={value}
      onValueChange={(next) => onChange(next as AllocationAssetType[])}
      variant="outline"
      size="sm"
      aria-label="Allocation asset classes"
    >
      <ToggleGroupItem value="EQUITY" className="text-xs font-medium">
        Equities
      </ToggleGroupItem>
      <ToggleGroupItem value="BOND" className="text-xs font-medium">
        Bonds
      </ToggleGroupItem>
    </ToggleGroup>
  )
}
