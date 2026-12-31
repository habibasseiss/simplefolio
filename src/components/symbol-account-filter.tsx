"use client"

import { FilterPopover } from "@/components/filter-popover"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { useUrlFilters } from "@/hooks/use-url-filters"
import { ListFilterIcon } from "lucide-react"
import { useCallback, useMemo } from "react"

export function SymbolAccountFilter({
  accounts,
  selectedAccountIds,
}: {
  accounts: { id: string; name: string }[]
  selectedAccountIds?: string[]
}) {
  const setFilters = useUrlFilters()

  const selectedSet = useMemo(
    () => new Set(selectedAccountIds ?? accounts.map((a) => a.id)),
    [selectedAccountIds, accounts],
  )

  const applyAccounts = useCallback(
    (ids: string[]) =>
      setFilters(
        { accounts: ids.length === accounts.length ? null : ids.join(",") },
        { scroll: false },
      ),
    [setFilters, accounts.length],
  )

  const toggleAccount = useCallback(
    (accountId: string) => {
      const newSelection = new Set(selectedSet)
      if (newSelection.has(accountId)) {
        newSelection.delete(accountId)
      } else {
        newSelection.add(accountId)
      }
      applyAccounts(Array.from(newSelection))
    },
    [selectedSet, applyAccounts],
  )

  const hasFilters = !!selectedAccountIds && selectedAccountIds.length < accounts.length

  return (
    <FilterPopover
      active={hasFilters}
      label="Filter by account"
      icon={<ListFilterIcon className="size-4" />}
      contentClassName="w-64 p-3"
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium leading-none">Accounts</h4>
          {hasFilters && (
            <Button
              variant="ghost"
              size="sm"
              className="h-auto p-0 text-xs text-muted-foreground hover:bg-transparent hover:text-primary"
              onClick={() => applyAccounts(accounts.map((a) => a.id))}
            >
              Reset
            </Button>
          )}
        </div>
        <div className="grid gap-2">
          {accounts.map((account) => (
            <div key={account.id} className="flex items-center space-x-2">
              <Checkbox
                id={`account-${account.id}`}
                checked={selectedSet.has(account.id)}
                onCheckedChange={() => toggleAccount(account.id)}
              />
              <Label
                htmlFor={`account-${account.id}`}
                className="text-sm font-normal leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
              >
                {account.name}
              </Label>
            </div>
          ))}
        </div>
      </div>
    </FilterPopover>
  )
}
