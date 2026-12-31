import { and, asc, eq, sql } from "drizzle-orm";
import { getDb } from "@/data/db";
import {
  accounts,
  createId,
  transactions,
  users,
  type AccountRecord,
} from "@/data/schema";
import type {
  CreateAccountInput,
  UpdateAccountInput,
} from "@/domain/account/account.schema";
import { defined } from "@/domain/required";

export type AccountWithTransactionCount = AccountRecord & {
  _count: { transactions: number };
};

export async function findAccounts(
  userId: string,
): Promise<AccountWithTransactionCount[]> {
  const rows = await getDb()
    .select({
      id: accounts.id,
      name: accounts.name,
      currency: accounts.currency,
      website: accounts.website,
      userId: accounts.userId,
      createdAt: accounts.createdAt,
      updatedAt: accounts.updatedAt,
      transactionCount: sql<number>`count(${transactions.id})`.mapWith(Number),
    })
    .from(accounts)
    .leftJoin(transactions, eq(transactions.accountId, accounts.id))
    .where(eq(accounts.userId, userId))
    .groupBy(accounts.id)
    .orderBy(asc(accounts.createdAt));

  return rows.map(({ transactionCount, ...account }) => ({
    ...account,
    _count: { transactions: transactionCount },
  }));
}

export async function findAccountById(
  id: string,
  userId: string,
): Promise<AccountRecord | null> {
  const [row] = await getDb()
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** Also creates the user on first use, so a new database needs no seeding. */
export async function createAccount(
  userId: string,
  data: CreateAccountInput,
): Promise<AccountRecord> {
  const db = getDb();
  const now = new Date();
  const [, inserted] = await db.batch([
    db
      .insert(users)
      .values({ id: userId, createdAt: now })
      .onConflictDoNothing({ target: users.id }),
    db
      .insert(accounts)
      .values({
        id: createId(),
        name: data.name,
        currency: data.currency,
        website: data.website ?? null,
        userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  ]);
  return defined(inserted[0], "the inserted account");
}

export async function updateAccount(
  id: string,
  userId: string,
  data: UpdateAccountInput,
): Promise<AccountRecord> {
  const values: {
    name?: string;
    currency?: string;
    website?: string | null;
    updatedAt: Date;
  } = {
    updatedAt: new Date(),
  };
  if (data.name !== undefined) values.name = data.name;
  if (data.currency !== undefined) values.currency = data.currency;
  if (data.website !== undefined) values.website = data.website;

  const [updated] = await getDb()
    .update(accounts)
    .set(values)
    .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
    .returning();
  if (!updated) {
    throw new Error(`Account not found: ${id}`);
  }
  return updated;
}

export async function deleteAccount(
  id: string,
  userId: string,
): Promise<AccountRecord> {
  const [deleted] = await getDb()
    .delete(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
    .returning();
  if (!deleted) {
    throw new Error(`Account not found: ${id}`);
  }
  return deleted;
}
