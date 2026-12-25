import type { LedgerEntry } from "@/domain/portfolio/types";
import type { RateOf } from "@/domain/money";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";

export const DEFAULT_MONTHLY_SAVINGS = 3800;

/**
 * Average bought per month over the last 12 calendar months, the current one
 * included. Reinvested dividends are not savings.
 */
export function calculateAverageMonthlySavings(
  entries: readonly (LedgerEntry & { isDrip: boolean })[],
  rateOf: RateOf,
  now: Date = new Date(),
): number {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1),
  );
  const total = entries
    .filter((tx) => tx.type === "BUY" && !tx.isDrip && tx.date >= start)
    .reduce(
      (sum, tx) => sum + calcTransactionTotal(tx) * rateOf(tx.account.currency),
      0,
    );

  return total > 0 ? Math.round(total / 12) : DEFAULT_MONTHLY_SAVINGS;
}
