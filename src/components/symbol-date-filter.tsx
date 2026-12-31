"use client"

import { FilterPopover } from "@/components/filter-popover"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useUrlFilters } from "@/hooks/use-url-filters"
import { CalendarIcon, XIcon } from "lucide-react"
import { type Ref, useCallback, useRef } from "react"

export function SymbolDateFilter({
  from,
  to,
}: {
  from?: string
  to?: string
}) {
  const setFilters = useUrlFilters()
  const fromRef = useRef<HTMLInputElement>(null)
  const toRef = useRef<HTMLInputElement>(null)

  const applyRange = useCallback(
    (newFrom: string, newTo: string) =>
      setFilters({ from: newFrom || null, to: newTo || null }),
    [setFilters],
  )

  /** Unlike the inputs' own changes, also writes the new dates into them. */
  function setRange(newFrom: string, newTo: string) {
    if (fromRef.current) fromRef.current.value = newFrom
    if (toRef.current) toRef.current.value = newTo
    applyRange(newFrom, newTo)
  }

  function setYear(yearsAgo: number) {
    const year = new Date().getFullYear() - yearsAgo
    setRange(`${year}-01-01`, `${year}-12-31`)
  }

  const hasFilters = !!from || !!to

  return (
    <FilterPopover
      active={hasFilters}
      label="Filter by date"
      icon={<CalendarIcon />}
      contentClassName="w-72"
    >
      <div className="flex gap-2">
        <YearButton onClick={() => setYear(0)}>This year</YearButton>
        <YearButton onClick={() => setYear(1)}>Last year</YearButton>
      </div>
      <div className="flex flex-col gap-2">
        <DateInput
          ref={fromRef}
          id="filter-from"
          label="From"
          defaultValue={from}
          onChange={(value) => applyRange(value, toRef.current?.value ?? to ?? "")}
        />
        <DateInput
          ref={toRef}
          id="filter-to"
          label="To"
          defaultValue={to}
          onChange={(value) => applyRange(fromRef.current?.value ?? from ?? "", value)}
        />
      </div>
      {hasFilters && (
        <Button
          variant="ghost"
          size="sm"
          className="w-full text-muted-foreground"
          onClick={() => setRange("", "")}
        >
          <XIcon className="size-3.5" />
          Clear filter
        </Button>
      )}
    </FilterPopover>
  )
}

function YearButton({
  onClick,
  children,
}: {
  onClick: () => void
  children: string
}) {
  return (
    <Button variant="outline" size="sm" className="flex-1 text-xs" onClick={onClick}>
      {children}
    </Button>
  )
}

function DateInput({
  ref,
  id,
  label,
  defaultValue,
  onChange,
}: {
  ref: Ref<HTMLInputElement>
  id: string
  label: string
  defaultValue?: string
  onChange: (value: string) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Input
        ref={ref}
        id={id}
        type="date"
        className="h-8 text-sm"
        defaultValue={defaultValue ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}
