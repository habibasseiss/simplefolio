"use client"

import { FilterPopover } from "@/components/filter-popover"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import {
  TRANSACTION_TYPES,
  type TransactionType,
} from "@/domain/transaction/transaction.types"
import { useUrlFilters } from "@/hooks/use-url-filters"
import { ASSET_CATEGORIES, type AssetCategory } from "@/lib/search-params"
import { ListFilterIcon, XIcon } from "lucide-react"
import { useCallback } from "react"

const ALL_TYPES: TransactionType[] = [...TRANSACTION_TYPES]
const ALL_CATEGORIES: AssetCategory[] = [...ASSET_CATEGORIES]

const TYPE_LABELS: Record<TransactionType, string> = {
  BUY: "Buy",
  SELL: "Sell",
  DIVIDEND: "Dividend",
}

const CATEGORY_LABELS: Record<AssetCategory, string> = {
  stocks: "Stocks & ETFs",
  bonds: "Tesouro Direto",
}

/** All or none selected is the same as no filter. */
function toParam(selected: readonly string[], all: readonly string[]) {
  return selected.length === 0 || selected.length === all.length
    ? null
    : selected.join(",")
}

export function AccountTypeFilter({
  activeTypes,
  activeCategory,
}: {
  activeTypes: TransactionType[] | null
  activeCategory: AssetCategory[] | null
}) {
  const setFilters = useUrlFilters()

  const currentTypes = activeTypes ?? ALL_TYPES
  const currentCategory = activeCategory ?? ALL_CATEGORIES

  const applyParams = useCallback(
    (types: TransactionType[], categories: AssetCategory[]) =>
      setFilters({
        types: toParam(types, ALL_TYPES),
        category: toParam(categories, ALL_CATEGORIES),
      }),
    [setFilters],
  )

  const isFiltered = activeTypes !== null || activeCategory !== null

  return (
    <FilterPopover
      active={isFiltered}
      label="Filter transactions"
      icon={<ListFilterIcon />}
      contentClassName="w-48"
    >
      <CheckboxGroup
        title="Transaction Type"
        idPrefix="type"
        options={ALL_TYPES}
        labels={TYPE_LABELS}
        selected={currentTypes}
        onChange={(types) => applyParams(types, currentCategory)}
      />
      <Separator className="my-3" />
      <CheckboxGroup
        title="Asset Type"
        idPrefix="cat"
        options={ALL_CATEGORIES}
        labels={CATEGORY_LABELS}
        selected={currentCategory}
        onChange={(categories) => applyParams(currentTypes, categories)}
      />
      {isFiltered && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-3 w-full text-muted-foreground"
          onClick={() => applyParams(ALL_TYPES, ALL_CATEGORIES)}
        >
          <XIcon className="size-3.5" />
          Clear filters
        </Button>
      )}
    </FilterPopover>
  )
}

function CheckboxGroup<T extends string>({
  title,
  idPrefix,
  options,
  labels,
  selected,
  onChange,
}: {
  title: string
  idPrefix: string
  options: readonly T[]
  labels: Record<T, string>
  selected: T[]
  onChange: (selected: T[]) => void
}) {
  return (
    <>
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <div className="flex flex-col gap-2">
        {options.map((option) => (
          <div key={option} className="flex items-center gap-2">
            <Checkbox
              id={`${idPrefix}-${option}`}
              checked={selected.includes(option)}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [...selected, option]
                    : selected.filter((other) => other !== option),
                )
              }
            />
            <Label
              htmlFor={`${idPrefix}-${option}`}
              className="cursor-pointer font-normal"
            >
              {labels[option]}
            </Label>
          </div>
        ))}
      </div>
    </>
  )
}
