import { TrendingUpIcon } from "lucide-react"
import { Suspense } from "react"

import { EmptyState } from "@/components/empty-state"
import { SetActions, SetHeader } from "@/components/header-context"
import { ImportDividendsButton } from "@/components/import-dividends-button"
import { Page } from "@/components/page"
import { PortfolioValueChart } from "@/components/portfolio-value-chart"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { SymbolAccountFilter } from "@/components/symbol-account-filter"
import { SymbolDateFilter } from "@/components/symbol-date-filter"
import { PositionCards } from "@/components/symbol/position-cards"
import { SyncTesouroButton } from "@/components/sync-tesouro-button"
import { TransactionTable } from "@/components/transaction-table"
import { findPrices } from "@/data/prices"
import { findSymbol } from "@/data/symbols"
import { findTransactions } from "@/data/transactions"
import { getCurrentUserId } from "@/data/user"
import { toIsoDate } from "@/domain/dates"
import type { ProviderId } from "@/domain/instrument"
import { toMajorUnit } from "@/domain/money"
import { computeChart, sliceChart } from "@/domain/portfolio/chart"
import { summarizeDividends } from "@/domain/portfolio/dividend-income"
import { averageCost, buildPositions } from "@/domain/portfolio/position"
import { getTesouroFreshness } from "@/integrations/tesouro/client"
import { fetchQuote } from "@/integrations/yahoo"
import { isWithinRange, parseDateRange, splitParam } from "@/lib/search-params"
import { loadConverter } from "@/services/fx"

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

  const [allTransactions, record] = await Promise.all([
    findTransactions(getCurrentUserId(), { symbol }),
    findSymbol(symbol),
  ])
  // Transactions decide which prices are synced, so they come first.
  const instrument = allTransactions[0] ?? record
  const instrumentProvider = (instrument?.instrumentProvider ??
    "YAHOO") as ProviderId
  const isBond = instrument?.instrumentType === "BOND"

  const [priceMap, quote, tesouroStatus] = await Promise.all([
    findPrices([{ symbol, instrumentProvider }]),
    // Bonds have no live quote; their latest stored price is used instead.
    isBond
      ? null
      : fetchQuote(symbol).catch((error) => {
          console.error(`[symbol] quote failed for ${symbol}:`, error)
          return null
        }),
    isBond ? getTesouroFreshness() : null,
  ])
  const prices = priceMap.get(symbol) ?? []
  const latest = prices.at(-1)

  const selectedAccountIds = splitParam(filters.accounts)
  const selected = selectedAccountIds
    ? allTransactions.filter((tx) => selectedAccountIds.includes(tx.accountId))
    : allTransactions

  const priceCurrency = toMajorUnit(
    latest?.currency ??
      quote?.currency ??
      allTransactions[0]?.account.currency ??
      "USD",
  ).currency
  const converter = await loadConverter(
    [
      ...selected.map((tx) => tx.account.currency),
      ...prices.map((price) => price.currency),
      quote?.currency ?? priceCurrency,
    ],
    priceCurrency,
  )
  const { rateOf, target: currency } = converter

  const convertible = selected.filter((tx) =>
    converter.has(tx.account.currency),
  )
  const missing = new Set(
    [
      ...selected.map((tx) => tx.account.currency),
      ...prices.map((price) => price.currency),
      ...(quote ? [quote.currency] : []),
    ].filter((c) => !converter.has(c)),
  )
  const warnings: string[] = []
  if (currency !== priceCurrency) {
    warnings.push(
      `The ${priceCurrency} exchange rate is unavailable. Showing amounts in ${currency}.`,
    )
  }
  if (missing.size > 0) {
    warnings.push(
      `No exchange rate for ${[...missing].join(", ")}. Amounts in it are left out.`,
    )
  }
  const tesouroWarning = tesouroStatus?.warning ?? tesouroStatus?.staleReason
  if (
    (tesouroStatus?.status === "stale" ||
      tesouroStatus?.status === "partial") &&
    tesouroWarning
  ) {
    warnings.push(tesouroWarning)
  } else if (tesouroStatus?.status === "unavailable") {
    warnings.push(
      "Tesouro Direto quote data is currently unavailable. Displayed bond values use previously synced prices.",
    )
  }

  // The live quote when there is one, otherwise the latest stored close.
  const market = quote
    ? { amount: quote.price, currency: quote.currency }
    : latest
      ? { amount: latest.close, currency: latest.currency }
      : null
  const price =
    market && converter.has(market.currency)
      ? market.amount * rateOf(market.currency)
      : null

  const position = buildPositions(convertible, rateOf).get(symbol)
  const shares = position?.shares ?? 0
  const cost = position?.cost ?? 0

  const bondQuote =
    isBond && latest && converter.has(latest.currency)
      ? {
          price: latest.close * rateOf(latest.currency),
          date: toIsoDate(latest.date),
        }
      : null
  const liveQuote =
    quote && converter.has(quote.currency)
      ? {
          price: quote.price * rateOf(quote.currency),
          change: quote.change * rateOf(quote.currency),
          changePercent: quote.changePercent,
          date: quote.tradingDay,
        }
      : null
  const shownQuote = bondQuote ?? liveQuote

  // Chart the full history, then slice, so share counts stay correct.
  const chart = sliceChart(
    computeChart(
      convertible,
      new Map([
        [symbol, prices.filter((point) => converter.has(point.currency))],
      ]),
      rateOf,
    ),
    range.from,
    range.to,
  )
  const transactions = selected.filter((tx) => isWithinRange(tx.date, range))
  const hasRange = Boolean(range.from || range.to)

  const accounts = [
    ...new Map(
      allTransactions.map((tx) => [tx.account.id, tx.account]),
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name))

  return (
    <Page>
      <SetHeader back="/holdings">
        <div>
          <h1 className="text-base font-medium">{symbol}</h1>
          {(record?.name ?? shownQuote?.date) && (
            <p className="text-xs text-muted-foreground">
              {record?.name ?? shownQuote?.date}
            </p>
          )}
        </div>
      </SetHeader>
      <SetActions>
        <Suspense>
          <div className="flex items-center gap-2">
            {accounts.length > 1 && (
              <SymbolAccountFilter
                accounts={accounts}
                selectedAccountIds={selectedAccountIds}
              />
            )}
            <SymbolDateFilter from={range.from} to={range.to} />
          </div>
        </Suspense>
        {isBond ? (
          <SyncTesouroButton />
        ) : (
          <ImportDividendsButton symbol={symbol} />
        )}
      </SetActions>
      <PortfolioWarnings warnings={warnings} />

      <PositionCards
        symbol={symbol}
        isBond={isBond}
        currency={currency}
        quote={shownQuote}
        shares={shares}
        cost={cost}
        averageCost={position && shares > 0 ? averageCost(position) : null}
        value={price === null ? null : shares * price}
        dividends={summarizeDividends(
          convertible.filter((tx) => isWithinRange(tx.date, range)),
          rateOf,
        )}
      />

      {chart.length > 0 && (
        <PortfolioValueChart
          data={chart}
          description="Weekly position value vs cost basis"
          currency={currency}
        />
      )}

      {transactions.length === 0 ? (
        <EmptyState
          icon={TrendingUpIcon}
          title={
            hasRange
              ? `No transactions for ${symbol} in this period`
              : `No transactions for ${symbol}`
          }
          description={
            hasRange
              ? "Try adjusting the date range."
              : "Transactions with this symbol will appear here."
          }
        />
      ) : (
        <div className="rounded-lg border">
          <TransactionTable
            transactions={transactions}
            showAccount
            showDetails
          />
        </div>
      )}
    </Page>
  )
}
