import type { LedgerEntry } from "@/domain/portfolio/types"
import type { RateOf } from "@/domain/money"
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils"

/** Net external investment per complete UTC calendar month, at today's FX. */
export function calculateAverageMonthlySavings(
  entries: readonly (LedgerEntry & { isDrip: boolean })[],
  rateOf: RateOf,
  now: Date = new Date(),
  months: 3 | 6 | 12 = 12,
): number | null {
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const start = new Date(Date.UTC(year, month - months, 1))
  const end = new Date(Date.UTC(year, month, 1))
  let hasHistory = false
  let total = 0
  for (const tx of entries) {
    if (tx.date >= end || tx.isDrip || tx.type === "DIVIDEND") continue
    hasHistory = true
    if (tx.date < start) continue
    const amount = calcTransactionTotal(tx) * rateOf(tx.account.currency)
    total += tx.type === "BUY" ? amount : -amount
  }
  return hasHistory ? Math.round((total / months) * 100) / 100 : null
}
