import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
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
  dividendImportEvents,
  transactions,
  users,
  type NewTransactionRecord,
  type PublicTransactionRecord,
} from "@/data/schema";
import type { Instrument, ProviderId } from "@/domain/instrument";
import type { DividendImportClaim } from "@/domain/portfolio/dividends";
import { withLedgerSequence } from "@/domain/portfolio/types";
import { rateDateOf } from "@/domain/tax/tax-report";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
} from "@/domain/transaction/transaction.schema";

/**
 * Conservative bound-parameter budget per inserted transaction row (all 19
 * table columns including defaults and `$defaultFn` fields). Gives max 5 rows
 * per INSERT (`5 * 19 = 95 <= 100`).
 */
const TRANSACTION_INSERT_PARAMS_PER_ROW = 19;
/** Bound-parameter width per inserted account row (all 7 columns). */
const ACCOUNT_INSERT_PARAMS_PER_ROW = 7;
/** Reserved SET parameters (`fx_snapshots`, `updated_at`) for `setFxSnapshot`. */
const SET_FX_SNAPSHOT_RESERVED_PARAMS = 2;

/** A stored transaction with its text columns narrowed to domain types and internal sequence omitted. */
export type TransactionRow = PublicTransactionRecord & {
  account: { id: string; name: string; currency: string };
};

export interface TransactionFilter {
  accountId?: string;
  accountCurrency?: string;
  symbol?: string;
  until?: Date;
}

export interface TransactionWithoutSnapshot {
  id: string;
  date: Date;
  account: { currency: string };
}

/**
 * Explicit projection omitting internal `transactions.sequence` so public
 * queries and API responses never expose it while SQL still orders by it.
 */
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

const transactionRowSelectWithSequence = {
  ...transactionRowSelect,
  sequence: transactions.sequence,
} as const;

/**
 * All matching transactions, newest first (`date DESC, createdAt DESC, sequence DESC`).
 * Attaches the internal `sequence` under `LEDGER_SEQUENCE` so ledger calculations
 * preserve ascending recorded order on timestamp ties while public rows, JSON, and
 * CSV never expose `sequence`.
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

  const rows = await getDb()
    .select(transactionRowSelectWithSequence)
    .from(transactions)
    .innerJoin(accounts, eq(transactions.accountId, accounts.id))
    .where(and(...conditions))
    .orderBy(
      desc(transactions.date),
      desc(transactions.createdAt),
      desc(transactions.sequence),
    );

  return rows.map(({ sequence, ...row }) => withLedgerSequence(row, sequence));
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

export type NewTransaction = CreateTransactionInput & {
  accountId: string;
  fxSnapshots?: FxSnapshots | null;
};

export type UpdateTransactionData = UpdateTransactionInput & {
  accountId?: string;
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

function toTransactionInsertRecord(
  tx: NewTransaction,
  now: Date,
  id: string = createId(),
): PreparedTransactionInsert {
  return {
    id,
    type: tx.type,
    symbol: tx.symbol,
    instrumentType: tx.instrumentType ?? "EQUITY",
    instrumentProvider: tx.instrumentProvider ?? "YAHOO",
    date: tx.date,
    quantity: tx.quantity,
    unitPrice: tx.unitPrice,
    fee: tx.fee ?? 0,
    purchaseRate: tx.purchaseRate ?? null,
    nraTax: tx.nraTax ?? null,
    notes: tx.notes ?? null,
    fxSnapshots: tx.fxSnapshots ?? null,
    reinvestDividends: tx.reinvestDividends ?? false,
    isDrip: tx.isDrip ?? false,
    accountId: tx.accountId,
    createdAt: now,
    updatedAt: now,
  };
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
  const queries = chunkForSql(records, TRANSACTION_INSERT_PARAMS_PER_ROW).map(
    (chunk) => db.insert(transactions).values(chunk),
  );
  const results = await execD1Batch(db, queries);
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
  for (const chunk of chunkForSql(records, TRANSACTION_INSERT_PARAMS_PER_ROW)) {
    queries.push(db.insert(transactions).values(chunk));
  }

  const results = await execD1Batch(db, queries);
  return countBatchChanges(results.slice(txStartIndex));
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
  const values: Partial<Omit<NewTransactionRecord, "sequence" | "id" | "createdAt">> & {
    updatedAt: Date;
  } = {
    updatedAt: new Date(),
  };

  if (data.type !== undefined) values.type = data.type;
  if (data.symbol !== undefined) values.symbol = data.symbol;
  if (data.instrumentType !== undefined) {
    values.instrumentType = data.instrumentType;
  }
  if (data.instrumentProvider !== undefined) {
    values.instrumentProvider = data.instrumentProvider;
  }
  if (data.date !== undefined) values.date = data.date;
  if (data.quantity !== undefined) values.quantity = data.quantity;
  if (data.unitPrice !== undefined) values.unitPrice = data.unitPrice;
  if (data.fee !== undefined) values.fee = data.fee;
  if (data.purchaseRate !== undefined) values.purchaseRate = data.purchaseRate;
  if (data.nraTax !== undefined) values.nraTax = data.nraTax;
  if (data.notes !== undefined) values.notes = data.notes;
  if (data.fxSnapshots !== undefined) values.fxSnapshots = data.fxSnapshots;
  if (data.reinvestDividends !== undefined) {
    values.reinvestDividends = data.reinvestDividends;
  }
  if (data.isDrip !== undefined) values.isDrip = data.isDrip;
  if (data.accountId !== undefined) values.accountId = data.accountId;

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
  if ((updateResult.meta?.changes ?? 0) === 0) {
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

export type { DividendImportClaim };

/**
 * Loads stored dividend import idempotency claims (`dividendTransactionId -> claim`)
 * scoped to a user (and optionally one symbol) in a single set query.
 */
export async function findDividendImportClaims(
  userId: string,
  symbol?: string,
): Promise<Map<string, DividendImportClaim>> {
  const conditions: SQL[] = [eq(accounts.userId, userId)];
  if (symbol !== undefined) {
    conditions.push(eq(dividendImportEvents.symbol, symbol));
  }

  const rows = await getDb()
    .select({
      transactionId: dividendImportEvents.dividendTransactionId,
      eventKey: dividendImportEvents.eventKey,
      provider: dividendImportEvents.provider,
      accountId: dividendImportEvents.accountId,
      symbol: dividendImportEvents.symbol,
      exDate: dividendImportEvents.exDate,
    })
    .from(dividendImportEvents)
    .innerJoin(accounts, eq(dividendImportEvents.accountId, accounts.id))
    .where(and(...conditions));

  return new Map(
    rows.map((row) => [
      row.transactionId,
      {
        eventKey: row.eventKey,
        provider: row.provider,
        accountId: row.accountId,
        symbol: row.symbol,
        exDate: row.exDate,
      },
    ]),
  );
}

/**
 * Atomically saves one account's dividend payout (and optional DRIP purchase)
 * together with its unique idempotency claim. Returns `true` when committed,
 * or `false` only after confirming an exact existing claim on a unique-key
 * conflict. Any other failure rolls back the entire batch and propagates.
 */
export async function saveDividendEvent(
  eventKey: string,
  rows: readonly NewTransaction[],
): Promise<boolean> {
  if (!eventKey.trim()) {
    throw new RangeError("saveDividendEvent requires a non-empty eventKey");
  }
  if (rows.length === 0) {
    throw new RangeError("saveDividendEvent requires at least one transaction");
  }

  const db = getDb();
  const now = new Date();
  const preparedRows = rows.map((row) => toTransactionInsertRecord(row, now));
  const payoutRecord =
    preparedRows.find((row) => row.type === "DIVIDEND") ?? preparedRows[0];

  const txQueries = chunkForSql(
    preparedRows,
    TRANSACTION_INSERT_PARAMS_PER_ROW,
  ).map((chunk) => db.insert(transactions).values(chunk));
  const claimQuery = db.insert(dividendImportEvents).values({
    eventKey,
    provider: payoutRecord.instrumentProvider,
    accountId: payoutRecord.accountId,
    symbol: payoutRecord.symbol,
    exDate: payoutRecord.date,
    dividendTransactionId: payoutRecord.id,
    createdAt: now,
  });

  try {
    await execD1Batch(db, [...txQueries, claimQuery]);
    return true;
  } catch (error) {
    if (!isDividendEventKeyConflict(error)) {
      throw error;
    }

    const [existing] = await db
      .select({
        eventKey: dividendImportEvents.eventKey,
        provider: dividendImportEvents.provider,
        accountId: dividendImportEvents.accountId,
        symbol: dividendImportEvents.symbol,
        exDate: dividendImportEvents.exDate,
        transactionId: transactions.id,
      })
      .from(dividendImportEvents)
      .innerJoin(
        transactions,
        eq(transactions.id, dividendImportEvents.dividendTransactionId),
      )
      .where(eq(dividendImportEvents.eventKey, eventKey))
      .limit(1);

    if (
      existing &&
      existing.eventKey === eventKey &&
      existing.provider === payoutRecord.instrumentProvider &&
      existing.accountId === payoutRecord.accountId &&
      existing.symbol === payoutRecord.symbol &&
      existing.exDate.getTime() === payoutRecord.date.getTime()
    ) {
      return false;
    }

    throw error;
  }
}

function collectErrorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      messages.push(current);
      break;
    }
    if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string" && record.message.length > 0) {
        messages.push(record.message);
      }
      current = record.cause;
      continue;
    }
    break;
  }
  return messages.join("\n");
}

function isDividendEventKeyConflict(error: unknown): boolean {
  return /UNIQUE constraint failed:\s*dividend_import_events\.event_key/i.test(
    collectErrorMessages(error),
  );
}
