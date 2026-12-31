/** What the FX sync reads from and writes on transactions. */
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { chunkForSql, countBatchChanges, execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import { accounts, transactions } from "@/data/schema";
import { rateDateOf } from "@/domain/tax/tax-report";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";

/** Reserved SET parameters (`fx_snapshots`, `updated_at`) for `setFxSnapshot`. */
const SET_FX_SNAPSHOT_RESERVED_PARAMS = 2;

export interface TransactionWithoutSnapshot {
  id: string;
  date: Date;
  account: { currency: string };
}

/** Transactions that still need an FX snapshot, for non-BRL accounts. */
export function findTransactionsWithoutSnapshot(
  userId: string,
): Promise<TransactionWithoutSnapshot[]> {
  return getDb()
    .select({
      id: transactions.id,
      date: transactions.date,
      account: { currency: accounts.currency },
    })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(
      and(
        isNull(transactions.fxSnapshots),
        eq(accounts.userId, userId),
        ne(accounts.currency, "BRL"),
      ),
    );
}

/**
 * Dates that need a PTAX rate, per currency, for accounts that are not in BRL:
 * every trade date, and the settlement date of each sale.
 */
export async function findForeignRateDates(
  userId: string,
): Promise<Map<string, Date[]>> {
  const rows = await getDb()
    .selectDistinct({
      date: transactions.date,
      type: transactions.type,
      symbol: transactions.symbol,
      currency: accounts.currency,
    })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(eq(accounts.userId, userId), ne(accounts.currency, "BRL")))
    .orderBy(asc(transactions.date));

  const datesByCurrency = new Map<string, Map<number, Date>>();
  for (const { date, type, symbol, currency } of rows) {
    const dates = datesByCurrency.get(currency) ?? new Map<number, Date>();
    const rateDate = rateDateOf({ type, symbol, date });
    for (const needed of [date, rateDate]) dates.set(needed.getTime(), needed);
    datesByCurrency.set(currency, dates);
  }
  return new Map(
    [...datesByCurrency].map(([currency, dates]) => [
      currency,
      [...dates.values()],
    ]),
  );
}

/** Stores the same snapshot on several transactions at once. */
export async function setFxSnapshot(
  ids: readonly string[],
  fxSnapshots: FxSnapshots,
): Promise<number> {
  if (ids.length === 0) return 0;

  const uniqueIds = [...new Set(ids)];
  const db = getDb();
  const now = new Date();
  const queries = chunkForSql(
    uniqueIds,
    1,
    SET_FX_SNAPSHOT_RESERVED_PARAMS,
  ).map((chunk) =>
    db
      .update(transactions)
      .set({ fxSnapshots, updatedAt: now })
      .where(inArray(transactions.id, chunk)),
  );
  const results = await execD1Batch(db, queries);
  return countBatchChanges(results);
}
