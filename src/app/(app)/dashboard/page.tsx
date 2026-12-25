import { WalletIcon } from "lucide-react"
import Link from "next/link"

import { AllocationChart } from "@/components/allocation-chart"
import { CurrencyActions } from "@/components/currency-actions"
import { KpiCards } from "@/components/dashboard/kpi-cards"
import { PositionsTable } from "@/components/dashboard/positions-table"
import { DividendIncomeChart } from "@/components/dividend-income-chart"
import { EmptyState } from "@/components/empty-state"
import { SetActions, SetHeader } from "@/components/header-context"
import { MonthlyInvestmentChart } from "@/components/monthly-investment-chart"
import { Page } from "@/components/page"
import { PortfolioPerformanceChart } from "@/components/portfolio-performance-chart"
import { PortfolioStatsCard } from "@/components/portfolio-stats-card"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { TimeWeightedReturnChart } from "@/components/time-weighted-return-chart"
import { TransactionTable } from "@/components/transaction-table"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { getCurrentUserId } from "@/data/user"
import { buildXirrCashFlows } from "@/domain/portfolio/cashflows"
import { computeChart } from "@/domain/portfolio/chart"
import {
  dividendsByYear,
  summarizeDividends,
} from "@/domain/portfolio/dividend-income"
import { sumHoldings } from "@/domain/portfolio/holdings"
import { buildMonthlyInvestmentData } from "@/domain/portfolio/monthly-investments"
import { xirr } from "@/domain/portfolio/xirr"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import { loadPortfolio } from "@/services/portfolio"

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
        <h1 className="text-base font-medium">Dashboard</h1>
      </SetHeader>
      <SetActions>
        <CurrencyActions currency={portfolio.currency} />
      </SetActions>
      <PortfolioWarnings warnings={portfolio.warnings} />

      {portfolio.allTransactions.length === 0 ? (
        <EmptyState
          icon={WalletIcon}
          title="No portfolio data yet"
          description="Add an account and your first transactions to see your dashboard."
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
  const { currency, holdings, transactions, rateOf } = portfolio

  const { value: totalValue, cost: totalCost } = sumHoldings(holdings)
  // A purchase without a current value would look like a total loss.
  const unpriced = new Set(
    holdings.filter((h) => h.value === null).map((h) => h.symbol),
  )
  const returnTransactions = transactions.filter(
    (tx) => !unpriced.has(tx.symbol),
  )
  const dividends = summarizeDividends(transactions, rateOf)
  const chart = computeChart(transactions, portfolio.prices, rateOf)

  const allocation = holdings.map(({ symbol, instrumentType, name, value }) => ({
    symbol,
    instrumentType,
    name,
    value: value ?? 0,
    pct: totalValue > 0 ? ((value ?? 0) / totalValue) * 100 : 0,
  }))

  // Not Math.min(...array): a long history would overflow the stack.
  const firstBuy = transactions
    .filter((tx) => tx.type === "BUY" && !tx.isDrip)
    .reduce<number | null>(
      (first, { date }) =>
        first === null ? date.getTime() : Math.min(first, date.getTime()),
      null,
    )

  return (
    <>
      <KpiCards
        currency={currency}
        holdingCount={holdings.length}
        value={totalValue}
        cost={totalCost}
        dividends={dividends.net}
        dividendCount={dividends.count}
      />

      {chart.length > 0 && (
        <>
          <TimeWeightedReturnChart data={chart} />
          <PortfolioPerformanceChart
            data={chart}
            description="Weekly portfolio return vs cost basis"
          />
        </>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <AllocationChart data={allocation} currency={currency} />
        <div className="flex flex-col gap-4">
          <DividendIncomeChart
            data={dividendsByYear(transactions, rateOf)}
            currency={currency}
          />
          <PortfolioStatsCard
            firstInvestmentTs={firstBuy}
            investment={totalCost}
            grossPerformance={totalValue - totalCost + dividends.net}
            netWorth={totalValue}
            annualizedReturn={xirr(
              buildXirrCashFlows(returnTransactions, rateOf, totalValue),
            )}
            twr={chart.at(-1)?.twr ?? null}
            totalDividends={dividends.net}
            currency={currency}
          />
        </div>
      </div>

      <PositionsTable
        holdings={holdings}
        currency={currency}
        totalValue={totalValue}
      />

      <MonthlyInvestmentChart
        data={buildMonthlyInvestmentData({
          now: new Date(),
          transactions,
          rateOf,
        }).map(({ month, amount }) => ({ month, amount }))}
        currency={currency}
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <div>
            <CardTitle>Recent Transactions</CardTitle>
            <CardDescription>Latest activity across all accounts</CardDescription>
          </div>
          <Link
            href="/holdings/all"
            className="text-sm text-muted-foreground hover:underline"
          >
            View all →
          </Link>
        </CardHeader>
        <CardContent className="p-0">
          <TransactionTable
            transactions={portfolio.allTransactions.slice(0, 10)}
            converter={portfolio.converter}
            showSymbol
            showAccount
            mutedBuys
          />
        </CardContent>
      </Card>
    </>
  )
}
