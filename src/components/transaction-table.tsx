import { MinusIcon, PencilIcon, PlusIcon } from "lucide-react"
import Link from "next/link"

import { TransactionTypeBadge } from "@/components/transaction-type-badge"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { TransactionRow } from "@/data/transactions"
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils"
import { formatCurrency, formatDate, formatNumber } from "@/lib/format"
import type { CurrencyConverter } from "@/services/fx"

interface TransactionTableProps {
  transactions: TransactionRow[]
  showSymbol?: boolean
  showAccount?: boolean
  /** Quantity, unit price and fee columns */
  showDetails?: boolean
  showEdit?: boolean
  mutedBuys?: boolean
  /**
   * Shows totals in the converter's currency. Without it, or without a rate,
   * a total stays in the account currency.
   */
  converter?: CurrencyConverter
}

export function TransactionTable({
  transactions,
  showSymbol,
  showAccount,
  showDetails,
  showEdit,
  mutedBuys,
  converter,
}: TransactionTableProps) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Date</TableHead>
          <TableHead>Type</TableHead>
          {showSymbol && <TableHead>Symbol</TableHead>}
          {showAccount && <TableHead>Account</TableHead>}
          {showDetails && (
            <>
              <TableHead className="text-right">Quantity</TableHead>
              <TableHead className="text-right">Unit Price</TableHead>
              <TableHead className="text-right">Fee</TableHead>
            </>
          )}
          <TableHead className="text-right">Total</TableHead>
          {showEdit && <TableHead className="w-10" />}
        </TableRow>
      </TableHeader>
      <TableBody>
        {transactions.map((tx) => {
          const { currency } = tx.account
          return (
            <TableRow key={tx.id}>
              <TableCell className="whitespace-nowrap text-muted-foreground">
                {formatDate(tx.date)}
              </TableCell>
              <TableCell>
                <TransactionTypeBadge type={tx.type} isDrip={tx.isDrip} />
              </TableCell>
              {showSymbol && (
                <TableCell className="font-mono font-medium">
                  <Link href={`/symbol/${tx.symbol}`} className="hover:underline">
                    {tx.symbol}
                  </Link>
                </TableCell>
              )}
              {showAccount && (
                <TableCell>
                  <Link
                    href={`/accounts/${tx.account.id}`}
                    className="text-sm hover:underline"
                  >
                    {tx.account.name}
                  </Link>
                </TableCell>
              )}
              {showDetails && (
                <>
                  <TableCell className="text-right">
                    {formatNumber(tx.quantity)}
                  </TableCell>
                  <TableCell className="text-right">
                    {formatCurrency(tx.unitPrice, currency)}
                  </TableCell>
                  <TableCell className="text-right text-muted-foreground">
                    {tx.fee > 0 ? formatCurrency(tx.fee, currency) : "—"}
                  </TableCell>
                </>
              )}
              <TableCell className="text-right font-medium tabular-nums">
                <SignedAmount
                  transaction={tx}
                  converter={converter}
                  mutedBuys={mutedBuys}
                />
              </TableCell>
              {showEdit && (
                <TableCell>
                  <Button variant="ghost" size="icon" asChild>
                    <Link
                      href={
                        tx.instrumentType === "BOND"
                          ? `/tesouro/${tx.id}`
                          : `/transactions/${tx.id}`
                      }
                      aria-label="Edit transaction"
                    >
                      <PencilIcon className="size-3.5" />
                    </Link>
                  </Button>
                </TableCell>
              )}
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function SignedAmount({
  transaction,
  converter,
  mutedBuys,
}: {
  transaction: TransactionRow
  converter?: CurrencyConverter
  mutedBuys?: boolean
}) {
  const { type, account } = transaction
  const total = calcTransactionTotal(transaction)
  const amount = converter?.has(account.currency)
    ? formatCurrency(total * converter.rateOf(account.currency), converter.target)
    : formatCurrency(total, account.currency)

  if (type === "BUY" && mutedBuys) {
    return <span className="text-muted-foreground">{amount}</span>
  }

  const Icon = type === "SELL" ? MinusIcon : PlusIcon
  const colour =
    type === "SELL"
      ? "text-red-600 dark:text-red-400"
      : "text-blue-600 dark:text-blue-400"

  return (
    <span className={`flex items-center justify-end gap-1 ${colour}`}>
      <Icon className="size-3" />
      {amount}
    </span>
  )
}
