import type { PerformancePeriod } from "@/domain/performance"

export const periods = ["1M", "3M", "6M", "YTD", "1Y", "ALL"] as const satisfies readonly PerformancePeriod[]
export const tabs = ["returns", "risk", "income"] as const

export type AccountOption = { id: string; name: string; currency: string }
export type PerformanceQuery = Record<string, string | string[] | undefined>

export function performanceFilters(query: PerformanceQuery, accounts: AccountOption[]) {
  const tab = tabs.find(value => value === query.tab) ?? "returns"
  const period = periods.find(value => value === query.period) ?? "ALL"
  const account = accounts.find(({ id }) => id === query.account)
  const currency = accounts.find(({ currency }) => currency === query.accountCurrency)?.currency
  const filter = account ? { accountId: account.id } : currency ? { accountCurrency: currency } : {}
  return { tab, period, filter }
}
