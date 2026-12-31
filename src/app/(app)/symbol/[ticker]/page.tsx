import { TrendingUpIcon } from "lucide-react"
import { Suspense } from "react"

import { SetActions, SetHeader } from "@/components/header-context"
import { ImportDividendsButton } from "@/components/import-dividends-button"
import { Page } from "@/components/page"
import { PortfolioValueChart } from "@/components/portfolio-value-chart"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { SymbolAccountFilter } from "@/components/symbol-account-filter"
import { SymbolDateFilter } from "@/components/symbol-date-filter"
import { PositionCards } from "@/components/symbol/position-cards"
import { SyncTesouroButton } from "@/components/sync-tesouro-button"
import { TransactionList } from "@/components/transaction-list"
import { getCurrentUserId } from "@/data/user"
import { parseDateRange, splitParam } from "@/lib/search-params"
import { loadSymbol } from "@/services/symbol"

type SymbolData = Awaited<ReturnType<typeof loadSymbol>>

export default async function SymbolPage({
  params,
  searchParams,
}: {
  params: Promise<{ ticker: string }>
  searchParams: Promise<{ from?: string; to?: string; accounts?: string | string[] }>
}) {
  const { ticker } = await params
  const filters = await searchParams
  const range = parseDateRange(filters)
  const symbol = decodeURIComponent(ticker).toUpperCase()
  const accountIds = splitParam(filters.accounts)
  const data = await loadSymbol(getCurrentUserId(), symbol, { range, accountIds })

  return (
    <Page>
      <SymbolHeader symbol={symbol} subtitle={data.name ?? data.quote?.date} />
      <SetActions>
        <Suspense>
          <div className="flex items-center gap-2">
            {data.accounts.length > 1 && (
              <SymbolAccountFilter
                accounts={data.accounts}
                selectedAccountIds={accountIds}
              />
            )}
            <SymbolDateFilter from={range.from} to={range.to} />
          </div>
        </Suspense>
        {data.isBond ? (
          <SyncTesouroButton />
        ) : (
          <ImportDividendsButton symbol={symbol} />
        )}
      </SetActions>
      <PortfolioWarnings warnings={data.warnings} />

      <PositionCards
        symbol={symbol}
        isBond={data.isBond}
        currency={data.currency}
        quote={data.quote}
        shares={data.shares}
        cost={data.cost}
        averageCost={data.averageCost}
        value={data.value}
        dividends={data.dividends}
      />

      {data.chart.length > 0 && (
        <PortfolioValueChart
          data={data.chart}
          description="Weekly position value vs cost basis"
          currency={data.currency}
        />
      )}

      <SymbolTransactions
        symbol={symbol}
        transactions={data.transactions}
        hasRange={Boolean(range.from || range.to)}
      />
    </Page>
  )
}

function SymbolHeader({
  symbol,
  subtitle,
}: {
  symbol: string
  subtitle?: string | null
}) {
  return (
    <SetHeader back="/holdings">
      <div>
        <h1 className="text-base font-medium">{symbol}</h1>
        {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
      </div>
    </SetHeader>
  )
}

function SymbolTransactions({
  symbol,
  transactions,
  hasRange,
}: {
  symbol: string
  transactions: SymbolData["transactions"]
  hasRange: boolean
}) {
  return (
    <TransactionList
      transactions={transactions}
      showAccount
      showDetails
      empty={{
        icon: TrendingUpIcon,
        title: hasRange
          ? `No transactions for ${symbol} in this period`
          : `No transactions for ${symbol}`,
        description: hasRange
          ? "Try adjusting the date range."
          : "Transactions with this symbol will appear here.",
      }}
    />
  )
}
