"use client"

import { useMemo, useState } from "react"

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const TIME_RANGES = ["YTD", "1Y", "3Y", "5Y", "Total"] as const
export type TimeRange = (typeof TIME_RANGES)[number]

const YEARS_BACK = { "1Y": 1, "3Y": 3, "5Y": 5 } as const

/** Looks back from the last data point rather than from today. */
function filterByTimeRange<T extends { date: string }>(
  data: T[],
  range: TimeRange,
): T[] {
  const latest = data.at(-1)
  if (range === "Total" || !latest) return data

  const cutoff = new Date(`${latest.date}T00:00:00Z`)
  if (range === "YTD") cutoff.setUTCMonth(0, 1)
  else cutoff.setUTCFullYear(cutoff.getUTCFullYear() - YEARS_BACK[range])

  return data.filter(({ date }) => new Date(`${date}T00:00:00Z`) >= cutoff)
}

export function useTimeRange<T extends { date: string }>(data: T[]) {
  const [timeRange, setTimeRange] = useState<TimeRange>("Total")
  const filteredData = useMemo(
    () => filterByTimeRange(data, timeRange),
    [data, timeRange],
  )
  return { timeRange, setTimeRange, filteredData }
}

export function TimeRangeToggle({
  value,
  onChange,
}: {
  value: TimeRange
  onChange: (value: TimeRange) => void
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        // An empty value means the active item was clicked again.
        if (next) onChange(next as TimeRange)
      }}
      variant="outline"
      size="sm"
      className="hidden sm:flex"
    >
      {TIME_RANGES.map((range) => (
        <ToggleGroupItem key={range} value={range} className="px-2 sm:px-3 text-xs">
          {range}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
