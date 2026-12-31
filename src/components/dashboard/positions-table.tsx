"use client"

import Link from "next/link"
import { useState } from "react"

import { Button } from "@/components/ui/button"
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

const missing = <span className="text-muted-foreground">—</span>

export function PositionsTable({
  holdings,
  currency,
  totalValue,
}: {
  holdings: Holding[]
  currency: string
  totalValue: number
}) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? holdings : holdings.slice(0, 5)

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <div>
          <CardTitle>{expanded ? "All Holdings" : "Top Holdings"}</CardTitle>
          <CardDescription>Current holdings ranked by value</CardDescription>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-controls="overview-positions"
        >
          {expanded ? "Show summary" : "View all details"}
        </Button>
      </CardHeader>
      <CardContent className="p-0" id="overview-positions">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Symbol</TableHead>
              {expanded && (
                <>
                  <TableHead className="text-right">Shares</TableHead>
                  <TableHead className="text-right">Avg Cost</TableHead>
                  <TableHead className="text-right">Last Price</TableHead>
                </>
              )}
              <TableHead className="text-right">Value</TableHead>
              {expanded && <TableHead className="text-right">P&amp;L</TableHead>}
              <TableHead className="text-right">Weight</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((holding) => (
              <PositionRow
                key={holding.symbol}
                expanded={expanded}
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
  expanded,
  holding,
  currency,
  totalValue,
}: {
  expanded: boolean
  holding: Holding
  currency: string
  totalValue: number
}) {
  const { symbol, instrumentType, name, price, value } = holding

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
      {expanded && (
        <>
          <TableCell className="text-right tabular-nums">
            {formatNumber(holding.shares)}
          </TableCell>
          <TableCell className="text-right tabular-nums text-muted-foreground">
            {formatCurrency(holding.averageCost, currency)}
          </TableCell>
          <TableCell className="text-right tabular-nums">
            {price !== null ? formatCurrency(price, currency) : missing}
          </TableCell>
        </>
      )}
      <TableCell className="text-right tabular-nums font-medium">
        {value !== null ? formatCurrency(value, currency) : missing}
      </TableCell>
      {expanded && <PnlCell holding={holding} currency={currency} />}
      <TableCell className="text-right tabular-nums text-muted-foreground">
        {totalValue > 0 && value !== null
          ? `${((value / totalValue) * 100).toFixed(1)}%`
          : "—"}
      </TableCell>
    </TableRow>
  )
}

function PnlCell({ holding, currency }: { holding: Holding; currency: string }) {
  const { pnl, pnlPct } = holding
  return (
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
  )
}
