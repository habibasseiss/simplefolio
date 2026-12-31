import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type * as AccountsFacade from "@/data/accounts";
import { chunkForSql, D1_MAX_BOUND_PARAMETERS } from "@/data/batch";
import {
  createAccount,
  deleteAccount,
  findAccountById,
  findAccounts,
  updateAccount,
} from "@/data/accounts";
import {
  findRefundableSymbols,
  findSymbol,
  findSymbolNames,
  saveSymbol,
  saveWithholdingRefundable,
  type SymbolInput,
} from "@/data/symbols";
import {
  findForeignRateDates,
  findTradedInstruments,
  findTransactionById,
  findTransactions,
  findTransactionsWithoutSnapshot,
  type TradedInstrument,
  type TransactionFilter,
  type TransactionRow,
} from "@/data/transactions";
import { setTestDbResolver, type Database } from "@/data/db";
import {
  accounts,
  transactions,
  users,
  type NewTransactionRecord,
} from "@/data/schema";
import type * as SymbolsFacade from "@/data/symbols";
import type * as TransactionsFacade from "@/data/transactions";
import type {
  CreateAccountInput,
  UpdateAccountInput,
} from "@/domain/account/account.schema";
import { toIsoDate } from "@/domain/dates";
import type { InstrumentType, ProviderId } from "@/domain/instrument";
import {
  computeChart,
  computeContributionChart,
} from "@/domain/portfolio/chart";
import { buildHoldings } from "@/domain/portfolio/holdings";
import {
  averageCost,
  buildPositions,
  sortLedger,
} from "@/domain/portfolio/position";
import { summarizePortfolio } from "@/domain/portfolio/summary";
import { buildTaxReport } from "@/domain/tax/tax-report";
import { serializeTransactions } from "@/domain/transaction/csv";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { createLocalD1, type LocalD1Handle } from "./setup";
import { defined } from "../../src/domain/required";

type AssertExact<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

// Independent, non-circular repository contract definitions anchored to domain types.
type ExpectedAccount = {
  id: string;
  name: string;
  currency: string;
  website: string | null;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
};

type ExpectedAccountWithCount = ExpectedAccount & {
  _count: { transactions: number };
};

type ExpectedSymbolInput = {
  ticker: string;
  name: string | null;
  exchange: string | null;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
};

type ExpectedSymbol = {
  ticker: string;
  name: string | null;
  exchange: string | null;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
  withholdingRefundable: boolean;
};

type ExpectedTransactionRow = {
  id: string;
  type: TransactionType;
  symbol: string;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
  date: Date;
  quantity: number;
  unitPrice: number;
  fee: number;
  purchaseRate: number | null;
  nraTax: number | null;
  notes: string | null;
  fxSnapshots: FxSnapshots | null;
  reinvestDividends: boolean;
  isDrip: boolean;
  accountId: string;
  createdAt: Date;
  updatedAt: Date;
  account: { id: string; name: string; currency: string };
};

type ExpectedTradedInstrument = {
  symbol: string;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
  quantity: number;
  firstTradeDate: Date;
};

type ExpectedTransactionWithoutSnapshot = {
  id: string;
  date: Date;
  account: { currency: string };
};

// Compile-time contract checks verifying the switched facades against explicit
// domain-anchored contracts (never circularly comparing a facade to itself).
type ContractChecks = {
  findAccounts: AssertExact<
    Awaited<ReturnType<typeof AccountsFacade.findAccounts>>,
    ExpectedAccountWithCount[]
  >;
  findAccountsParams: AssertExact<
    Parameters<typeof AccountsFacade.findAccounts>,
    [string]
  >;
  findAccountById: AssertExact<
    Awaited<ReturnType<typeof AccountsFacade.findAccountById>>,
    ExpectedAccount | null
  >;
  findAccountByIdParams: AssertExact<
    Parameters<typeof AccountsFacade.findAccountById>,
    [string, string]
  >;
  createAccount: AssertExact<
    Awaited<ReturnType<typeof AccountsFacade.createAccount>>,
    ExpectedAccount
  >;
  createAccountParams: AssertExact<
    Parameters<typeof AccountsFacade.createAccount>,
    [string, CreateAccountInput]
  >;
  updateAccount: AssertExact<
    Awaited<ReturnType<typeof AccountsFacade.updateAccount>>,
    ExpectedAccount
  >;
  updateAccountParams: AssertExact<
    Parameters<typeof AccountsFacade.updateAccount>,
    [string, string, UpdateAccountInput]
  >;
  deleteAccount: AssertExact<
    Awaited<ReturnType<typeof AccountsFacade.deleteAccount>>,
    ExpectedAccount
  >;
  deleteAccountParams: AssertExact<
    Parameters<typeof AccountsFacade.deleteAccount>,
    [string, string]
  >;
  SymbolInput: AssertExact<SymbolsFacade.SymbolInput, ExpectedSymbolInput>;
  saveSymbol: AssertExact<
    Awaited<ReturnType<typeof SymbolsFacade.saveSymbol>>,
    void
  >;
  saveSymbolParams: AssertExact<
    Parameters<typeof SymbolsFacade.saveSymbol>,
    [ExpectedSymbolInput]
  >;
  findSymbolExact: AssertExact<
    Awaited<ReturnType<typeof SymbolsFacade.findSymbol>>,
    ExpectedSymbol | null
  >;
  findSymbolParams: AssertExact<
    Parameters<typeof SymbolsFacade.findSymbol>,
    [string]
  >;
  findSymbolNames: AssertExact<
    Awaited<ReturnType<typeof SymbolsFacade.findSymbolNames>>,
    Map<string, string | null>
  >;
  findSymbolNamesParams: AssertExact<
    Parameters<typeof SymbolsFacade.findSymbolNames>,
    [readonly string[]]
  >;
  findRefundableSymbols: AssertExact<
    Awaited<ReturnType<typeof SymbolsFacade.findRefundableSymbols>>,
    Set<string>
  >;
  findRefundableSymbolsParams: AssertExact<
    Parameters<typeof SymbolsFacade.findRefundableSymbols>,
    []
  >;
  saveWithholdingRefundable: AssertExact<
    Awaited<ReturnType<typeof SymbolsFacade.saveWithholdingRefundable>>,
    void
  >;
  saveWithholdingRefundableParams: AssertExact<
    Parameters<typeof SymbolsFacade.saveWithholdingRefundable>,
    [string, boolean]
  >;
  TransactionRow: AssertExact<
    TransactionsFacade.TransactionRow,
    ExpectedTransactionRow
  >;
  TransactionRowSequence: AssertExact<
    TransactionsFacade.TransactionRow["sequence"],
    number | undefined
  >;
  TradedInstrument: AssertExact<
    TransactionsFacade.TradedInstrument,
    ExpectedTradedInstrument
  >;
  findTransactions: AssertExact<
    Awaited<ReturnType<typeof TransactionsFacade.findTransactions>>,
    ExpectedTransactionRow[]
  >;
  findTransactionsParams: AssertExact<
    Parameters<typeof TransactionsFacade.findTransactions>,
    [string, TransactionFilter?]
  >;
  findTransactionById: AssertExact<
    Awaited<ReturnType<typeof TransactionsFacade.findTransactionById>>,
    ExpectedTransactionRow | null
  >;
  findTransactionByIdParams: AssertExact<
    Parameters<typeof TransactionsFacade.findTransactionById>,
    [string, string]
  >;
  findTransactionsWithoutSnapshot: AssertExact<
    Awaited<
      ReturnType<typeof TransactionsFacade.findTransactionsWithoutSnapshot>
    >,
    ExpectedTransactionWithoutSnapshot[]
  >;
  findTransactionsWithoutSnapshotParams: AssertExact<
    Parameters<typeof TransactionsFacade.findTransactionsWithoutSnapshot>,
    [string]
  >;
  findTradedInstruments: AssertExact<
    Awaited<ReturnType<typeof TransactionsFacade.findTradedInstruments>>,
    ExpectedTradedInstrument[]
  >;
  findTradedInstrumentsParams: AssertExact<
    Parameters<typeof TransactionsFacade.findTradedInstruments>,
    [string, ProviderId?]
  >;
  findForeignRateDates: AssertExact<
    Awaited<ReturnType<typeof TransactionsFacade.findForeignRateDates>>,
    Map<string, Date[]>
  >;
  findForeignRateDatesParams: AssertExact<
    Parameters<typeof TransactionsFacade.findForeignRateDates>,
    [string]
  >;
  DirectReexportsMatch: AssertExact<
    [SymbolInput, TransactionRow, TradedInstrument],
    [ExpectedSymbolInput, ExpectedTransactionRow, ExpectedTradedInstrument]
  >;
};

type AllTrue<T extends Record<string, true>> = T;
type _VerifyAllContractsPass = AllTrue<ContractChecks>;

// Compile-time self-test: proves a single mismatch inside AllTrue independently fails tsc.
// @ts-expect-error -- single mismatch must fail AllTrue independently
type _RejectSingleMismatch = AllTrue<{
  ok: AssertExact<string, string>;
  bad: AssertExact<string, number>;
}>;
type _UseRejectSingleMismatch = _RejectSingleMismatch;
void (0 as unknown as _UseRejectSingleMismatch);

const _contractChecks: _VerifyAllContractsPass = {
  findAccounts: true,
  findAccountsParams: true,
  findAccountById: true,
  findAccountByIdParams: true,
  createAccount: true,
  createAccountParams: true,
  updateAccount: true,
  updateAccountParams: true,
  deleteAccount: true,
  deleteAccountParams: true,
  SymbolInput: true,
  saveSymbol: true,
  saveSymbolParams: true,
  findSymbolExact: true,
  findSymbolParams: true,
  findSymbolNames: true,
  findSymbolNamesParams: true,
  findRefundableSymbols: true,
  findRefundableSymbolsParams: true,
  saveWithholdingRefundable: true,
  saveWithholdingRefundableParams: true,
  TransactionRow: true,
  TransactionRowSequence: true,
  TradedInstrument: true,
  findTransactions: true,
  findTransactionsParams: true,
  findTransactionById: true,
  findTransactionByIdParams: true,
  findTransactionsWithoutSnapshot: true,
  findTransactionsWithoutSnapshotParams: true,
  findTradedInstruments: true,
  findTradedInstrumentsParams: true,
  findForeignRateDates: true,
  findForeignRateDatesParams: true,
  DirectReexportsMatch: true,
};
void _contractChecks;

const handles: LocalD1Handle[] = [];

async function openLocalD1(
  options: Parameters<typeof createLocalD1>[0] = {},
): Promise<LocalD1Handle> {
  const handle = await createLocalD1(options);
  handles.push(handle);
  return handle;
}

interface RecordedStatement {
  sql: string;
  paramCount: number;
  changedDb: boolean;
  changes: number;
}

const WRITE_SQL_PATTERN =
  /^\s*(?:insert|update|delete|replace|create|alter|drop|vacuum|reindex|attach|detach|pragma)\b/i;

/**
 * Wraps a real D1Database binding to record every SQL statement, bound
 * parameter count, and D1 change metadata without altering behavior.
 */
function instrumentD1Binding(binding: D1Database) {
  const recorded: RecordedStatement[] = [];
  const statementInfo = new WeakMap<
    D1PreparedStatement,
    { sql: string; paramCount: number }
  >();

  function trackResult(
    sql: string,
    paramCount: number,
    result: unknown,
  ): void {
    const meta =
      result && typeof result === "object" && "meta" in result
        ? (result as { meta?: { changed_db?: boolean; changes?: number } }).meta
        : undefined;
    recorded.push({
      sql,
      paramCount,
      changedDb: Boolean(meta?.changed_db),
      changes: meta?.changes ?? 0,
    });
  }

  function wrapStatement(
    stmt: D1PreparedStatement,
    sql: string,
    paramCount: number,
  ): D1PreparedStatement {
    statementInfo.set(stmt, { sql, paramCount });
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => {
            const bound = target.bind(...values);
            return wrapStatement(bound, sql, values.length);
          };
        }
        if (
          prop === "all" ||
          prop === "first" ||
          prop === "run" ||
          prop === "raw"
        ) {
          return async (...args: unknown[]) => {
            const method = Reflect.get(target, prop, target) as (
              ...callArgs: unknown[]
            ) => Promise<unknown>;
            const result = await method.apply(target, args);
            trackResult(sql, paramCount, result);
            return result;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  // Keep raw statement reference so binding.batch receives real D1PreparedStatements.
  const proxyToRaw = new WeakMap<object, D1PreparedStatement>();

  function wrapStatementWithRaw(
    stmt: D1PreparedStatement,
    sql: string,
    paramCount: number,
  ): D1PreparedStatement {
    const wrapped = wrapStatement(stmt, sql, paramCount);
    proxyToRaw.set(wrapped, stmt);
    return new Proxy(wrapped, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => {
            const bound = stmt.bind(...values);
            return wrapStatementWithRaw(bound, sql, values.length);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  const spyBinding = new Proxy(binding, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          return wrapStatementWithRaw(stmt, sql, 0);
        };
      }
      if (prop === "batch") {
        return async <T = unknown>(statements: D1PreparedStatement[]) => {
          const rawStatements = statements.map(
            (stmt) => proxyToRaw.get(stmt) ?? stmt,
          );
          const results = await target.batch<T>(rawStatements);
          rawStatements.forEach((rawStmt, index) => {
            const info = statementInfo.get(rawStmt) ?? {
              sql: "<unknown>",
              paramCount: 0,
            };
            trackResult(info.sql, info.paramCount, results[index]);
          });
          return results;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    binding: spyBinding,
    recorded,
    reset() {
      recorded.length = 0;
    },
  };
}

const TRANSACTION_COLUMNS = 19;

async function insertTransactions(
  db: Database,
  rows: readonly NewTransactionRecord[],
): Promise<void> {
  for (const chunk of chunkForSql(rows, TRANSACTION_COLUMNS)) {
    await db.insert(transactions).values(chunk);
  }
}

/** A `findTransactions` row: public columns plus its recorded-order rank. */
function assertRankedTransactionShape(row: TransactionRow): void {
  expect(row.sequence).toEqual(expect.any(Number));
  assertAccountShape(row);
}

/** A single row, as a form reads it: no rank at all. */
function assertPublicTransactionShape(row: TransactionRow): void {
  expect(Object.keys(row)).not.toContain("sequence");
  expect(JSON.stringify(row)).not.toContain('"sequence"');
  assertAccountShape(row);
}

function assertAccountShape(row: TransactionRow): void {
  expect(Object.getOwnPropertySymbols(row)).toEqual([]);
  expect(row.account).toEqual({
    id: expect.any(String),
    name: expect.any(String),
    currency: expect.any(String),
  });
}

afterEach(async () => {
  setTestDbResolver(null);
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.dispose();
  }
});

describe("D1 accounts, symbols and transaction reads", () => {
  it("scopes joins, filters and mutations to the owner", async () => {
    // Fresh migrated DB with NO seed: first-use createAccount must create the owner row.
    const { db } = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: true,
    });

    expect(await db.select().from(users)).toEqual([]);

    const ownerAUsd = await createAccount("user-a", {
      name: "IBKR USD",
      currency: "USD",
      website: "https://ibkr.example.com",
    });
    const usersAfterFirst = await db.select().from(users);
    expect(usersAfterFirst).toHaveLength(1);
    expect(usersAfterFirst[0]?.id).toBe("user-a");
    expect(usersAfterFirst[0]?.name).toBe("Default User");
    const ownerACreatedAt = usersAfterFirst[0]?.createdAt;

    // Second account for user-a reuses existing owner row without altering name or createdAt.
    await db
      .update(users)
      .set({ name: "Custom Owner A" })
      .where(eq(users.id, "user-a"));
    const ownerABrl = await createAccount("user-a", {
      name: "BTG BRL",
      currency: "BRL",
    });
    expect(ownerABrl.website).toBeNull();
    const [ownerARowAfterSecond] = await db
      .select()
      .from(users)
      .where(eq(users.id, "user-a"));
    expect(ownerARowAfterSecond?.name).toBe("Custom Owner A");
    expect(ownerARowAfterSecond?.createdAt.getTime()).toBe(
      ownerACreatedAt?.getTime(),
    );

    // Third account for user-a (another USD account for duplicate-symbol cross-account checks)
    const ownerAUsd2 = await createAccount("user-a", {
      name: "Schwab USD",
      currency: "USD",
      website: "",
    });
    expect(ownerAUsd2.website).toBe("");

    // Ensure distinct createdAt ordering for findAccounts
    await db
      .update(accounts)
      .set({ createdAt: new Date("2024-01-01T00:00:00.000Z") })
      .where(eq(accounts.id, ownerAUsd.id));
    await db
      .update(accounts)
      .set({ createdAt: new Date("2024-01-02T00:00:00.000Z") })
      .where(eq(accounts.id, ownerABrl.id));
    await db
      .update(accounts)
      .set({ createdAt: new Date("2024-01-03T00:00:00.000Z") })
      .where(eq(accounts.id, ownerAUsd2.id));

    // Create second user via first-use createAccount.
    const ownerBUsd = await createAccount("user-b", {
      name: "User B USD",
      currency: "USD",
      website: "https://user-b.example.com",
    });

    const allUsers = await db.select().from(users);
    expect(allUsers.map((u) => u.id).sort()).toEqual(["user-a", "user-b"]);
    expect(
      allUsers.find((u) => u.id === "user-a")?.createdAt.getTime(),
    ).toBe(ownerACreatedAt?.getTime());

    // Seed transactions across user-a (duplicate AAPL across 2 accounts, TESOURO bond in BRL,
    // dividend-only KO, closed position MSFT) and user-b (same symbol AAPL).
    const snapshot: FxSnapshots = {
      "USD/BRL": { source: "PTAX", buy: 5.5, sell: 5.51 },
    };

    await insertTransactions(db, [
      {
        id: "tx-a-aapl-1",
        type: "BUY",
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-10T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 200,
        fee: 1,
        fxSnapshots: snapshot,
        accountId: ownerAUsd.id,
        createdAt: new Date("2025-01-10T10:00:00.000Z"),
        updatedAt: new Date("2025-01-10T10:00:00.000Z"),
      },
      {
        id: "tx-a-aapl-2",
        type: "BUY",
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-05T00:00:00.000Z"),
        quantity: 4,
        unitPrice: 190,
        fee: 0,
        fxSnapshots: null,
        accountId: ownerAUsd2.id,
        createdAt: new Date("2025-01-05T10:00:00.000Z"),
        updatedAt: new Date("2025-01-05T10:00:00.000Z"),
      },
      {
        id: "tx-a-aapl-sell",
        type: "SELL",
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-02-01T00:00:00.000Z"),
        quantity: 3,
        unitPrice: 220,
        fee: 1,
        fxSnapshots: null,
        accountId: ownerAUsd.id,
        createdAt: new Date("2025-02-01T10:00:00.000Z"),
        updatedAt: new Date("2025-02-01T10:00:00.000Z"),
      },
      {
        id: "tx-a-ko-div",
        type: "DIVIDEND",
        symbol: "KO",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-01T00:00:00.000Z"),
        quantity: 5,
        unitPrice: 0.5,
        fee: 0,
        nraTax: 0.3,
        fxSnapshots: snapshot,
        accountId: ownerAUsd.id,
        createdAt: new Date("2025-01-01T10:00:00.000Z"),
        updatedAt: new Date("2025-01-01T10:00:00.000Z"),
      },
      {
        id: "tx-a-msft-buy",
        type: "BUY",
        symbol: "MSFT",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-12T00:00:00.000Z"),
        quantity: 2,
        unitPrice: 400,
        fee: 0,
        fxSnapshots: snapshot,
        accountId: ownerAUsd.id,
        createdAt: new Date("2025-01-12T10:00:00.000Z"),
        updatedAt: new Date("2025-01-12T10:00:00.000Z"),
      },
      {
        id: "tx-a-msft-sell",
        type: "SELL",
        symbol: "MSFT",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-15T00:00:00.000Z"),
        quantity: 2,
        unitPrice: 410,
        fee: 0,
        fxSnapshots: snapshot,
        accountId: ownerAUsd.id,
        createdAt: new Date("2025-01-15T10:00:00.000Z"),
        updatedAt: new Date("2025-01-15T10:00:00.000Z"),
      },
      {
        id: "tx-a-bond",
        type: "BUY",
        symbol: "TESOURO_IPCA_2035",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
        date: new Date("2025-01-20T00:00:00.000Z"),
        quantity: 1.5,
        unitPrice: 2500,
        fee: 0,
        purchaseRate: 6.25,
        fxSnapshots: null,
        accountId: ownerABrl.id,
        createdAt: new Date("2025-01-20T10:00:00.000Z"),
        updatedAt: new Date("2025-01-20T10:00:00.000Z"),
      },
      {
        id: "tx-b-aapl",
        type: "BUY",
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2024-06-01T00:00:00.000Z"),
        quantity: 99,
        unitPrice: 150,
        fee: 0,
        fxSnapshots: null,
        accountId: ownerBUsd.id,
        createdAt: new Date("2024-06-01T10:00:00.000Z"),
        updatedAt: new Date("2024-06-01T10:00:00.000Z"),
      },
    ]);

    // Account with zero transactions to verify _count.transactions === 0
    const ownerAEmpty = await createAccount("user-a", {
      name: "Empty EUR",
      currency: "EUR",
    });
    await db
      .update(accounts)
      .set({ createdAt: new Date("2024-01-04T00:00:00.000Z") })
      .where(eq(accounts.id, ownerAEmpty.id));

    // findAccounts: scoped, ordered by createdAt asc, accurate _count
    const userAAccounts = await findAccounts("user-a");
    expect(
      userAAccounts.map((a) => ({
        id: a.id,
        name: a.name,
        currency: a.currency,
        website: a.website,
        count: a._count.transactions,
      })),
    ).toEqual([
      {
        id: ownerAUsd.id,
        name: "IBKR USD",
        currency: "USD",
        website: "https://ibkr.example.com",
        count: 5,
      },
      {
        id: ownerABrl.id,
        name: "BTG BRL",
        currency: "BRL",
        website: null,
        count: 1,
      },
      {
        id: ownerAUsd2.id,
        name: "Schwab USD",
        currency: "USD",
        website: "",
        count: 1,
      },
      {
        id: ownerAEmpty.id,
        name: "Empty EUR",
        currency: "EUR",
        website: null,
        count: 0,
      },
    ]);

    const userBAccounts = await findAccounts("user-b");
    expect(userBAccounts).toHaveLength(1);
    expect(userBAccounts[0]?._count.transactions).toBe(1);

    // findAccountById scoping
    expect((await findAccountById(ownerAUsd.id, "user-a"))?.name).toBe(
      "IBKR USD",
    );
    expect(await findAccountById(ownerAUsd.id, "user-b")).toBeNull();
    expect(await findAccountById(ownerBUsd.id, "user-a")).toBeNull();
    expect(await findAccountById("missing-id", "user-a")).toBeNull();

    // findTransactions scoping + filters (empty, accountId, accountCurrency, symbol, inclusive until)
    const allA = await findTransactions("user-a");
    expect(allA).toHaveLength(7);
    for (const row of allA) assertRankedTransactionShape(row);
    expect(allA.some((tx) => tx.id === "tx-b-aapl")).toBe(false);

    const allAWithEmptyFilter = await findTransactions("user-a", {});
    expect(allAWithEmptyFilter.map((tx) => tx.id)).toEqual(
      allA.map((tx) => tx.id),
    );

    // Filtering user-a by user-b's accountId returns empty
    expect(
      await findTransactions("user-a", { accountId: ownerBUsd.id }),
    ).toEqual([]);

    // Filter by accountId
    const onlyUsd2 = await findTransactions("user-a", {
      accountId: ownerAUsd2.id,
    });
    expect(onlyUsd2.map((tx) => tx.id)).toEqual(["tx-a-aapl-2"]);
    expect(onlyUsd2[0]?.account).toEqual({
      id: ownerAUsd2.id,
      name: "Schwab USD",
      currency: "USD",
    });

    // Filter by accountCurrency
    const brlOnly = await findTransactions("user-a", {
      accountCurrency: "BRL",
    });
    expect(brlOnly.map((tx) => tx.id)).toEqual(["tx-a-bond"]);
    expect(brlOnly[0]?.purchaseRate).toBe(6.25);

    // Filter by symbol across duplicate accounts (excludes user-b's AAPL)
    const aaplA = await findTransactions("user-a", { symbol: "AAPL" });
    expect(aaplA.map((tx) => tx.id)).toEqual([
      "tx-a-aapl-sell",
      "tx-a-aapl-1",
      "tx-a-aapl-2",
    ]);

    // Filter by inclusive until date
    const untilJan10 = await findTransactions("user-a", {
      until: new Date("2025-01-10T00:00:00.000Z"),
    });
    expect(untilJan10.map((tx) => tx.id)).toEqual([
      "tx-a-aapl-1",
      "tx-a-aapl-2",
      "tx-a-ko-div",
    ]);

    // Combined filters
    const combined = await findTransactions("user-a", {
      accountId: ownerAUsd.id,
      accountCurrency: "USD",
      symbol: "AAPL",
      until: new Date("2025-01-10T00:00:00.000Z"),
    });
    expect(combined.map((tx) => tx.id)).toEqual(["tx-a-aapl-1"]);

    // findTransactionById scoping & shape
    const foundOwn = await findTransactionById("tx-a-aapl-1", "user-a");
    expect(foundOwn).not.toBeNull();
    assertPublicTransactionShape(foundOwn!);
    expect(foundOwn!.fxSnapshots).toEqual(snapshot);
    expect(await findTransactionById("tx-a-aapl-1", "user-b")).toBeNull();
    expect(await findTransactionById("tx-b-aapl", "user-a")).toBeNull();
    expect(await findTransactionById("nonexistent", "user-a")).toBeNull();

    // findTransactionsWithoutSnapshot: non-BRL + SQL NULL fxSnapshots + owner scoped
    const missingSnapsA = await findTransactionsWithoutSnapshot("user-a");
    expect(
      missingSnapsA
        .map((r) => ({
          id: r.id,
          date: toIsoDate(r.date),
          currency: r.account.currency,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: "tx-a-aapl-2", date: "2025-01-05", currency: "USD" },
      { id: "tx-a-aapl-sell", date: "2025-02-01", currency: "USD" },
    ]);
    const missingSnapsB = await findTransactionsWithoutSnapshot("user-b");
    expect(missingSnapsB.map((r) => r.id)).toEqual(["tx-b-aapl"]);

    // findTradedInstruments: combines duplicate symbols across user-a accounts,
    // ignores user-b, ignores DIVIDEND-only KO, preserves closed MSFT, filters provider.
    const tradedAllA = await findTradedInstruments("user-a");
    expect(tradedAllA).toEqual([
      {
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        quantity: 11, // 10 + 4 - 3
        firstTradeDate: new Date("2025-01-05T00:00:00.000Z"),
      },
      {
        symbol: "MSFT",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        quantity: 0, // closed position still returned
        firstTradeDate: new Date("2025-01-12T00:00:00.000Z"),
      },
      {
        symbol: "TESOURO_IPCA_2035",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
        quantity: 1.5,
        firstTradeDate: new Date("2025-01-20T00:00:00.000Z"),
      },
    ]);
    expect(await findTradedInstruments("user-a", "TESOURO")).toEqual([
      {
        symbol: "TESOURO_IPCA_2035",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
        quantity: 1.5,
        firstTradeDate: new Date("2025-01-20T00:00:00.000Z"),
      },
    ]);
    expect(await findTradedInstruments("user-b")).toEqual([
      {
        symbol: "AAPL",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        quantity: 99,
        firstTradeDate: new Date("2024-06-01T00:00:00.000Z"),
      },
    ]);

    // Scoped updateAccount: partial update and empty {} preserve untouched fields; cross-owner & missing throw
    const updatedA = await updateAccount(ownerAUsd.id, "user-a", {
      name: "IBKR Renamed",
    });
    expect(updatedA.name).toBe("IBKR Renamed");
    expect(updatedA.currency).toBe("USD");
    expect(updatedA.website).toBe("https://ibkr.example.com");

    const noOpUpdatedA = await updateAccount(ownerAUsd.id, "user-a", {});
    expect(noOpUpdatedA.name).toBe("IBKR Renamed");
    expect(noOpUpdatedA.currency).toBe("USD");
    expect(noOpUpdatedA.website).toBe("https://ibkr.example.com");

    await expect(
      updateAccount(ownerBUsd.id, "user-a", { name: "Hijacked" }),
    ).rejects.toThrow(/account not found/i);
    await expect(
      updateAccount("nonexistent-account", "user-a", { name: "Missing" }),
    ).rejects.toThrow(/account not found/i);
    // Confirm user-b's account was not modified
    expect((await findAccountById(ownerBUsd.id, "user-b"))?.name).toBe(
      "User B USD",
    );

    // Scoped deleteAccount: cross-owner & missing throw without deleting; owner delete cascades
    await expect(deleteAccount(ownerBUsd.id, "user-a")).rejects.toThrow(
      /account not found/i,
    );
    await expect(deleteAccount("nonexistent-account", "user-a")).rejects.toThrow(
      /account not found/i,
    );
    expect(await findAccountById(ownerBUsd.id, "user-b")).not.toBeNull();
    expect(await findTransactionById("tx-b-aapl", "user-b")).not.toBeNull();

    const deletedA = await deleteAccount(ownerAUsd2.id, "user-a");
    expect(deletedA.id).toBe(ownerAUsd2.id);
    expect(await findAccountById(ownerAUsd2.id, "user-a")).toBeNull();
    expect(await findTransactionById("tx-a-aapl-2", "user-a")).toBeNull();
  });

  it("preserves same-day order and settlement dates", async () => {
    const { db } = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: true,
    });

    const usdAcc = await createAccount("owner", {
      name: "US Margin",
      currency: "USD",
    });
    const eurAcc = await createAccount("owner", {
      name: "EU Broker",
      currency: "EUR",
    });
    const brlAcc = await createAccount("owner", {
      name: "BR Broker",
      currency: "BRL",
    });

    const sameDay = new Date("2025-08-01T00:00:00.000Z"); // Friday
    const sameCreatedAt = new Date("2025-08-01T14:00:00.000Z");
    const laterCreatedAt = new Date("2025-08-01T15:00:00.000Z");

    // Insert transactions with explicit backfilled sequence & identical timestamps
    await insertTransactions(db, [
      {
        sequence: 10,
        id: "tx-tie-1-buy",
        type: "BUY",
        symbol: "VT",
        date: sameDay,
        quantity: 10,
        unitPrice: 100,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
      {
        sequence: 20,
        id: "tx-tie-2-buy",
        type: "BUY",
        symbol: "VT",
        date: sameDay,
        quantity: 10,
        unitPrice: 120,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
      {
        sequence: 30,
        id: "tx-tie-3-sell",
        type: "SELL",
        symbol: "VT",
        date: sameDay,
        quantity: 5,
        unitPrice: 130,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
      {
        sequence: 40,
        id: "tx-same-day-later-created",
        type: "BUY",
        symbol: "VT",
        date: sameDay,
        quantity: 2,
        unitPrice: 125,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: laterCreatedAt,
        updatedAt: laterCreatedAt,
      },
      // Sale recorded BEFORE same-day covering buy (different createdAt)
      {
        sequence: 50,
        id: "tx-cover-sell",
        type: "SELL",
        symbol: "QQQ",
        date: new Date("2025-08-04T00:00:00.000Z"),
        quantity: 4,
        unitPrice: 500,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: new Date("2025-08-04T09:00:00.000Z"),
        updatedAt: new Date("2025-08-04T09:00:00.000Z"),
      },
      {
        sequence: 60,
        id: "tx-cover-buy",
        type: "BUY",
        symbol: "QQQ",
        date: new Date("2025-08-04T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 480,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: new Date("2025-08-04T11:00:00.000Z"),
        updatedAt: new Date("2025-08-04T11:00:00.000Z"),
      },
      // Non-US sale on Friday 2025-08-01 -> T+2 settles Tuesday 2025-08-05
      {
        sequence: 70,
        id: "tx-eu-sell",
        type: "SELL",
        symbol: "VWCE.DE",
        date: sameDay,
        quantity: 3,
        unitPrice: 125,
        fee: 0,
        accountId: eurAcc.id,
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
      // Year-end US sale on Wednesday 2025-12-31 -> T+1 skipping Jan 1 settles 2026-01-02
      {
        sequence: 80,
        id: "tx-dec-sell",
        type: "SELL",
        symbol: "VT",
        date: new Date("2025-12-31T00:00:00.000Z"),
        quantity: 1,
        unitPrice: 140,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: new Date("2025-12-31T16:00:00.000Z"),
        updatedAt: new Date("2025-12-31T16:00:00.000Z"),
      },
      // Pre-T+1 US sale on Friday 2024-05-24 (before Memorial Day Mon 2024-05-27) -> T+2 settles Wed 2024-05-29
      {
        sequence: 90,
        id: "tx-pre-t1-sell",
        type: "SELL",
        symbol: "VTI",
        date: new Date("2024-05-24T00:00:00.000Z"),
        quantity: 1,
        unitPrice: 260,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: new Date("2024-05-24T16:00:00.000Z"),
        updatedAt: new Date("2024-05-24T16:00:00.000Z"),
      },
      // BRL sale must be excluded from findForeignRateDates
      {
        sequence: 100,
        id: "tx-brl-sell",
        type: "SELL",
        symbol: "PETR4.SA",
        date: new Date("2025-08-01T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 38,
        fee: 0,
        accountId: brlAcc.id,
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
    ]);

    // Verify newest-first ordering: date DESC, createdAt DESC, sequence DESC
    const vtRows = await findTransactions("owner", { symbol: "VT" });
    expect(vtRows.map((tx) => tx.id)).toEqual([
      "tx-dec-sell",
      "tx-same-day-later-created",
      "tx-tie-3-sell",
      "tx-tie-2-buy",
      "tx-tie-1-buy",
    ]);
    for (const row of vtRows) assertRankedTransactionShape(row);

    // Verify domain position calculations work on rows returned by findTransactions
    const qqqRows = await findTransactions("owner", { symbol: "QQQ" });
    const sortedQqq = sortLedger(qqqRows);
    expect(sortedQqq.map((tx) => tx.id)).toEqual([
      "tx-cover-buy",
      "tx-cover-sell",
    ]);
    const qqqPos = buildPositions(qqqRows, () => 1).get("QQQ")!;
    expect(qqqPos.shares).toBe(6);
    expect(averageCost(qqqPos)).toBeCloseTo(480, 6);

    const vtSameDayRows = vtRows.filter((tx) => tx.id !== "tx-dec-sell");
    const vtPos = buildPositions(vtSameDayRows, () => 1).get("VT")!;
    // Two ties BUYs (10@100 + 10@120 = 20@110) -> SELL 5@110 avg leaves 15@110 -> later BUY 2@125 => 17 shares, cost 1900
    expect(vtPos.shares).toBe(17);
    expect(vtPos.cost).toBeCloseTo(1900, 6);

    // Verify auto-assigned AUTOINCREMENT sequence also breaks identical (date, createdAt) ties deterministically
    const autoDay = new Date("2025-09-15T00:00:00.000Z");
    const autoCreated = new Date("2025-09-15T12:00:00.000Z");
    await db.insert(transactions).values({
      id: "tx-auto-seq-1",
      type: "BUY",
      symbol: "BND",
      date: autoDay,
      quantity: 5,
      unitPrice: 72,
      accountId: usdAcc.id,
      createdAt: autoCreated,
      updatedAt: autoCreated,
    });
    await db.insert(transactions).values({
      id: "tx-auto-seq-2",
      type: "BUY",
      symbol: "BND",
      date: autoDay,
      quantity: 3,
      unitPrice: 73,
      accountId: usdAcc.id,
      createdAt: autoCreated,
      updatedAt: autoCreated,
    });
    const bndRows = await findTransactions("owner", { symbol: "BND" });
    expect(bndRows.map((tx) => tx.id)).toEqual([
      "tx-auto-seq-2",
      "tx-auto-seq-1",
    ]);
    for (const row of bndRows) assertRankedTransactionShape(row);

    // Verify foreign rate dates include both trade dates and settlement dates without duplicates
    const rateDates = await findForeignRateDates("owner");
    expect([...rateDates.keys()].sort()).toEqual(["EUR", "USD"]);
    expect(rateDates.has("BRL")).toBe(false);

    const usdIso = rateDates.get("USD")!.map(toIsoDate).sort();
    expect(usdIso).toEqual([
      "2024-05-24", // pre-T+1 trade date
      "2024-05-29", // pre-T+1 T+2 settlement skipping weekend + Memorial Day
      "2025-08-01", // Friday trade date
      "2025-08-04", // T+1 settlement of VT sale AND trade date of QQQ (deduplicated)
      "2025-08-05", // T+1 settlement of QQQ sale on 2025-08-04
      "2025-09-15", // Auto-sequence BND buy trade date
      "2025-12-31", // Year-end trade date
      "2026-01-02", // T+1 settlement skipping Jan 1 New Year's Day
    ]);

    const eurIso = rateDates.get("EUR")!.map(toIsoDate).sort();
    expect(eurIso).toEqual([
      "2025-08-01", // Friday trade date
      "2025-08-05", // T+2 settlement for non-US symbol VWCE.DE
    ]);
  });

  it("preserves ascending recorded sequence across portfolio, chart and tax paths while keeping public output newest-first and sequence-free", async () => {
    const { db } = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: true,
    });

    const usdAcc = await createAccount("tie-owner", {
      name: "US Broker",
      currency: "USD",
    });

    // Exact repro: same-day Sell 5 followed by two Buy 10 rows sharing identical createdAt
    // (10 @ 100 recorded first, 10 @ 200 recorded second).
    // Recorded order covers the sale with the first buy (10 @ 100), leaving 15 shares cost 2500.
    const reproDay = new Date("2025-08-01T00:00:00.000Z");
    const sellCreatedAt = new Date("2025-08-01T10:00:00.000Z");
    const tiedBuyCreatedAt = new Date("2025-08-01T11:00:00.000Z");

    await insertTransactions(db, [
      {
        sequence: 101,
        id: "repro-sell",
        type: "SELL",
        symbol: "REPRO",
        date: reproDay,
        quantity: 5,
        unitPrice: 150,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: sellCreatedAt,
        updatedAt: sellCreatedAt,
      },
      {
        sequence: 102,
        id: "repro-buy-first",
        type: "BUY",
        symbol: "REPRO",
        date: reproDay,
        quantity: 10,
        unitPrice: 100,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: tiedBuyCreatedAt,
        updatedAt: tiedBuyCreatedAt,
      },
      {
        sequence: 103,
        id: "repro-buy-second",
        type: "BUY",
        symbol: "REPRO",
        date: reproDay,
        quantity: 10,
        unitPrice: 200,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: tiedBuyCreatedAt,
        updatedAt: tiedBuyCreatedAt,
      },
    ]);

    const reproRows = await findTransactions("tie-owner", { symbol: "REPRO" });

    // Newest-first (date DESC, createdAt DESC, sequence DESC); the CSV omits sequence
    expect(reproRows.map((tx) => tx.id)).toEqual([
      "repro-buy-second",
      "repro-buy-first",
      "repro-sell",
    ]);
    for (const row of reproRows) assertRankedTransactionShape(row);
    const csv = serializeTransactions(reproRows);
    expect(csv.split("\n")[0]).not.toContain("sequence");
    expect(csv).not.toContain("101");
    expect(csv).not.toContain("102");
    expect(csv).not.toContain("103");

    // findTransactionById returns a plain object with zero symbol keys (safe for Client Components)
    const singleRow = await findTransactionById("repro-buy-first", "tie-owner");
    expect(singleRow).not.toBeNull();
    assertPublicTransactionShape(singleRow!);
    expect(Object.getOwnPropertySymbols(singleRow!)).toEqual([]);

    // Ledger order & portfolio positions
    expect(sortLedger(reproRows).map((tx) => tx.id)).toEqual([
      "repro-buy-first",
      "repro-sell",
      "repro-buy-second",
    ]);
    const reproPos = buildPositions(reproRows, () => 1).get("REPRO")!;
    expect(reproPos.shares).toBe(15);
    expect(reproPos.cost).toBeCloseTo(2500, 6);

    // Shallow spreads inside domain/service paths must preserve the tie rank
    const spreadPos = buildPositions(
      reproRows.map((tx) => ({ ...tx })),
      () => 1,
    ).get("REPRO")!;
    expect(spreadPos.shares).toBe(15);
    expect(spreadPos.cost).toBeCloseTo(2500, 6);

    // Portfolio holdings + summary + charts
    const reproPrices = new Map([
      ["REPRO", [{ date: reproDay, close: 200, currency: "USD" }]],
    ]);
    const reproHoldings = buildHoldings(
      [
        {
          symbol: "REPRO",
          name: "Repro ETF",
          instrumentType: "EQUITY",
          instrumentProvider: "YAHOO",
        },
      ],
      buildPositions(reproRows, () => 1),
      reproPrices,
      () => 1,
    );
    expect(reproHoldings[0]).toMatchObject({
      shares: 15,
      cost: 2500,
      value: 3000,
      pnl: 500,
    });
    const reproChart = computeChart(reproRows, reproPrices, () => 1);
    expect(reproChart).toHaveLength(1);
    expect(reproChart[0]?.cost).toBeCloseTo(2500, 6);
    expect(reproChart[0]?.value).toBeCloseTo(3000, 6);
    const reproContrib = computeContributionChart(
      reproRows,
      reproPrices,
      () => 1,
    );
    expect(reproContrib[0]?.value).toBeCloseTo(3000, 6);
    const reproSummary = summarizePortfolio(
      {
        transactions: reproRows,
        holdings: reproHoldings,
        prices: reproPrices,
        rateOf: () => 1,
      },
      reproDay,
    );
    expect(reproSummary.cost).toBeCloseTo(2500, 6);
    expect(reproSummary.chart[0]?.cost).toBeCloseTo(2500, 6);

    // Tax report path (PTAX sell rate 5.0):
    // Buy 10@100 -> 5000 BRL -> Sell 5@150 releases 2500 BRL vs proceeds 3750 BRL => +1250 BRL gain
    // Buy 10@200 -> +10000 BRL => ending 15 shares, 12500 BRL cost; tax owed = 15% of 1250 = 187.50 BRL
    const reproTax = buildTaxReport(2025, reproRows, () => ({
      buy: 5,
      sell: 5,
    }));
    expect(reproTax.assets).toHaveLength(1);
    expect(reproTax.assets[0]).toMatchObject({
      symbol: "REPRO",
      quantity: 15,
      totalCostBrl: 12500,
    });
    expect(reproTax.capitalGains).toHaveLength(1);
    expect(reproTax.capitalGains[0]).toMatchObject({
      symbol: "REPRO",
      quantity: 5,
      saleValueBrl: 3750,
      costBrl: 2500,
      gainLossBrl: 1250,
    });
    expect(reproTax.totals.taxOwedBrl).toBeCloseTo(187.5, 6);

    // All three sharing identical createdAt (Sell 5 seq 201, Buy 10@100 seq 202, Buy 10@200 seq 203):
    // Ascending sequence runs BEFORE type fallback, so Sell 5 stays before Buy 2 and pulls Buy 1 only.
    const allTieDay = new Date("2025-08-05T00:00:00.000Z");
    const allTieCreatedAt = new Date("2025-08-05T12:00:00.000Z");
    await insertTransactions(db, [
      {
        sequence: 201,
        id: "alltie-sell",
        type: "SELL",
        symbol: "ALLTIE",
        date: allTieDay,
        quantity: 5,
        unitPrice: 150,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: allTieCreatedAt,
        updatedAt: allTieCreatedAt,
      },
      {
        sequence: 202,
        id: "alltie-buy-1",
        type: "BUY",
        symbol: "ALLTIE",
        date: allTieDay,
        quantity: 10,
        unitPrice: 100,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: allTieCreatedAt,
        updatedAt: allTieCreatedAt,
      },
      {
        sequence: 203,
        id: "alltie-buy-2",
        type: "BUY",
        symbol: "ALLTIE",
        date: allTieDay,
        quantity: 10,
        unitPrice: 200,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: allTieCreatedAt,
        updatedAt: allTieCreatedAt,
      },
    ]);
    const allTieRows = await findTransactions("tie-owner", {
      symbol: "ALLTIE",
    });
    expect(allTieRows.map((tx) => tx.id)).toEqual([
      "alltie-buy-2",
      "alltie-buy-1",
      "alltie-sell",
    ]);
    const allTiePos = buildPositions(allTieRows, () => 1).get("ALLTIE")!;
    expect(allTiePos.shares).toBe(15);
    expect(allTiePos.cost).toBeCloseTo(2500, 6);

    // Mixed-type timestamp tie when shares are already held:
    // Day 1: BUY 10 @ 100. Day 2 (identical createdAt): seq 302 SELL 10 @ 150, seq 303 BUY 10 @ 150.
    // Because ascending sequence beats type fallback, SELL closes the 10@100 lot first, leaving 10@150 (cost 1500).
    const mixDay1 = new Date("2025-07-01T00:00:00.000Z");
    const mixDay2 = new Date("2025-08-06T00:00:00.000Z");
    const mixTieCreatedAt = new Date("2025-08-06T12:00:00.000Z");
    await insertTransactions(db, [
      {
        sequence: 301,
        id: "mix-open-buy",
        type: "BUY",
        symbol: "MIXTIE",
        date: mixDay1,
        quantity: 10,
        unitPrice: 100,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: mixDay1,
        updatedAt: mixDay1,
      },
      {
        sequence: 302,
        id: "mix-tie-sell",
        type: "SELL",
        symbol: "MIXTIE",
        date: mixDay2,
        quantity: 10,
        unitPrice: 150,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: mixTieCreatedAt,
        updatedAt: mixTieCreatedAt,
      },
      {
        sequence: 303,
        id: "mix-tie-buy",
        type: "BUY",
        symbol: "MIXTIE",
        date: mixDay2,
        quantity: 10,
        unitPrice: 150,
        fee: 0,
        accountId: usdAcc.id,
        createdAt: mixTieCreatedAt,
        updatedAt: mixTieCreatedAt,
      },
    ]);
    const mixRows = await findTransactions("tie-owner", { symbol: "MIXTIE" });
    expect(mixRows.map((tx) => tx.id)).toEqual([
      "mix-tie-buy",
      "mix-tie-sell",
      "mix-open-buy",
    ]);
    expect(sortLedger(mixRows).map((tx) => tx.id)).toEqual([
      "mix-open-buy",
      "mix-tie-sell",
      "mix-tie-buy",
    ]);
    const mixPos = buildPositions(mixRows, () => 1).get("MIXTIE")!;
    expect(mixPos.shares).toBe(10);
    expect(mixPos.cost).toBeCloseTo(1500, 6);
    const mixChart = computeChart(
      mixRows,
      new Map([["MIXTIE", [{ date: mixDay2, close: 150, currency: "USD" }]]]),
      () => 1,
    );
    expect(mixChart[0]?.cost).toBeCloseTo(1500, 6);
    const mixTax = buildTaxReport(2025, mixRows, () => ({ buy: 5, sell: 5 }));
    expect(mixTax.assets[0]).toMatchObject({
      symbol: "MIXTIE",
      quantity: 10,
      totalCostBrl: 7500,
    });
    expect(mixTax.capitalGains[0]).toMatchObject({
      saleValueBrl: 7500,
      costBrl: 5000,
      gainLossBrl: 2500,
    });
  });

  it("handles symbol metadata upserts, refundability preservation and 101-ticker chunked lookups", async () => {
    await openLocalD1({ migrate: true, seed: false, bindGlobal: true });

    // Unknown symbol returns null
    expect(await findSymbol("UNKNOWN")).toBeNull();
    expect(await findSymbolNames([])).toEqual(new Map());

    // Save initial symbol metadata
    await saveSymbol({
      ticker: "SGOV",
      name: "iShares 0-3 Month Treasury Bond ETF",
      exchange: "NYSEArca",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
    });

    const initial = await findSymbol("SGOV");
    expect(initial).toEqual({
      ticker: "SGOV",
      name: "iShares 0-3 Month Treasury Bond ETF",
      exchange: "NYSEArca",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      withholdingRefundable: false,
    });

    // Updating withholdingRefundable must NOT erase name, exchange, type or provider
    await saveWithholdingRefundable("SGOV", true);
    expect(await findSymbol("SGOV")).toEqual({
      ticker: "SGOV",
      name: "iShares 0-3 Month Treasury Bond ETF",
      exchange: "NYSEArca",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      withholdingRefundable: true,
    });

    // Calling saveSymbol with null name/exchange keeps existing name, exchange AND refundability
    await saveSymbol({
      ticker: "SGOV",
      name: null,
      exchange: null,
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
    });
    expect(await findSymbol("SGOV")).toEqual({
      ticker: "SGOV",
      name: "iShares 0-3 Month Treasury Bond ETF",
      exchange: "NYSEArca",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      withholdingRefundable: true,
    });

    // Calling saveWithholdingRefundable on an unregistered ticker creates it with defaults
    await saveWithholdingRefundable("UNREGISTERED", true);
    expect(await findSymbol("UNREGISTERED")).toEqual({
      ticker: "UNREGISTERED",
      name: null,
      exchange: null,
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      withholdingRefundable: true,
    });
    expect(await findRefundableSymbols()).toEqual(
      new Set(["SGOV", "UNREGISTERED"]),
    );

    // Toggle back to false without losing metadata
    await saveWithholdingRefundable("SGOV", false);
    expect(await findRefundableSymbols()).toEqual(new Set(["UNREGISTERED"]));
    expect((await findSymbol("SGOV"))?.name).toBe(
      "iShares 0-3 Month Treasury Bond ETF",
    );

    // Insert 101 tickers (including one with name: null) to cross D1's 100-parameter cap
    const tickers101: string[] = [];
    for (let i = 1; i <= 101; i++) {
      const ticker = `TICK${String(i).padStart(3, "0")}`;
      tickers101.push(ticker);
      await saveSymbol({
        ticker,
        name: i === 50 ? null : `Company ${i}`,
        exchange: "NYSE",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
      });
    }

    // Include duplicates and an unknown ticker in the lookup list
    const lookupInput = [
      ...tickers101,
      defined(tickers101[0]),
      defined(tickers101[100]),
      "NOT_IN_DB",
    ];
    const names = await findSymbolNames(lookupInput);
    expect(names.size).toBe(101);
    expect(names.get("TICK001")).toBe("Company 1");
    expect(names.has("TICK050")).toBe(true);
    expect(names.get("TICK050")).toBeNull();
    expect(names.get("TICK101")).toBe("Company 101");
    expect(names.has("NOT_IN_DB")).toBe(false);
  });

  it("keeps read query counts bounded, stays within D1 parameter limits, and performs zero writes during reads", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // Populate representative data first (writes allowed during setup)
    const acc1 = await createAccount("perf-user", {
      name: "Broker 1",
      currency: "USD",
    });
    const acc2 = await createAccount("perf-user", {
      name: "Broker 2",
      currency: "EUR",
    });
    await handle.db.insert(transactions).values([
      {
        id: "tx-perf-1",
        type: "BUY",
        symbol: "SYM001",
        date: new Date("2025-03-10T00:00:00.000Z"),
        quantity: 5,
        unitPrice: 100,
        accountId: acc1.id,
      },
      {
        id: "tx-perf-2",
        type: "SELL",
        symbol: "SYM002.DE",
        date: new Date("2025-03-14T00:00:00.000Z"),
        quantity: 2,
        unitPrice: 90,
        accountId: acc2.id,
      },
    ]);

    const tickers101: string[] = [];
    for (let i = 1; i <= 101; i++) {
      const ticker = `SYM${String(i).padStart(3, "0")}`;
      tickers101.push(ticker);
      await saveSymbol({
        ticker,
        name: `Symbol ${i}`,
        exchange: "NASDAQ",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
      });
    }

    async function measureRead<T>(
      fn: () => Promise<T>,
      expectedQueries: number,
    ): Promise<T> {
      spy.reset();
      const result = await fn();
      expect(spy.recorded).toHaveLength(expectedQueries);
      for (const stmt of spy.recorded) {
        expect(stmt.sql).not.toMatch(WRITE_SQL_PATTERN);
        expect(stmt.changedDb).toBe(false);
        expect(stmt.changes).toBe(0);
        expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
      }
      return result;
    }

    await measureRead(() => findAccounts("perf-user"), 1);
    await measureRead(() => findAccountById(acc1.id, "perf-user"), 1);
    await measureRead(() => findSymbol("SYM001"), 1);
    await measureRead(() => findSymbolNames([]), 0);
    await measureRead(() => findSymbolNames(tickers101.slice(0, 100)), 1);
    await measureRead(() => findSymbolNames(tickers101), 2);
    await measureRead(() => findRefundableSymbols(), 1);
    await measureRead(() => findTransactions("perf-user"), 1);
    await measureRead(
      () =>
        findTransactions("perf-user", {
          accountId: acc1.id,
          accountCurrency: "USD",
          symbol: "SYM001",
          until: new Date("2025-12-31T00:00:00.000Z"),
        }),
      1,
    );
    await measureRead(() => findTransactionById("tx-perf-1", "perf-user"), 1);
    await measureRead(() => findTransactionsWithoutSnapshot("perf-user"), 1);
    await measureRead(() => findTradedInstruments("perf-user"), 1);
    await measureRead(() => findTradedInstruments("perf-user", "YAHOO"), 1);
    await measureRead(() => findForeignRateDates("perf-user"), 1);
  });
});
