import { loadPtaxRates } from "@/data/fx-rates";
import { findRefundableSymbols } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import {
  buildTaxReport,
  type PtaxQuote,
  rateDateOf,
  type TaxReport,
} from "@/domain/tax/tax-report";

export async function getTaxReport(
  userId: string,
  baseYear: number,
): Promise<TaxReport> {
  const endOfYear = new Date(Date.UTC(baseYear, 11, 31, 23, 59, 59, 999));
  const [allTransactions, refundableSymbols] = await Promise.all([
    findTransactions(userId, { until: endOfYear }),
    findRefundableSymbols(),
  ]);
  const transactions = allTransactions.filter(
    (tx) => tx.account.currency !== "BRL",
  );

  const storedRates = await loadPtaxRates(
    transactions
      .filter((tx) => !findSnapshotQuote(tx))
      .map((tx) => tx.account.currency),
  );

  const rateFor = (tx: TransactionRow): PtaxQuote | null => {
    const snapshot = findSnapshotQuote(tx);
    if (snapshot) return snapshot;
    // Exact dates only: the sync stores the applicable rate for weekends and
    // holidays, so a gap means the official rate is still unknown.
    const stored = storedRates.find(tx.account.currency, rateDateOf(tx));
    return stored && { buy: stored.buyRate, sell: stored.sellRate };
  };
  return buildTaxReport(baseYear, transactions, rateFor, refundableSymbols);
}

/** Snapshots hold the rate of the trade date, which a sale does not use. */
function findSnapshotQuote(tx: TransactionRow): PtaxQuote | null {
  if (tx.type === "SELL") return null;
  return tx.fxSnapshots?.[`${tx.account.currency}/BRL`] ?? null;
}
