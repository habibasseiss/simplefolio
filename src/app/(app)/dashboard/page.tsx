import { WalletIcon } from "lucide-react"
import Link from "next/link"

import { AllocationChart } from "@/components/allocation-chart"
import { CurrencyActions } from "@/components/currency-actions"
import { KpiCards } from "@/components/dashboard/kpi-cards"
import { PositionsTable } from "@/components/dashboard/positions-table"
import { ContributionChart } from "@/components/dashboard/contribution-chart"
import { CurrencyAllocation } from "@/components/dashboard/currency-allocation"
import { EmptyState } from "@/components/empty-state"
import { SetActions, SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { getCurrentUserId } from "@/data/user"
import { trailingIncome } from "@/domain/performance/income"
import { computeContributionChart } from "@/domain/portfolio/chart"
import { currencyAllocation } from "@/domain/portfolio/currency-allocation"
import { sumHoldings } from "@/domain/portfolio/holdings"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import { loadPortfolio, usesExchangeRates } from "@/services/portfolio"

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ currency?: string }>
}) {
  const { currency: requested } = await searchParams
  const portfolio = await loadPortfolio(
    getCurrentUserId(),
    resolveDisplayCurrency(requested),
  )

  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">Overview</h1>
      </SetHeader>
      <SetActions>
        <CurrencyActions currency={portfolio.currency} />
      </SetActions>
      <PortfolioWarnings warnings={portfolio.warnings} />

      {portfolio.allTransactions.length === 0 ? (
        <EmptyState
          icon={WalletIcon}
          title="No portfolio data yet"
          description="Add an account and your first transactions to see your overview."
          action={
            <Link
              href="/accounts/new"
              className="text-sm text-primary hover:underline"
            >
              Create your first account →
            </Link>
          }
        />
      ) : (
        <DashboardContent portfolio={portfolio} />
      )}
    </Page>
  )
}

function DashboardContent({
  portfolio,
}: {
  portfolio: Awaited<ReturnType<typeof loadPortfolio>>
}) {
  const { currency, holdings, transactions, prices, rateOf } = portfolio
  const { value, cost } = sumHoldings(holdings)
  const chart = computeContributionChart(transactions, prices, rateOf)
  const amounts = currencyAllocation(transactions, holdings, rateOf)
  const allocation = holdings.flatMap((holding) => {
    if (holding.value === null || value <= 0) return []
    return [{
      symbol: holding.symbol,
      name: holding.name,
      instrumentType: holding.instrumentType,
      value: holding.value,
      pct: (holding.value / value) * 100,
    }]
  })

  return (
    <>
      <KpiCards
        currency={currency}
        holdingCount={holdings.length}
        value={value}
        cost={cost}
        dividends={trailingIncome(transactions, rateOf, new Date())}
      />

      {usesExchangeRates(portfolio) && (
        <p className="text-xs text-muted-foreground">
          Past purchases, sales, dividends and valuations use current exchange rates.
          Currency gains and losses are excluded.
        </p>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <ContributionChart data={chart} currency={currency} />
        <AllocationChart data={allocation} currency={currency} />
      </div>

      {value > 0 && (
        <CurrencyAllocation amounts={amounts} totalValue={value} currency={currency} />
      )}
      {holdings.length > 0 && (
        <PositionsTable
          holdings={holdings}
          currency={currency}
          totalValue={value}
        />
      )}
      <Link href="/holdings/all" className="self-end text-sm text-muted-foreground hover:underline">
        View all transactions →
      </Link>
    </>
  )
}
