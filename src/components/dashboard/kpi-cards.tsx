import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"

import { gainLossClass, plusSign } from "@/components/gain-loss"
import { StatCard } from "@/components/stat-card"
import { formatCurrency } from "@/lib/format"

export function KpiCards({
  currency,
  holdingCount,
  value,
  cost,
  dividends,
  dividendCount,
}: {
  currency: string
  holdingCount: number
  value: number
  cost: number
  dividends: number
  dividendCount: number
}) {
  const pnl = value - cost
  const pnlPct = cost > 0 ? (pnl / cost) * 100 : 0
  const Arrow = pnl >= 0 ? ArrowUpIcon : ArrowDownIcon
  const muted = "text-sm text-muted-foreground"

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <StatCard
        label="Portfolio Value"
        value={formatCurrency(value, currency)}
        contentClassName={muted}
      >
        Across {holdingCount} holding{holdingCount !== 1 ? "s" : ""}
      </StatCard>

      <StatCard
        label="Unrealized P&L"
        value={
          <>
            <Arrow className="size-5" />
            {formatCurrency(Math.abs(pnl), currency)}
          </>
        }
        valueClassName={`flex items-center gap-1 ${gainLossClass(pnl)}`}
      >
        <span className={`text-sm ${gainLossClass(pnl)}`}>
          {plusSign(pnlPct)}
          {pnlPct.toFixed(2)}% vs cost basis
        </span>
      </StatCard>

      <StatCard
        label="Cost Basis"
        value={formatCurrency(cost, currency)}
        contentClassName={muted}
      >
        Total invested capital
      </StatCard>

      <StatCard
        label="Dividend Income"
        value={formatCurrency(dividends, currency)}
        valueClassName="text-blue-600 dark:text-blue-400"
        contentClassName={muted}
      >
        {dividendCount} payment{dividendCount !== 1 ? "s" : ""} all-time
      </StatCard>
    </div>
  )
}
