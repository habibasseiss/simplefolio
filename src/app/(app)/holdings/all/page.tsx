import { TrendingUpIcon } from "lucide-react"
import { Suspense } from "react"

import { AccountTypeFilter } from "@/components/account-type-filter"
import { CurrencyActions } from "@/components/currency-actions"
import { SetActions, SetHeader } from "@/components/header-context"
import { ImportAllDividendsButton } from "@/components/import-all-dividends-button"
import { Page } from "@/components/page"
import { PortfolioValueChart } from "@/components/portfolio-value-chart"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { SymbolDateFilter } from "@/components/symbol-date-filter"
import { SyncTesouroButton } from "@/components/sync-tesouro-button"
import { TransactionList } from "@/components/transaction-list"
import { findTesouroLatestDate } from "@/data/tesouro"
import { getCurrentUserId } from "@/data/user"
import { computeChart, sliceChart } from "@/domain/portfolio/chart"
import { getTesouroFreshness } from "@/integrations/tesouro/freshness"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import {
  isWithinRange,
  matchesCategory,
  matchesType,
  parseCategories,
  parseDateRange,
  parseTypes,
} from "@/lib/search-params"
import { loadPortfolio } from "@/services/portfolio"
import { tesouroWarnings } from "@/services/tesouro-warnings"

export default async function AllHoldingsPage({
  searchParams,
}: {
  searchParams: Promise<{
    from?: string
    to?: string
    types?: string
    category?: string
    currency?: string
  }>
}) {
  const params = await searchParams
  const range = parseDateRange(params)
  const types = parseTypes(params.types)
  const categories = parseCategories(params.category)
  const portfolio = await loadPortfolio(
    getCurrentUserId(),
    resolveDisplayCurrency(params.currency),
  )
  const warnings = [
    ...portfolio.warnings,
    ...(await bondWarnings(portfolio.allTransactions)),
  ]

  // Chart the full history, then slice, so share counts stay correct.
  const chart = sliceChart(
    computeChart(
      portfolio.transactions.filter((tx) =>
        matchesCategory(tx.instrumentType, categories),
      ),
      portfolio.prices,
      portfolio.rateOf,
    ),
    range.from,
    range.to,
  )
  const transactions = portfolio.allTransactions.filter(
    (tx) =>
      matchesCategory(tx.instrumentType, categories) &&
      matchesType(tx.type, types) &&
      isWithinRange(tx.date, range),
  )
  const hasRange = Boolean(range.from || range.to)

  return (
    <Page>
      <SetHeader back="/holdings">
        <h1 className="text-base font-medium">All Holdings</h1>
      </SetHeader>
      <AllHoldingsActions
        range={range}
        types={types}
        categories={categories}
        currency={portfolio.currency}
      />
      <PortfolioWarnings warnings={warnings} />

      {chart.length > 0 && (
        <PortfolioValueChart
          data={chart}
          description="Weekly total portfolio value vs cost basis"
          currency={portfolio.currency}
        />
      )}

      <TransactionList
        transactions={transactions}
        showSymbol
        showAccount
        showDetails
        empty={{
          icon: TrendingUpIcon,
          title: hasRange
            ? "No transactions in this period"
            : "No transactions yet",
          description: hasRange
            ? "Try adjusting the date range."
            : "Transactions will appear here once added.",
        }}
      />
    </Page>
  )
}

function AllHoldingsActions({
  range,
  types,
  categories,
  currency,
}: {
  range: ReturnType<typeof parseDateRange>
  types: ReturnType<typeof parseTypes>
  categories: ReturnType<typeof parseCategories>
  currency: string
}) {
  return (
    <SetActions>
      <Suspense>
        <SymbolDateFilter from={range.from} to={range.to} />
      </Suspense>
      <Suspense>
        <AccountTypeFilter activeTypes={types} activeCategory={categories} />
      </Suspense>
      <CurrencyActions currency={currency} />
      <SyncTesouroButton />
      <ImportAllDividendsButton />
    </SetActions>
  )
}

async function bondWarnings(
  transactions: readonly { instrumentProvider: string }[],
) {
  const hasTesouroBonds = transactions.some(
    (tx) => tx.instrumentProvider === "TESOURO",
  )
  return tesouroWarnings(
    hasTesouroBonds
      ? getTesouroFreshness(await findTesouroLatestDate())
      : null,
    "Tesouro Direto quote data is currently unavailable. Live bond lookup will not work until a bond price sync succeeds.",
  )
}
