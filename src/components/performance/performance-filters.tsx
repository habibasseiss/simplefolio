"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"

import { periods, tabs, type AccountOption, type performanceFilters } from "@/lib/performance-filters"
import { cn } from "@/lib/utils"

export function PerformanceFilters({
  accounts, tab, period, filter,
}: ReturnType<typeof performanceFilters> & { accounts: AccountOption[] }) {
  const params = useSearchParams()
  const router = useRouter()
  const currencies = [...new Set(accounts.map(account => account.currency))].sort()

  function href(changes: Record<string, string | undefined>) {
    const next = new URLSearchParams(params.toString())
    for (const [name, value] of Object.entries(changes)) {
      if (value) next.set(name, value)
      else next.delete(name)
    }
    return `/performance?${next}`
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <nav aria-label="Performance views" className="flex rounded-lg bg-muted p-1">
        {tabs.map(value => (
          <Link key={value} href={href({ tab: value })} scroll={false}
            aria-current={tab === value ? "page" : undefined}
            className={cn("rounded-md px-3 py-1 text-sm font-medium capitalize text-muted-foreground hover:text-foreground",
              tab === value && "bg-background text-foreground shadow-sm")}>
            {value}
          </Link>
        ))}
      </nav>
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Account or account currency"
          className="h-9 max-w-60 rounded-md border bg-background px-2 text-sm"
          value={filter.accountId ?? (filter.accountCurrency ? "currency:" + filter.accountCurrency : "")}
          onChange={event => {
            const value = event.target.value
            const group = value.startsWith("currency:")
            router.push(href({
              account: group ? undefined : value,
              accountCurrency: group ? value.slice(9) : undefined,
            }), { scroll: false })
          }}>
          <option value="">All accounts</option>
          <optgroup label="Account currency">
            {currencies.map(code => <option key={code} value={"currency:" + code}>{code} accounts</option>)}
          </optgroup>
          <optgroup label="Individual accounts">
            {accounts.map(({ id, name, currency }) => <option key={id} value={id}>{name} ({currency})</option>)}
          </optgroup>
        </select>
        <nav aria-label="Time period" className="flex gap-0.5">
          {periods.map(value => (
            <Link key={value} href={href({ period: value })} scroll={false}
              aria-current={period === value ? "true" : undefined}
              className={cn("rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted",
                period === value && "bg-secondary text-secondary-foreground")}>
              {value}
            </Link>
          ))}
        </nav>
      </div>
    </div>
  )
}
