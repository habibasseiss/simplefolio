import type { LucideIcon } from "lucide-react"
import type { ComponentProps, ReactNode } from "react"

import { EmptyState } from "@/components/empty-state"
import { TransactionTable } from "@/components/transaction-table"

/** The transaction table of a page, or an empty state without transactions. */
export function TransactionList({
  empty,
  ...table
}: ComponentProps<typeof TransactionTable> & {
  empty: {
    icon: LucideIcon
    title: string
    description: string
    action?: ReactNode
  }
}) {
  if (table.transactions.length === 0) return <EmptyState {...empty} />
  return (
    <div className="rounded-lg border">
      <TransactionTable {...table} />
    </div>
  )
}
