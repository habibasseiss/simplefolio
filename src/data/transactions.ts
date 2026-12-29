import type {
  Instrument,
  InstrumentType,
  ProviderId,
} from "@/domain/instrument";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
} from "@/domain/transaction/transaction.schema";
import { rateDateOf } from "@/domain/tax/tax-report";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { Prisma, type Transaction } from "@/generated/prisma/client";
import { prisma } from "@/data/prisma";

/** A stored transaction with its text columns narrowed to domain types. */
export type TransactionRow = Omit<
  Transaction,
  "type" | "instrumentType" | "instrumentProvider" | "fxSnapshots"
> &
  Omit<Instrument, "symbol"> & {
    type: TransactionType;
    fxSnapshots: FxSnapshots | null;
    account: { id: string; name: string; currency: string };
  };

const withAccount = {
  account: { select: { id: true, name: true, currency: true } },
} as const;

/** All matching transactions, newest first. */
export async function findTransactions(
  userId: string,
  filter: { accountId?: string; accountCurrency?: string; symbol?: string; until?: Date } = {},
): Promise<TransactionRow[]> {
  const { accountId, symbol, until } = filter;
  const rows = await prisma.transaction.findMany({
    where: {
      account: { userId, currency: filter.accountCurrency },
      accountId,
      symbol,
      date: until && { lte: until },
    },
    include: withAccount,
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
  });
  return rows as unknown as TransactionRow[];
}

export async function findTransactionById(
  id: string,
  userId: string,
): Promise<TransactionRow | null> {
  const row = await prisma.transaction.findFirst({
    where: { id, account: { userId } },
    include: withAccount,
  });
  return row as unknown as TransactionRow | null;
}

export type NewTransaction = CreateTransactionInput & {
  accountId: string;
  fxSnapshots?: FxSnapshots | null;
};

/** Prisma distinguishes an absent JSON value from SQL NULL. */
function toRow<T extends { fxSnapshots?: FxSnapshots | null }>(data: T) {
  const { fxSnapshots, ...rest } = data;
  return {
    ...rest,
    fxSnapshots:
      fxSnapshots === null
        ? Prisma.DbNull
        : (fxSnapshots as unknown as Prisma.InputJsonValue | undefined),
  };
}

export async function createTransactions(
  transactions: readonly NewTransaction[],
): Promise<number> {
  if (transactions.length === 0) return 0;
  const { count } = await prisma.transaction.createMany({
    data: transactions.map(toRow),
  });
  return count;
}

export async function updateTransaction(
  id: string,
  data: UpdateTransactionInput & {
    accountId?: string;
    fxSnapshots?: FxSnapshots | null;
  },
): Promise<void> {
  await prisma.transaction.update({ where: { id }, data: toRow(data) });
}

export async function deleteTransaction(id: string): Promise<void> {
  await prisma.transaction.delete({ where: { id } });
}

/** Transactions that still need an FX snapshot, for non-BRL accounts. */
export function findTransactionsWithoutSnapshot(userId: string) {
  return prisma.transaction.findMany({
    where: {
      fxSnapshots: { equals: Prisma.DbNull },
      account: { userId, currency: { not: "BRL" } },
    },
    select: {
      id: true,
      date: true,
      account: { select: { currency: true } },
    },
  });
}

/** Stores the same snapshot on several transactions at once. */
export async function setFxSnapshot(
  ids: readonly string[],
  fxSnapshots: FxSnapshots,
): Promise<number> {
  const { count } = await prisma.transaction.updateMany({
    where: { id: { in: [...ids] } },
    data: { fxSnapshots: fxSnapshots as unknown as Prisma.InputJsonValue },
  });
  return count;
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
  const groups = await prisma.transaction.groupBy({
    by: ["symbol", "instrumentType", "instrumentProvider", "type"],
    where: {
      account: { userId },
      type: { in: ["BUY", "SELL"] },
      instrumentProvider: provider,
    },
    _sum: { quantity: true },
    _min: { date: true },
    orderBy: { symbol: "asc" },
  });

  const instruments = new Map<string, TradedInstrument>();
  for (const group of groups) {
    const signed = (group._sum.quantity ?? 0) * (group.type === "BUY" ? 1 : -1);
    const date = group._min.date!;
    const existing = instruments.get(group.symbol);
    if (existing) {
      existing.quantity += signed;
      if (date < existing.firstTradeDate) existing.firstTradeDate = date;
    } else {
      instruments.set(group.symbol, {
        symbol: group.symbol,
        instrumentType: group.instrumentType as InstrumentType,
        instrumentProvider: group.instrumentProvider as ProviderId,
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
  const rows = await prisma.transaction.findMany({
    where: { account: { userId, currency: { not: "BRL" } } },
    distinct: ["accountId", "date", "type", "symbol"],
    select: {
      date: true,
      type: true,
      symbol: true,
      account: { select: { currency: true } },
    },
  });

  const datesByCurrency = new Map<string, Map<number, Date>>();
  for (const { date, type, symbol, account } of rows) {
    const dates = datesByCurrency.get(account.currency) ?? new Map();
    const rateDate = rateDateOf({
      type: type as TransactionType,
      symbol,
      date,
    });
    for (const needed of [date, rateDate]) dates.set(needed.getTime(), needed);
    datesByCurrency.set(account.currency, dates);
  }
  return new Map(
    [...datesByCurrency].map(([currency, dates]) => [
      currency,
      [...dates.values()],
    ]),
  );
}
