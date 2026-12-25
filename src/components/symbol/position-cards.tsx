import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"

import { gainLossClass, plusSign } from "@/components/gain-loss"
import { StatCard } from "@/components/stat-card"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card"
import type { DividendTotals } from "@/domain/portfolio/dividend-income"
import { formatCurrency, formatNumber } from "@/lib/format"

interface Quote {
  price: number
  /** Absent for bonds, which only have a date */
  change?: number
  changePercent?: number
  date: string
}

interface PositionCardsProps {
  symbol: string
  isBond: boolean
  currency: string
  /** Null when the market data could not be fetched */
  quote: Quote | null
  shares: number
  cost: number
  averageCost: number | null
  value: number | null
  dividends: DividendTotals
}

export function PositionCards({
  symbol,
  isBond,
  currency,
  quote,
  shares,
  cost,
  averageCost,
  value,
  dividends,
}: PositionCardsProps) {
  const pnl = value !== null && averageCost !== null ? value - cost : null
  const money = (amount: number) => formatCurrency(amount, currency)
  const note = "text-sm text-muted-foreground"

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {quote ? (
        <StatCard
          label={isBond ? "Current PU" : "Current Price"}
          value={money(quote.price)}
        >
          {quote.change === undefined ? (
            <p className={note}>{quote.date}</p>
          ) : (
            <QuoteChange
              change={quote.change}
              percent={quote.changePercent ?? 0}
              currency={currency}
            />
          )}
        </StatCard>
      ) : (
        // Narrower when the P&L card is also shown, so the row still fits.
        <Card className={pnl === null ? "col-span-2" : undefined}>
          <CardHeader>
            <CardDescription>Market data unavailable</CardDescription>
            <CardContent className="px-0 text-sm text-muted-foreground">
              Could not fetch current quote for {symbol}. Try again later.
            </CardContent>
          </CardHeader>
        </Card>
      )}

      <StatCard
        label="Position"
        value={`${formatNumber(shares)} ${isBond ? "units" : "shares"}`}
        contentClassName="flex flex-col gap-1"
      >
        {averageCost !== null && (
          <p className={note}>Avg. cost {money(averageCost)}</p>
        )}
        {value !== null && <p className={note}>Market value {money(value)}</p>}
        <p className={note}>Cost basis {money(cost)}</p>
      </StatCard>

      {pnl !== null && (
        <StatCard
          label="Unrealized P&L"
          value={`${plusSign(pnl)}${money(pnl)}`}
          valueClassName={gainLossClass(pnl)}
        >
          <span className={`text-sm ${gainLossClass(pnl)}`}>
            {plusSign(pnl)}
            {cost > 0 ? formatNumber((pnl / cost) * 100) : "0.00"}%
          </span>
        </StatCard>
      )}

      {dividends.count > 0 && (
        <StatCard
          label="Dividends Received"
          value={money(dividends.net)}
          valueClassName="text-blue-600 dark:text-blue-400"
          contentClassName="flex flex-col gap-1"
        >
          {dividends.tax > 0 ? (
            <>
              <p className={note}>Gross {money(dividends.gross)}</p>
              <p className={note}>Tax withheld {money(dividends.tax)}</p>
            </>
          ) : (
            <p className={note}>
              {dividends.count} payment{dividends.count !== 1 ? "s" : ""}
            </p>
          )}
        </StatCard>
      )}
    </div>
  )
}

function QuoteChange({
  change,
  percent,
  currency,
}: {
  change: number
  percent: number
  currency: string
}) {
  const Arrow = change >= 0 ? ArrowUpIcon : ArrowDownIcon

  return (
    <span
      className={`flex items-center gap-1 text-sm ${gainLossClass(change)}`}
    >
      <Arrow className="size-3" />
      {formatCurrency(Math.abs(change), currency)} (
      {formatNumber(Math.abs(percent))}%)
    </span>
  )
}
