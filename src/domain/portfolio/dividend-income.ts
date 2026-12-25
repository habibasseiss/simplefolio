import type { RateOf } from "@/domain/money";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import type { LedgerEntry } from "./types";

export interface DividendTotals {
  /** Number of payments */
  count: number;
  gross: number;
  /** Tax withheld at source */
  tax: number;
  net: number;
}

/** Totals the dividends among `entries`, converted through `rateOf`. */
export function summarizeDividends(
  entries: readonly LedgerEntry[],
  rateOf: RateOf,
): DividendTotals {
  const totals = { count: 0, gross: 0, tax: 0, net: 0 };
  for (const entry of entries) {
    if (entry.type !== "DIVIDEND") continue;
    const rate = rateOf(entry.account.currency);
    const gross = entry.quantity * entry.unitPrice * rate;
    totals.count += 1;
    totals.gross += gross;
    totals.tax += gross * (entry.nraTax ?? 0);
    totals.net += calcTransactionTotal(entry) * rate;
  }
  return totals;
}

/** Net dividend income per calendar year, oldest first. */
export function dividendsByYear(
  entries: readonly LedgerEntry[],
  rateOf: RateOf,
): { year: string; amount: number }[] {
  const byYear = Map.groupBy(
    entries.filter((entry) => entry.type === "DIVIDEND"),
    (entry) => String(entry.date.getUTCFullYear()),
  );
  return [...byYear]
    .map(([year, dividends]) => ({
      year,
      amount: summarizeDividends(dividends, rateOf).net,
    }))
    .sort((a, b) => a.year.localeCompare(b.year));
}
