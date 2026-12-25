import Link from "next/link"

import { gainLossClass, plusSign } from "@/components/gain-loss"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { Holding } from "@/domain/portfolio/holdings"
import { formatCurrency, formatNumber } from "@/lib/format"

export function PositionsTable({
  holdings,
  currency,
  totalValue,
}: {
  holdings: Holding[]
  currency: string
  totalValue: number
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <div>
          <CardTitle>Positions</CardTitle>
          <CardDescription>Current holdings ranked by value</CardDescription>
        </div>
        <Link
          href="/holdings"
          className="text-sm text-muted-foreground hover:underline"
        >
          View all →
        </Link>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Symbol</TableHead>
              <TableHead className="text-right">Shares</TableHead>
              <TableHead className="text-right">Avg Cost</TableHead>
              <TableHead className="text-right">Last Price</TableHead>
              <TableHead className="text-right">Value</TableHead>
              <TableHead className="text-right">P&amp;L</TableHead>
              <TableHead className="text-right">Alloc.</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {holdings.map((holding) => (
              <PositionRow
                key={holding.symbol}
                holding={holding}
                currency={currency}
                totalValue={totalValue}
              />
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}

function PositionRow({
  holding,
  currency,
  totalValue,
}: {
  holding: Holding
  currency: string
  totalValue: number
}) {
  const { symbol, instrumentType, name, price, value, pnl, pnlPct } = holding
  const missing = <span className="text-muted-foreground">—</span>

  return (
    <TableRow>
      <TableCell>
        <Link href={`/symbol/${symbol}`} className="hover:underline">
          <span className="font-semibold">
            {instrumentType === "BOND" ? (name ?? symbol) : symbol}
          </span>
          {instrumentType === "EQUITY" && name && (
            <span className="block text-xs text-muted-foreground">{name}</span>
          )}
        </Link>
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {formatNumber(holding.shares)}
      </TableCell>
      <TableCell className="text-right tabular-nums text-muted-foreground">
        {formatCurrency(holding.averageCost, currency)}
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {price !== null ? formatCurrency(price, currency) : missing}
      </TableCell>
      <TableCell className="text-right tabular-nums font-medium">
        {value !== null ? formatCurrency(value, currency) : missing}
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {pnl !== null ? (
          <div className={gainLossClass(pnl)}>
            <span>
              {plusSign(pnl)}
              {formatCurrency(pnl, currency)}
            </span>
            {pnlPct !== null && (
              <span className="block text-xs">
                {plusSign(pnlPct)}
                {pnlPct.toFixed(2)}%
              </span>
            )}
          </div>
        ) : (
          missing
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums text-muted-foreground">
        {totalValue > 0 && value !== null
          ? `${((value / totalValue) * 100).toFixed(1)}%`
          : "—"}
      </TableCell>
    </TableRow>
  )
}
