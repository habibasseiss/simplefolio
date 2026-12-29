import { ChartNoAxesCombinedIcon } from "lucide-react"

import { CurrencyActions } from "@/components/currency-actions"
import { EmptyState } from "@/components/empty-state"
import { SetActions, SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { Comparisons } from "@/components/performance/comparisons"
import { PerformanceContent } from "@/components/performance/performance-content"
import { PerformanceFilters } from "@/components/performance/performance-filters"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { findAccounts } from "@/data/accounts"
import { getCurrentUserId } from "@/data/user"
import { toUtcMidnight } from "@/domain/dates"
import { computePerformance } from "@/domain/performance"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import { performanceFilters, type PerformanceQuery } from "@/lib/performance-filters"
import { loadPortfolio, usesExchangeRates } from "@/services/portfolio"

export default async function PerformancePage({
  searchParams,
}: {
  searchParams: Promise<PerformanceQuery>
}) {
  const userId = getCurrentUserId()
  const [query, rows] = await Promise.all([searchParams, findAccounts(userId)])
  const accounts = rows.map(({ id, name, currency }) => ({ id, name, currency }))
  const filters = performanceFilters(query, accounts)
  const requested = resolveDisplayCurrency(typeof query.currency === "string" ? query.currency : undefined)
  const portfolio = await loadPortfolio(userId, requested, filters.filter)
  const { currency, transactions } = portfolio
  const metrics = transactions.length
    ? computePerformance(portfolio, filters.period, toUtcMidnight(new Date()))
    : null
  const lastDate = metrics?.chart.at(-1)?.date

  return (
    <Page>
      <SetHeader><h1 className="text-base font-medium">Performance</h1></SetHeader>
      <SetActions><CurrencyActions currency={currency} /></SetActions>
      <PerformanceFilters accounts={accounts} {...filters} />
      <PortfolioWarnings warnings={portfolio.warnings} />
      {usesExchangeRates(portfolio) && (
        <p className="text-sm text-muted-foreground">
          Historical amounts use current exchange rates in {currency}. Returns exclude currency gains and losses.
        </p>
      )}
      {metrics ? (
        <PerformanceContent tab={filters.tab} currency={currency} metrics={metrics} />
      ) : (
        <EmptyState icon={ChartNoAxesCombinedIcon} title="No performance data"
          description="Select an account with transactions and available exchange rates." />
      )}
      {filters.tab !== "income" && metrics && metrics.twr !== null && metrics.openingDate && lastDate && (
        <Comparisons key={JSON.stringify([filters, currency, lastDate])}
          tab={filters.tab} currency={currency} from={metrics.openingDate} to={lastDate}
          twr={metrics.twr} weeklyMean={metrics.weeklyMean} volatility={metrics.volatility} />
      )}
    </Page>
  )
}
