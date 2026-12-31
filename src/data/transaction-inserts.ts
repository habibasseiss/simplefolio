/** Inserting transactions, in parameter-bounded D1 batches. */
import {
  chunkForSql,
  countBatchChanges,
  execD1Batch,
  type SqlStatementQuery,
} from "@/data/batch";
import { getDb } from "@/data/db";
import {
  accounts,
  createId,
  transactions,
  users,
  type NewTransactionRecord,
} from "@/data/schema";
import type { ProviderId } from "@/domain/instrument";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type { CreateTransactionInput } from "@/domain/transaction/transaction.schema";

/**
 * Conservative bound-parameter budget per inserted transaction row (all 19
 * table columns including defaults and `$defaultFn` fields). Gives max 5 rows
 * per INSERT (`5 * 19 = 95 <= 100`).
 */
const TRANSACTION_INSERT_PARAMS_PER_ROW = 19;
/** Bound-parameter width per inserted account row (all 7 columns). */
const ACCOUNT_INSERT_PARAMS_PER_ROW = 7;

export type NewTransaction = CreateTransactionInput & {
  accountId: string;
  fxSnapshots?: FxSnapshots | null;
};

export interface NewImportAccount {
  id: string;
  name: string;
  currency: string;
  website?: string | null;
}

type PreparedTransactionInsert = Omit<NewTransactionRecord, "sequence"> & {
  id: string;
  instrumentProvider: ProviderId;
};

export function toTransactionInsertRecord(
  tx: NewTransaction,
  now: Date,
  id: string = createId(),
): PreparedTransactionInsert {
  return {
    id,
    type: tx.type,
    symbol: tx.symbol,
    instrumentType: tx.instrumentType,
    instrumentProvider: tx.instrumentProvider,
    date: tx.date,
    quantity: tx.quantity,
    unitPrice: tx.unitPrice,
    fee: tx.fee,
    purchaseRate: tx.purchaseRate ?? null,
    nraTax: tx.nraTax ?? null,
    notes: tx.notes ?? null,
    fxSnapshots: tx.fxSnapshots ?? null,
    reinvestDividends: tx.reinvestDividends,
    isDrip: tx.isDrip,
    accountId: tx.accountId,
    createdAt: now,
    updatedAt: now,
  };
}

/** One INSERT per parameter-bounded slice, keeping the order of the records. */
export function transactionInsertQueries(
  db: ReturnType<typeof getDb>,
  records: readonly PreparedTransactionInsert[],
) {
  return chunkForSql(records, TRANSACTION_INSERT_PARAMS_PER_ROW).map((chunk) =>
    db.insert(transactions).values(chunk),
  );
}

/**
 * Inserts transactions atomically in parameter-bounded D1 batches while
 * preserving input order as ascending `sequence` values.
 */
export async function createTransactions(
  rows: readonly NewTransaction[],
): Promise<number> {
  if (rows.length === 0) return 0;

  const db = getDb();
  const now = new Date();
  const records = rows.map((row) => toTransactionInsertRecord(row, now));
  const results = await execD1Batch(db, transactionInsertQueries(db, records));
  return countBatchChanges(results);
}

/**
 * Atomically creates any new accounts (and the owner row if needed) together
 * with imported transactions in a single D1 batch. Returns the count of
 * inserted transactions.
 */
export async function createTransactionsWithAccounts(input: {
  userId: string;
  newAccounts: readonly NewImportAccount[];
  transactions: readonly NewTransaction[];
}): Promise<number> {
  if (input.newAccounts.length === 0 && input.transactions.length === 0) {
    return 0;
  }

  const db = getDb();
  const now = new Date();
  const queries: SqlStatementQuery[] = [];

  if (input.newAccounts.length > 0) {
    queries.push(
      db
        .insert(users)
        .values({ id: input.userId, createdAt: now })
        .onConflictDoNothing({ target: users.id }),
    );
    for (const chunk of chunkForSql(
      input.newAccounts,
      ACCOUNT_INSERT_PARAMS_PER_ROW,
    )) {
      queries.push(
        db.insert(accounts).values(
          chunk.map((account) => ({
            id: account.id,
            name: account.name,
            currency: account.currency,
            website: account.website ?? null,
            userId: input.userId,
            createdAt: now,
            updatedAt: now,
          })),
        ),
      );
    }
  }

  const txStartIndex = queries.length;
  const records = input.transactions.map((row) =>
    toTransactionInsertRecord(row, now),
  );
  queries.push(...transactionInsertQueries(db, records));

  const results = await execD1Batch(db, queries);
  return countBatchChanges(results.slice(txStartIndex));
}
