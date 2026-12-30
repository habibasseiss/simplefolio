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
import { getDb } from "@/data/db";
import {
  accounts,
  transactions,
  type PublicTransactionRecord,
} from "@/data/schema";
import type { Instrument, ProviderId } from "@/domain/instrument";
import { withLedgerSequence } from "@/domain/portfolio/types";
import { rateDateOf } from "@/domain/tax/tax-report";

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
