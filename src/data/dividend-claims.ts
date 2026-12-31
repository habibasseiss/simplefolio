/** Idempotency claims of imported dividend payouts. */
import { and, eq, type SQL } from "drizzle-orm";
import { execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import { accounts, dividendImportEvents, transactions } from "@/data/schema";
import {
  toTransactionInsertRecord,
  transactionInsertQueries,
  type NewTransaction,
} from "@/data/transaction-inserts";
import type { DividendImportClaim } from "@/domain/portfolio/dividends";
import { defined } from "@/domain/required";

export type { DividendImportClaim };

/** The claim columns, shared by every read of them. */
const claimSelect = {
  eventKey: dividendImportEvents.eventKey,
  provider: dividendImportEvents.provider,
  accountId: dividendImportEvents.accountId,
  symbol: dividendImportEvents.symbol,
  exDate: dividendImportEvents.exDate,
} as const;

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
      ...claimSelect,
      transactionId: dividendImportEvents.dividendTransactionId,
    })
    .from(dividendImportEvents)
    .innerJoin(accounts, eq(dividendImportEvents.accountId, accounts.id))
    .where(and(...conditions));

  return new Map(
    rows.map(({ transactionId, ...claim }) => [transactionId, claim]),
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
  const payoutRecord = defined(
    preparedRows.find((row) => row.type === "DIVIDEND") ?? preparedRows[0],
  );

  const txQueries = transactionInsertQueries(db, preparedRows);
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

    if (await isSameClaim(db, eventKey, payoutRecord)) return false;

    throw error;
  }
}

/** Whether the stored claim of `eventKey` is for this very payout. */
async function isSameClaim(
  db: ReturnType<typeof getDb>,
  eventKey: string,
  payout: ReturnType<typeof toTransactionInsertRecord>,
): Promise<boolean> {
  const [existing] = await db
    .select(claimSelect)
    .from(dividendImportEvents)
    .innerJoin(
      transactions,
      eq(transactions.id, dividendImportEvents.dividendTransactionId),
    )
    .where(eq(dividendImportEvents.eventKey, eventKey))
    .limit(1);

  return (
    existing !== undefined &&
    existing.eventKey === eventKey &&
    existing.provider === payout.instrumentProvider &&
    existing.accountId === payout.accountId &&
    existing.symbol === payout.symbol &&
    existing.exDate.getTime() === payout.date.getTime()
  );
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
