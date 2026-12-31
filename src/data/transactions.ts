import {
  and,
  asc,
  desc,
  eq,
  inArray,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import {
  accounts,
  dividendImportEvents,
  transactions,
  type NewTransactionRecord,
  type PublicTransactionRecord,
} from "@/data/schema";
import type { Instrument, ProviderId } from "@/domain/instrument";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type { UpdateTransactionInput } from "@/domain/transaction/transaction.schema";
import { maybe } from "@/lib/optional";
import { defined } from "@/domain/required";

export {
  findDividendImportClaims,
  saveDividendEvent,
  type DividendImportClaim,
} from "./dividend-claims";
export {
  findForeignRateDates,
  findTransactionsWithoutSnapshot,
  setFxSnapshot,
  type TransactionWithoutSnapshot,
} from "./transaction-fx";
export {
  createTransactions,
  createTransactionsWithAccounts,
  type NewImportAccount,
  type NewTransaction,
} from "./transaction-inserts";

/** A stored transaction with its text columns narrowed to domain types. */
export type TransactionRow = PublicTransactionRecord & {
  account: { id: string; name: string; currency: string };
  /**
   * Recorded-order rank, only on the rows of `findTransactions`, for ledger
   * calculations. Public DTOs and the CSV export leave it out.
   */
  sequence?: number;
};
export interface TransactionFilter {
  accountId?: string;
  accountCurrency?: string;
  symbol?: string;
  until?: Date;
}

/** The public columns; `sequence` is added only where ledger order matters. */
const transactionRowSelect = {
  id: transactions.id,
  type: transactions.type,
  symbol: transactions.symbol,
  instrumentType: transactions.instrumentType,
  instrumentProvider: transactions.instrumentProvider,
  date: transactions.date,
  quantity: transactions.quantity,
  unitPrice: transactions.unitPrice,
  fee: transactions.fee,
  purchaseRate: transactions.purchaseRate,
  nraTax: transactions.nraTax,
  notes: transactions.notes,
  fxSnapshots: transactions.fxSnapshots,
  reinvestDividends: transactions.reinvestDividends,
  isDrip: transactions.isDrip,
  accountId: transactions.accountId,
  createdAt: transactions.createdAt,
  updatedAt: transactions.updatedAt,
  account: {
    id: accounts.id,
    name: accounts.name,
    currency: accounts.currency,
  },
} as const;

/**
 * All matching transactions, newest first (`date DESC, createdAt DESC,
 * sequence DESC`). Each carries its `sequence`, so that ledger calculations
 * keep the recorded order on timestamp ties.
 */
export async function findTransactions(
  userId: string,
  filter: TransactionFilter = {},
): Promise<TransactionRow[]> {
  const conditions: SQL[] = [eq(accounts.userId, userId)];
  if (filter.accountId !== undefined) {
    conditions.push(eq(transactions.accountId, filter.accountId));
  }
  if (filter.accountCurrency !== undefined) {
    conditions.push(eq(accounts.currency, filter.accountCurrency));
  }
  if (filter.symbol !== undefined) {
    conditions.push(eq(transactions.symbol, filter.symbol));
  }
  if (filter.until !== undefined) {
    conditions.push(lte(transactions.date, filter.until));
  }

  return getDb()
    .select({ ...transactionRowSelect, sequence: transactions.sequence })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(...conditions))
    .orderBy(
      desc(transactions.date),
      desc(transactions.createdAt),
      desc(transactions.sequence),
    );
}

export async function findTransactionById(
  id: string,
  userId: string,
): Promise<TransactionRow | null> {
  const [row] = await getDb()
    .select(transactionRowSelect)
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(eq(transactions.id, id), eq(accounts.userId, userId)))
    .limit(1);
  return row ?? null;
}

export interface TradedInstrument extends Instrument {
  /** Buys minus sells */
  quantity: number;
  firstTradeDate: Date;
}

/** Every instrument ever bought or sold, by symbol, with its net quantity. */
export async function findTradedInstruments(
  userId: string,
  provider?: ProviderId,
): Promise<TradedInstrument[]> {
  const conditions: SQL[] = [
    eq(accounts.userId, userId),
    inArray(transactions.type, ["BUY", "SELL"]),
  ];
  if (provider !== undefined) {
    conditions.push(eq(transactions.instrumentProvider, provider));
  }

  const groups = await getDb()
    .select({
      symbol: transactions.symbol,
      instrumentType: transactions.instrumentType,
      instrumentProvider: transactions.instrumentProvider,
      type: transactions.type,
      totalQuantity: sql<number>`sum(${transactions.quantity})`.mapWith(Number),
      firstTradeDateMs: sql<number>`min(${transactions.date})`.mapWith(Number),
    })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(...conditions))
    .groupBy(
      transactions.symbol,
      transactions.instrumentType,
      transactions.instrumentProvider,
      transactions.type,
    )
    .orderBy(asc(transactions.symbol));

  const instruments = new Map<string, TradedInstrument>();
  for (const group of groups) {
    const signed = group.totalQuantity * (group.type === "BUY" ? 1 : -1);
    const date = new Date(group.firstTradeDateMs);
    const existing = instruments.get(group.symbol);
    if (existing) {
      existing.quantity += signed;
      if (date < existing.firstTradeDate) existing.firstTradeDate = date;
    } else {
      instruments.set(group.symbol, {
        symbol: group.symbol,
        instrumentType: group.instrumentType,
        instrumentProvider: group.instrumentProvider,
        quantity: signed,
        firstTradeDate: date,
      });
    }
  }
  return [...instruments.values()];
}

export type UpdateTransactionData = UpdateTransactionInput & {
  accountId?: string;
  fxSnapshots?: FxSnapshots | null;
};

const UPDATABLE_FIELDS = [
  "type",
  "symbol",
  "instrumentType",
  "instrumentProvider",
  "date",
  "quantity",
  "unitPrice",
  "fee",
  "purchaseRate",
  "nraTax",
  "notes",
  "fxSnapshots",
  "reinvestDividends",
  "isDrip",
  "accountId",
] as const satisfies readonly (keyof UpdateTransactionData &
  keyof NewTransactionRecord)[];

/** Only the updatable columns that `data` provides, never `id` or `sequence`. */
function pickUpdatable(
  data: UpdateTransactionData,
): Partial<Pick<NewTransactionRecord, (typeof UPDATABLE_FIELDS)[number]>> {
  return Object.fromEntries(
    UPDATABLE_FIELDS.filter((field) => data[field] !== undefined).map(
      (field) => [field, data[field]],
    ),
  );
}

/**
 * Updates only fields explicitly provided in `data` (preserving omitted fields,
 * clearing explicit `null` fields, preserving `createdAt` and `sequence`).
 * Atomically clears any stale dividend import claim if an imported payout's
 * identity changes (`type`, `instrumentProvider`, `accountId`, or `symbol`) so
 * the old payout slot is never silently blocked, while preserving the claim
 * across date-only or value corrections (e.g. ex-date -> payment-date edits).
 */
export async function updateTransaction(
  id: string,
  data: UpdateTransactionData,
): Promise<void> {
  // Drizzle leaves out `undefined` fields and clears `null` ones.
  const values = { ...pickUpdatable(data), updatedAt: new Date() };

  const db = getDb();
  const updateQuery = db
    .update(transactions)
    .set(values)
    .where(eq(transactions.id, id));
  const releaseStaleClaimQuery = db
    .delete(dividendImportEvents)
    .where(
      and(
        eq(dividendImportEvents.dividendTransactionId, id),
        sql`NOT EXISTS (
          SELECT 1 FROM ${transactions}
          WHERE ${transactions.id} = ${dividendImportEvents.dividendTransactionId}
            AND ${transactions.type} = 'DIVIDEND'
            AND ${transactions.instrumentProvider} = ${dividendImportEvents.provider}
            AND ${transactions.accountId} = ${dividendImportEvents.accountId}
            AND ${transactions.symbol} = ${dividendImportEvents.symbol}
        )`,
      ),
    );

  const [updateResult] = await execD1Batch(db, [
    updateQuery,
    releaseStaleClaimQuery,
  ]);
  if ((maybe(defined(updateResult).meta)?.changes ?? 0) === 0) {
    throw new Error(`Transaction not found: ${id}`);
  }
}

export async function deleteTransaction(id: string): Promise<void> {
  const [deleted] = await getDb()
    .delete(transactions)
    .where(eq(transactions.id, id))
    .returning({ id: transactions.id });
  if (!deleted) {
    throw new Error(`Transaction not found: ${id}`);
  }
}
