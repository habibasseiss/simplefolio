import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAccountAction,
  deleteAccountAction,
  updateAccountAction,
} from "@/actions/account.actions";
import { batchImportAction } from "@/actions/batch-import.actions";
import {
  createTransactionAction,
  deleteTransactionAction,
  updateTransactionAction,
} from "@/actions/transaction.actions";
import {
  createAccount,
  deleteAccount,
  findAccounts,
} from "@/data/accounts";
import { savePtaxRates } from "@/data/fx-rates";
import { savePrices } from "@/data/prices";
import {
  createTransactions,
  createTransactionsWithAccounts,
  deleteTransaction,
  findForeignRateDates,
  findTransactionById,
  findTransactions,
  saveDividendEvent,
  setFxSnapshot,
  updateTransaction,
  type NewImportAccount,
  type NewTransaction,
  type UpdateTransactionData,
} from "@/data/transactions";
import { setTestDbResolver } from "@/data/db";
import {
  accounts,
  dividendImportEvents,
  transactions,
} from "@/data/schema";
import { toIsoDate } from "@/domain/dates";
import { buildDividendImportEventKey } from "@/domain/portfolio/dividends";
import { buildPositions } from "@/domain/portfolio/position";
import { serializeTransactions } from "@/domain/transaction/csv";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
} from "@/domain/transaction/transaction.schema";
import { batchImport } from "@/services/import";
import { importAllDividends, importDividends } from "@/services/sync/dividends";
import {
  deleteTransaction as deleteTransactionService,
  updateTransaction as updateTransactionService,
} from "@/services/transactions";
import { createLocalD1, type LocalD1Handle } from "./setup";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));
vi.mock("@/integrations/yahoo", () => ({
  fetchDividends: vi.fn(),
  fetchSymbolInfo: vi.fn(async () => ({ name: "Synthetic ETF", exchange: "NYSE" })),
}));

import { fetchDividends, fetchSymbolInfo } from "@/integrations/yahoo";
import { defined } from "../../src/domain/required";

type AssertExact<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

type ExpectedNewTransaction = CreateTransactionInput & {
  accountId: string;
  fxSnapshots?: FxSnapshots | null;
};

type ExpectedUpdateTransactionData = UpdateTransactionInput & {
  accountId?: string;
  fxSnapshots?: FxSnapshots | null;
};

// Non-circular compile-time contract checks against domain schemas (independent of re-exports).
type WriteContractChecks = {
  NewTransaction: AssertExact<NewTransaction, ExpectedNewTransaction>;
  UpdateTransactionData: AssertExact<
    UpdateTransactionData,
    ExpectedUpdateTransactionData
  >;
  createTransactionsParams: AssertExact<
    Parameters<typeof createTransactions>,
    [readonly ExpectedNewTransaction[]]
  >;
  createTransactionsReturn: AssertExact<
    Awaited<ReturnType<typeof createTransactions>>,
    number
  >;
  updateTransactionParams: AssertExact<
    Parameters<typeof updateTransaction>,
    [string, ExpectedUpdateTransactionData]
  >;
  updateTransactionReturn: AssertExact<
    Awaited<ReturnType<typeof updateTransaction>>,
    void
  >;
  deleteTransactionParams: AssertExact<
    Parameters<typeof deleteTransaction>,
    [string]
  >;
  deleteTransactionReturn: AssertExact<
    Awaited<ReturnType<typeof deleteTransaction>>,
    void
  >;
  setFxSnapshotParams: AssertExact<
    Parameters<typeof setFxSnapshot>,
    [readonly string[], FxSnapshots]
  >;
  setFxSnapshotReturn: AssertExact<
    Awaited<ReturnType<typeof setFxSnapshot>>,
    number
  >;
  saveDividendEventParams: AssertExact<
    Parameters<typeof saveDividendEvent>,
    [string, readonly ExpectedNewTransaction[]]
  >;
  saveDividendEventReturn: AssertExact<
    Awaited<ReturnType<typeof saveDividendEvent>>,
    boolean
  >;
};

type AllTrue<T extends Record<string, true>> = T;

const _writeContractChecks: AllTrue<WriteContractChecks> = {
  NewTransaction: true,
  UpdateTransactionData: true,
  createTransactionsParams: true,
  createTransactionsReturn: true,
  updateTransactionParams: true,
  updateTransactionReturn: true,
  deleteTransactionParams: true,
  deleteTransactionReturn: true,
  setFxSnapshotParams: true,
  setFxSnapshotReturn: true,
  saveDividendEventParams: true,
  saveDividendEventReturn: true,
};
void _writeContractChecks;

// Negative self-test: ensures a single contract mismatch breaks tsc.
type _RejectSingleMismatch = AllTrue<
  // @ts-expect-error deliberate mismatch must fail compilation
  WriteContractChecks & { deliberateMismatch: AssertExact<string, number> }
>;
type _UseRejectSingleMismatch = _RejectSingleMismatch;
void (null as unknown as _UseRejectSingleMismatch);

const handles: LocalD1Handle[] = [];

async function openLocalD1(): Promise<LocalD1Handle> {
  const handle = await createLocalD1({ migrate: true, bindGlobal: true });
  handles.push(handle);
  return handle;
}

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

function makeTx(
  accountId: string,
  overrides: Partial<NewTransaction> = {},
): NewTransaction {
  return {
    accountId,
    type: "BUY",
    symbol: "VT",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: day("2025-01-10"),
    quantity: 10,
    unitPrice: 100,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: undefined,
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    ...overrides,
  };
}

function instrumentBatchCalls(binding: D1Database) {
  const batches: Array<{ sqls: string[]; maxParams: number }> = [];
  const metaMap = new WeakMap<object, { sql: string; paramCount: number }>();
  const wrapped = new Proxy(binding, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sqlText: string) => {
          const stmt = target.prepare(sqlText);
          metaMap.set(stmt as unknown as object, {
            sql: sqlText,
            paramCount: 0,
          });
          const stmtProxy = new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === "bind") {
                return (...values: unknown[]) => {
                  const bound = sTarget.bind(...values);
                  metaMap.set(bound as unknown as object, {
                    sql: sqlText,
                    paramCount: values.length,
                  });
                  return bound;
                };
              }
              const val = Reflect.get(sTarget, sProp, sReceiver);
              return typeof val === "function" ? val.bind(sTarget) : val;
            },
          });
          metaMap.set(stmtProxy as unknown as object, {
            sql: sqlText,
            paramCount: 0,
          });
          return stmtProxy;
        };
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const sqls: string[] = [];
          let maxParams = 0;
          for (const stmt of statements) {
            const meta = metaMap.get(stmt as unknown as object);
            if (meta) {
              sqls.push(meta.sql);
              if (meta.paramCount > maxParams) maxParams = meta.paramCount;
            }
          }
          batches.push({ sqls, maxParams });
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { wrapped, batches };
}

afterEach(async () => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  setTestDbResolver(null);
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.dispose();
  }
});

describe("D1 transaction writes and retry-safe dividend imports", () => {
  it("two concurrent imports commit exactly one payout and one DRIP", async () => {
    await openLocalD1();
    const account = await createAccount("user-1", {
      name: "Schwab",
      currency: "USD",
    });

    // Direct concurrent saveDividendEvent calls with the same eventKey.
    const directKey = buildDividendImportEventKey({
      provider: "YAHOO",
      accountId: account.id,
      instrumentType: "EQUITY",
      symbol: "SCHD",
      exDate: day("2025-03-01"),
      amount: 1.5,
    });
    const directRows: NewTransaction[] = [
      makeTx(account.id, {
        type: "DIVIDEND",
        symbol: "SCHD",
        date: day("2025-03-01"),
        quantity: 100,
        unitPrice: 1.5,
        nraTax: 0.15,
        notes: "Auto-imported dividend. Ex-date: 2025-03-01",
      }),
      makeTx(account.id, {
        type: "BUY",
        symbol: "SCHD",
        date: day("2025-03-01"),
        quantity: 0.85,
        unitPrice: 150,
        nraTax: 0.15,
        isDrip: true,
        notes: "DRIP auto-buy. Ex-date: 2025-03-01",
      }),
    ];

    const directResults = await Promise.all([
      saveDividendEvent(directKey, directRows),
      saveDividendEvent(directKey, directRows),
    ]);
    expect(directResults.sort()).toEqual([false, true]);

    const schdRows = await findTransactions("user-1", { symbol: "SCHD" });
    expect(schdRows.filter((r) => r.type === "DIVIDEND")).toHaveLength(1);
    expect(schdRows.filter((r) => r.type === "BUY" && r.isDrip)).toHaveLength(
      1,
    );

    // Concurrent manual importDividends + scheduled importAllDividends racing on VT.
    vi.stubEnv("NRA_TAX", "0.15");
    await createTransactions([
      makeTx(account.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2025-01-01"),
        quantity: 100,
        unitPrice: 120,
        reinvestDividends: true,
      }),
    ]);
    await savePrices("VT", "YAHOO", [
      { date: day("2025-03-03"), close: 150, currency: "USD" },
    ]);
    vi.mocked(fetchDividends).mockImplementation(async (symbol) => {
      // Yield so both callers read transactions before either writes.
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (symbol === "VT") {
        return [{ exDate: day("2025-03-01"), amount: 1.5 }];
      }
      return [];
    });

    const [manualResult, scheduledResult] = await Promise.all([
      importDividends("user-1", "VT"),
      importAllDividends("user-1"),
    ]);

    expect(manualResult.error).toBeUndefined();
    expect(scheduledResult.errors).toEqual([]);
    expect(manualResult.inserted + scheduledResult.inserted).toBe(1);
    expect(manualResult.skipped + scheduledResult.skipped).toBe(1);

    const vtRows = await findTransactions("user-1", { symbol: "VT" });
    expect(vtRows.filter((r) => r.type === "DIVIDEND")).toHaveLength(1);
    expect(vtRows.filter((r) => r.type === "BUY" && r.isDrip)).toHaveLength(1);
  });

  it("failed second insert leaves neither row", async () => {
    const { binding, db } = await openLocalD1();
    const account = await createAccount("user-1", {
      name: "Schwab",
      currency: "USD",
    });

    // Case 1: second row violates FK constraint (missing account).
    const fkKey = buildDividendImportEventKey({
      provider: "YAHOO",
      accountId: account.id,
      instrumentType: "EQUITY",
      symbol: "VT",
      exDate: day("2025-03-01"),
      amount: 1.5,
    });
    await expect(
      saveDividendEvent(fkKey, [
        makeTx(account.id, {
          type: "DIVIDEND",
          symbol: "VT",
          date: day("2025-03-01"),
          quantity: 10,
          unitPrice: 1.5,
        }),
        makeTx("non-existent-account-id", {
          type: "BUY",
          symbol: "VT",
          date: day("2025-03-01"),
          quantity: 0.1,
          unitPrice: 150,
          isDrip: true,
        }),
      ]),
    ).rejects.toThrow();

    expect(await findTransactions("user-1", { symbol: "VT" })).toEqual([]);
    expect(await db.select().from(dividendImportEvents)).toEqual([]);

    // Case 2: real SQLite BEFORE INSERT trigger aborts the second row (is_drip = 1).
    await binding
      .prepare(
        `CREATE TRIGGER fail_drip_insert
         BEFORE INSERT ON transactions
         WHEN NEW.is_drip = 1
         BEGIN
           SELECT RAISE(ABORT, 'injected drip failure');
         END`,
      )
      .run();

    await expect(
      saveDividendEvent(fkKey, [
        makeTx(account.id, {
          type: "DIVIDEND",
          symbol: "VT",
          date: day("2025-03-01"),
          quantity: 10,
          unitPrice: 1.5,
        }),
        makeTx(account.id, {
          type: "BUY",
          symbol: "VT",
          date: day("2025-03-01"),
          quantity: 0.1,
          unitPrice: 150,
          isDrip: true,
        }),
      ]),
    ).rejects.toThrow();

    expect(await findTransactions("user-1", { symbol: "VT" })).toEqual([]);
    expect(await db.select().from(dividendImportEvents)).toEqual([]);

    // Once the fault clears, the same eventKey can still commit cleanly.
    await binding.prepare("DROP TRIGGER fail_drip_insert").run();

    // Case 3: a phantom event_key conflict with no matching claim row in DB must propagate (never report false replay).
    await binding
      .prepare(
        `CREATE TRIGGER phantom_event_conflict
         BEFORE INSERT ON dividend_import_events
         BEGIN
           SELECT RAISE(ABORT, 'UNIQUE constraint failed: dividend_import_events.event_key');
         END`,
      )
      .run();

    await expect(
      saveDividendEvent(fkKey, [
        makeTx(account.id, {
          type: "DIVIDEND",
          symbol: "VT",
          date: day("2025-03-01"),
          quantity: 10,
          unitPrice: 1.5,
        }),
      ]),
    ).rejects.toThrow(/dividend_import_events\.event_key/i);
    expect(await findTransactions("user-1", { symbol: "VT" })).toEqual([]);
    await binding.prepare("DROP TRIGGER phantom_event_conflict").run();

    const committed = await saveDividendEvent(fkKey, [
      makeTx(account.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2025-03-01"),
        quantity: 10,
        unitPrice: 1.5,
      }),
      makeTx(account.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2025-03-01"),
        quantity: 0.1,
        unitPrice: 150,
        isDrip: true,
      }),
    ]);
    expect(committed).toBe(true);
    expect(await findTransactions("user-1", { symbol: "VT" })).toHaveLength(2);
  });

  it("manual identical trades remain valid", async () => {
    await openLocalD1();
    const account = await createAccount("user-1", {
      name: "Schwab",
      currency: "USD",
    });

    const identicalTrade = makeTx(account.id, {
      type: "BUY",
      symbol: "AAPL",
      date: day("2025-04-01"),
      quantity: 5,
      unitPrice: 200,
      fee: 1.25,
      notes: "Regular buy",
    });

    expect(await createTransactions([identicalTrade])).toBe(1);
    expect(await createTransactions([identicalTrade])).toBe(1);
    expect(await createTransactions([identicalTrade, identicalTrade])).toBe(2);

    const rows = await findTransactions("user-1", { symbol: "AAPL" });
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r) => r.id)).size).toBe(4);
    expect(rows.reduce((sum, r) => sum + r.quantity, 0)).toBe(20);
  });

  it("ports transaction CRUD and snapshot updates with omission vs clearing, affected-row counts, original timestamps and scopes", async () => {
    const { binding } = await openLocalD1();
    const { wrapped, batches } = instrumentBatchCalls(binding);
    setTestDbResolver(() => wrapped);

    const user1Acc1 = await createAccount("user-1", {
      name: "Schwab",
      currency: "USD",
    });
    const user1Acc2 = await createAccount("user-1", {
      name: "IBKR",
      currency: "EUR",
    });
    const user2Acc = await createAccount("user-2", {
      name: "Other",
      currency: "USD",
    });

    // Empty bulk create performs zero DB calls.
    const batchCountBeforeEmpty = batches.length;
    expect(await createTransactions([])).toBe(0);
    expect(batches.length).toBe(batchCountBeforeEmpty);

    // Multi-chunk bulk insert (12 rows @ 19 params/row -> 3 chunks in 1 atomic batch, <= 100 params/stmt).
    batches.length = 0;
    const bulkRows = Array.from({ length: 12 }, (_, idx) =>
      makeTx(user1Acc1.id, {
        symbol: "VOO",
        date: day(`2025-01-${String(idx + 1).padStart(2, "0")}`),
        quantity: idx + 1,
        unitPrice: 500 + idx,
      }),
    );
    expect(await createTransactions(bulkRows)).toBe(12);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.sqls).toHaveLength(3);
    expect(batches[0]?.maxParams).toBeLessThanOrEqual(100);

    // Atomic rollback across multi-chunk createTransactions when chunk 2 fails.
    await expect(
      createTransactions([
        ...Array.from({ length: 5 }, (_, idx) =>
          makeTx(user1Acc1.id, {
            symbol: "ROLLBACK_TEST",
            date: day(`2025-02-0${idx + 1}`),
            quantity: 1,
            unitPrice: 10,
          }),
        ),
        makeTx("bad-account-id", {
          symbol: "ROLLBACK_TEST",
          date: day("2025-02-06"),
          quantity: 1,
          unitPrice: 10,
        }),
      ]),
    ).rejects.toThrow();
    expect(
      await findTransactions("user-1", { symbol: "ROLLBACK_TEST" }),
    ).toEqual([]);

    // Omission vs clearing + original createdAt preserved + updatedAt advanced + scopes.
    const initialSnap: FxSnapshots = {
      "USD/BRL": { source: "PTAX", buy: 5.1, sell: 5.2 },
    };
    await createTransactions([
      makeTx(user1Acc1.id, {
        symbol: "MSFT",
        quantity: 10,
        unitPrice: 400,
        purchaseRate: 6.5,
        nraTax: 0.3,
        notes: "initial note",
        fxSnapshots: initialSnap,
        isDrip: true,
        reinvestDividends: true,
      }),
      makeTx(user2Acc.id, {
        symbol: "MSFT",
        quantity: 99,
        unitPrice: 400,
        fxSnapshots: initialSnap,
      }),
    ]);

    const [tx] = await findTransactions("user-1", { symbol: "MSFT" });
    const [otherUserTx] = await findTransactions("user-2", { symbol: "MSFT" });
    const originalCreatedAt = tx?.createdAt.getTime();

    await new Promise((resolve) => setTimeout(resolve, 15));

    // Omitting nullable fields & booleans must keep stored values intact.
    await updateTransaction(defined(tx?.id), { quantity: 12 });
    const afterPartial = await findTransactionById(defined(tx?.id), "user-1");
    expect(afterPartial).toMatchObject({
      quantity: 12,
      purchaseRate: 6.5,
      nraTax: 0.3,
      notes: "initial note",
      fxSnapshots: initialSnap,
      isDrip: true,
      reinvestDividends: true,
    });
    expect(afterPartial!.createdAt.getTime()).toBe(originalCreatedAt);
    expect(afterPartial!.updatedAt.getTime()).toBeGreaterThan(
      defined(originalCreatedAt),
    );

    // Explicitly passing null clears nullable columns including fxSnapshots.
    await updateTransaction(defined(tx?.id), {
      accountId: user1Acc2.id,
      purchaseRate: null,
      nraTax: null,
      fxSnapshots: null,
    });
    const afterClear = await findTransactionById(defined(tx?.id), "user-1");
    expect(afterClear).toMatchObject({
      accountId: user1Acc2.id,
      purchaseRate: null,
      nraTax: null,
      fxSnapshots: null,
      isDrip: true,
    });
    expect(afterClear!.createdAt.getTime()).toBe(originalCreatedAt);

    // Missing ID throws on updateTransaction & deleteTransaction.
    await expect(
      updateTransaction("missing-tx-id", { quantity: 1 }),
    ).rejects.toThrow(/Transaction not found/i);
    await expect(deleteTransaction("missing-tx-id")).rejects.toThrow(
      /Transaction not found/i,
    );

    // Cross-user service-level scope rejects editing/deleting another user's row.
    expect(
      await updateTransactionService("user-1", defined(otherUserTx?.id), null, {
        quantity: 1,
      }),
    ).toEqual({ error: "Transaction not found" });
    expect(
      await deleteTransactionService("user-1", defined(otherUserTx?.id)),
    ).toEqual({ error: "Transaction not found" });
    expect((await findTransactionById(defined(otherUserTx?.id), "user-2"))?.quantity).toBe(
      99,
    );

    // setFxSnapshot: empty returns 0 with 0 calls; partial match returns exact affected count;
    // 105 IDs chunked cleanly within D1's 100-param limit while preserving createdAt.
    batches.length = 0;
    expect(await setFxSnapshot([], initialSnap)).toBe(0);
    expect(batches).toHaveLength(0);

    const manyRows = Array.from({ length: 105 }, (_, idx) =>
      makeTx(user1Acc1.id, {
        symbol: "SNAP_BULK",
        date: day("2025-05-01"),
        quantity: idx + 1,
        unitPrice: 10,
      }),
    );
    expect(await createTransactions(manyRows)).toBe(105);
    const createdMany = await findTransactions("user-1", {
      symbol: "SNAP_BULK",
    });
    const createdManyTimestamps = new Map(
      createdMany.map((r) => [r.id, r.createdAt.getTime()]),
    );

    const newSnap: FxSnapshots = {
      "USD/BRL": { source: "PTAX", buy: 5.55, sell: 5.56 },
    };
    batches.length = 0;
    const updatedCount = await setFxSnapshot(
      [...createdMany.map((r) => r.id), "non-existent-id"],
      newSnap,
    );
    expect(updatedCount).toBe(105);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.sqls).toHaveLength(2);
    expect(batches[0]?.maxParams).toBeLessThanOrEqual(100);

    const afterSnap = await findTransactions("user-1", { symbol: "SNAP_BULK" });
    for (const row of afterSnap) {
      expect(row.fxSnapshots).toEqual(newSnap);
      expect(row.createdAt.getTime()).toBe(createdManyTimestamps.get(row.id));
    }
    // Untouched user-2 transaction still has its original snapshot.
    expect(
      (await findTransactionById(defined(otherUserTx?.id), "user-2"))?.fxSnapshots,
    ).toEqual(initialSnap);

    // deleteTransaction deletes only the target row.
    await deleteTransaction(defined(tx?.id));
    expect(await findTransactionById(defined(tx?.id), "user-1")).toBeNull();
    expect(await findTransactionById(defined(otherUserTx?.id), "user-2")).not.toBeNull();
  });

  it("resolves account IDs and commits newly created accounts with transactions atomically, keeping remote metadata lookups outside the batch", async () => {
    const { binding, db } = await openLocalD1();

    // Direct atomic rollback test: if a transaction fails, newly created accounts are rolled back too.
    await binding
      .prepare(
        `CREATE TRIGGER fail_tx_symbol
         BEFORE INSERT ON transactions
         WHEN NEW.symbol = 'BOOM'
         BEGIN
           SELECT RAISE(ABORT, 'injected tx failure');
         END`,
      )
      .run();

    const failedImport = await batchImport(
      "user-atomic",
      [
        "type,symbol,instrument_provider,date,quantity,currency,unitprice,fee,account",
        "BUY,VT,,2025-01-01,5,USD,100,0,BrandNewBroker",
        "BUY,BOOM,,2025-01-02,5,USD,100,0,BrandNewBroker",
      ].join("\n"),
    );
    expect(failedImport.imported).toBe(0);
    expect(failedImport.failed).toBe(2);
    expect(await findAccounts("user-atomic")).toEqual([]);
    expect(await db.select().from(accounts)).toEqual([]);
    expect(await db.select().from(transactions)).toEqual([]);
    expect(fetchSymbolInfo).not.toHaveBeenCalled();

    await binding.prepare("DROP TRIGGER fail_tx_symbol").run();

    // Also test createTransactionsWithAccounts directly with a pre-existing account + new account.
    const existingAccount = await createAccount("user-atomic", {
      name: "Existing",
      currency: "USD",
    });
    const newAccounts: NewImportAccount[] = [
      { id: crypto.randomUUID(), name: "DirectNew", currency: "EUR" },
    ];
    const inserted = await createTransactionsWithAccounts({
      userId: "user-atomic",
      newAccounts,
      transactions: [
        makeTx(existingAccount.id, { symbol: "VT", quantity: 1 }),
        makeTx(defined(newAccounts[0]?.id), { symbol: "VWCE.DE", quantity: 2 }),
      ],
    });
    expect(inserted).toBe(2);

    // Full batchImport with mixed valid/invalid rows, case-insensitive account reuse, and failing remote metadata lookup.
    vi.mocked(fetchSymbolInfo).mockRejectedValueOnce(new Error("yahoo down"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await batchImport(
        "user-atomic",
        [
          "type,symbol,instrument_provider,date,quantity,currency,unitprice,fee,account",
          "BUY,AAPL,,2025-01-01,2,USD,150,0,FreshAccount",
          "BUY,BAD,,-bad-date-,2,USD,150,0,NeverCreated",
          "SELL,AAPL,,2025-01-02,1,USD,160,0,freshaccount",
          "BUY,MSFT,,2025-01-03,3,USD,300,0,existing",
        ].join("\n"),
      );
      expect(result.imported).toBe(3);
      expect(result.failed).toBe(1);
      expect(result.results).toMatchObject([
        { row: 2, status: "ok", symbol: "AAPL", account: "FreshAccount", created: true },
        { row: 3, status: "error" },
        { row: 4, status: "ok", symbol: "AAPL", account: "FreshAccount", created: false },
        { row: 5, status: "ok", symbol: "MSFT", account: "Existing", created: false },
      ]);
      const allAccounts = await findAccounts("user-atomic");
      expect(allAccounts.map((a) => a.name).sort()).toEqual([
        "DirectNew",
        "Existing",
        "FreshAccount",
      ]);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("round-trips newest-first Simplefolio CSV exports to the exact 1250 cost while preserving chronological and explicit same-day import orders", async () => {
    await openLocalD1();

    // 1. Original trades from task-4-review-2.md:
    //    Opening BUY 10 @ 100 on 2025-01-01, then same-day BUY 10 @ 150 followed by SELL 10 @ 160 on 2025-01-02.
    //    Expected remaining position: 10 shares, cost 1250.
    const originalAcc = await createAccount("user-orig", {
      name: "Schwab",
      currency: "USD",
    });
    await createTransactions([
      makeTx(originalAcc.id, {
        type: "BUY",
        symbol: "ACME",
        date: day("2025-01-01"),
        quantity: 10,
        unitPrice: 100,
      }),
      makeTx(originalAcc.id, {
        type: "BUY",
        symbol: "ACME",
        date: day("2025-01-02"),
        quantity: 10,
        unitPrice: 150,
      }),
      makeTx(originalAcc.id, {
        type: "SELL",
        symbol: "ACME",
        date: day("2025-01-02"),
        quantity: 10,
        unitPrice: 160,
      }),
    ]);

    const originalRows = await findTransactions("user-orig");
    const origPos = buildPositions(originalRows, () => 1).get("ACME")!;
    expect(origPos.shares).toBeCloseTo(10);
    expect(origPos.cost).toBeCloseTo(1250);

    // Export CSV (newest first) — verify exact published 14-column CSV header is preserved.
    const exportedCsv = serializeTransactions(originalRows);
    expect(exportedCsv.split("\n")[0]).toBe(
      "type,symbol,instrument_type,instrument_provider,purchase_rate,date,quantity,currency,unitprice,fee,nratax,account,reinvestdividends,isdrip",
    );

    // Re-import the Simplefolio export into a fresh user with default ("auto") order -> must keep cost 1250!
    const autoReimport = await batchImport("user-reimport-auto", exportedCsv);
    expect(autoReimport).toMatchObject({ imported: 3, failed: 0 });
    const autoPos = buildPositions(
      await findTransactions("user-reimport-auto"),
      () => 1,
    ).get("ACME")!;
    expect(autoPos.shares).toBeCloseTo(10);
    expect(autoPos.cost).toBeCloseTo(1250);

    // Re-import with explicit newest-first -> must also yield cost 1250.
    const explicitNewest = await batchImport(
      "user-reimport-newest",
      exportedCsv,
      { rowOrder: "newest-first" },
    );
    expect(explicitNewest).toMatchObject({ imported: 3, failed: 0 });
    const newestPos = buildPositions(
      await findTransactions("user-reimport-newest"),
      () => 1,
    ).get("ACME")!;
    expect(newestPos.shares).toBeCloseTo(10);
    expect(newestPos.cost).toBeCloseTo(1250);

    // 2. Ordinary chronological import where same-day SELL happened BEFORE BUY:
    //    Opening BUY 10 @ 100 on 2025-01-01, then 2025-01-02 SELL 10 @ 160, then 2025-01-02 BUY 10 @ 150.
    //    Must preserve recorded order -> 10 shares, cost 1500!
    const chronoCsv = [
      "type,symbol,date,quantity,currency,unitprice,fee,account",
      "BUY,ACME,2025-01-01,10,USD,100,0,Schwab",
      "SELL,ACME,2025-01-02,10,USD,160,0,Schwab",
      "BUY,ACME,2025-01-02,10,USD,150,0,Schwab",
    ].join("\n");
    const chronoResult = await batchImport("user-chrono", chronoCsv);
    expect(chronoResult).toMatchObject({ imported: 3, failed: 0 });
    const chronoPos = buildPositions(
      await findTransactions("user-chrono"),
      () => 1,
    ).get("ACME")!;
    expect(chronoPos.shares).toBeCloseTo(10);
    expect(chronoPos.cost).toBeCloseTo(1500);

    // 3. Ambiguous all-same-day CSV (every row on 2025-01-02):
    //    Original recorded order: BUY 10@100, SELL 5@120, BUY 10@200 -> 15 shares, cost 2500.
    //    Simplefolio export of that single day is newest-first: BUY 10@200, SELL 5@120, BUY 10@100.
    const sameDayAcc = await createAccount("user-sameday-orig", {
      name: "Schwab",
      currency: "USD",
    });
    await createTransactions([
      makeTx(sameDayAcc.id, {
        type: "BUY",
        symbol: "SAME",
        date: day("2025-01-02"),
        quantity: 10,
        unitPrice: 100,
      }),
      makeTx(sameDayAcc.id, {
        type: "SELL",
        symbol: "SAME",
        date: day("2025-01-02"),
        quantity: 5,
        unitPrice: 120,
      }),
      makeTx(sameDayAcc.id, {
        type: "BUY",
        symbol: "SAME",
        date: day("2025-01-02"),
        quantity: 10,
        unitPrice: 200,
      }),
    ]);
    const sameDayExport = serializeTransactions(
      await findTransactions("user-sameday-orig"),
    );
    expect(sameDayExport.split("\n")[0]).toBe(
      "type,symbol,instrument_type,instrument_provider,purchase_rate,date,quantity,currency,unitprice,fee,nratax,account,reinvestdividends,isdrip",
    );

    // Default ("auto") must reject ambiguous single-day BUY+SELL CSVs instead of silently importing cost 2000.
    const sameDayAuto = await batchImport("user-sameday-auto", sameDayExport);
    expect(sameDayAuto.imported).toBe(0);
    expect(sameDayAuto.failed).toBe(1);
    expect(sameDayAuto.results[0]).toMatchObject({
      row: 0,
      status: "error",
      reason: expect.stringMatching(/oldest first|newest first/i),
    });
    expect(await findAccounts("user-sameday-auto")).toEqual([]);
    expect(await findTransactions("user-sameday-auto")).toEqual([]);

    // Explicit newest-first round-trips the single-day export to exact 15 shares / cost 2500.
    const sameDayNewest = await batchImport(
      "user-sameday-newest",
      sameDayExport,
      { rowOrder: "newest-first" },
    );
    expect(sameDayNewest).toMatchObject({ imported: 3, failed: 0 });
    const sameDayNewestPos = buildPositions(
      await findTransactions("user-sameday-newest"),
      () => 1,
    ).get("SAME")!;
    expect(sameDayNewestPos.shares).toBeCloseTo(15);
    expect(sameDayNewestPos.cost).toBeCloseTo(2500);

    // Explicit oldest-first preserves top-to-bottom order on chronological single-day files (exact 2500).
    const sameDayChronoCsv = [
      "type,symbol,date,quantity,currency,unitprice,fee,account",
      "BUY,SAME,2025-01-02,10,USD,100,0,Schwab",
      "SELL,SAME,2025-01-02,5,USD,120,0,Schwab",
      "BUY,SAME,2025-01-02,10,USD,200,0,Schwab",
    ].join("\n");
    const sameDayChrono = await batchImport(
      "user-sameday-chrono",
      sameDayChronoCsv,
      { rowOrder: "oldest-first" },
    );
    expect(sameDayChrono).toMatchObject({ imported: 3, failed: 0 });
    const sameDayChronoPos = buildPositions(
      await findTransactions("user-sameday-chrono"),
      () => 1,
    ).get("SAME")!;
    expect(sameDayChronoPos.shares).toBeCloseTo(15);
    expect(sameDayChronoPos.cost).toBeCloseTo(2500);

    // Single-day CSVs whose order does not affect cost basis (e.g. BUY-only) still succeed under "auto".
    const sameDayBuysOnlyCsv = [
      "type,symbol,date,quantity,currency,unitprice,fee,account",
      "BUY,SAME,2025-01-02,10,USD,100,0,Schwab",
      "BUY,SAME,2025-01-02,5,USD,200,0,Schwab",
    ].join("\n");
    const sameDayBuysOnly = await batchImport(
      "user-sameday-buys",
      sameDayBuysOnlyCsv,
    );
    expect(sameDayBuysOnly).toMatchObject({ imported: 2, failed: 0 });
    const sameDayBuysPos = buildPositions(
      await findTransactions("user-sameday-buys"),
      () => 1,
    ).get("SAME")!;
    expect(sameDayBuysPos.shares).toBeCloseTo(15);
    expect(sameDayBuysPos.cost).toBeCloseTo(2000);
  });

  it("recovers June/September multi-account partial failures and deleted older payouts with a from-honoring provider, preserving corrections", async () => {
    const { binding } = await openLocalD1();
    vi.stubEnv("NRA_TAX", "0.15");

    const accA = await createAccount("user-gap", {
      name: "Account A",
      currency: "USD",
    });
    const accB = await createAccount("user-gap", {
      name: "Account B",
      currency: "USD",
    });

    await createTransactions([
      makeTx(accA.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
      makeTx(accB.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 50,
        unitPrice: 100,
        reinvestDividends: false,
      }),
    ]);

    await savePrices("VT", "YAHOO", [
      { date: day("2024-06-03"), close: 120, currency: "USD" },
      { date: day("2024-09-02"), close: 130, currency: "USD" },
    ]);

    const feed = [
      { exDate: day("2024-06-01"), amount: 1.0 },
      { exDate: day("2024-09-01"), amount: 1.2 },
    ];
    // Provider mock strictly honors `from` just like Yahoo's period1 parameter.
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      feed.filter((item) => !from || item.exDate >= from),
    );

    // 1. Finding 1: Account B commits June + September while Account A fails on DIVIDEND inserts.
    await binding
      .prepare(
        `CREATE TRIGGER fail_acc_a_dividend
         BEFORE INSERT ON transactions
         WHEN NEW.account_id = '${accA.id}' AND NEW.type = 'DIVIDEND'
         BEGIN
           SELECT RAISE(ABORT, 'accA write failure');
         END`,
      )
      .run();

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Force Account B to appear before Account A so B commits both June & September before A fails.
      // Even regardless of account iteration order, fail_acc_a_dividend prevents A from committing.
      await createTransactions([
        makeTx(accB.id, {
          symbol: "VT",
          date: day("2024-02-01"),
          quantity: 10,
          unitPrice: 105,
        }),
      ]);

      const firstRun = await importDividends("user-gap", "VT");
      expect(firstRun.error).toBe("Failed to save dividends");
      expect(firstRun.inserted).toBe(2);

      const accADivsAfterFirst = (
        await findTransactions("user-gap", { accountId: accA.id, symbol: "VT" })
      ).filter((tx) => tx.type === "DIVIDEND");
      const accBDivsAfterFirst = (
        await findTransactions("user-gap", { accountId: accB.id, symbol: "VT" })
      ).filter((tx) => tx.type === "DIVIDEND");
      expect(accADivsAfterFirst).toHaveLength(0);
      expect(accBDivsAfterFirst.map((tx) => toIsoDate(tx.date)).sort()).toEqual(
        ["2024-06-01", "2024-09-01"],
      );

      // Clear failure and retry: Account A must recover BOTH June and September without duplicating B.
      await binding.prepare("DROP TRIGGER fail_acc_a_dividend").run();
      const retryRun = await importDividends("user-gap", "VT");
      expect(retryRun.error).toBeUndefined();
      expect(retryRun.inserted).toBe(2);
      expect(retryRun.skipped).toBe(2);

      const accADivsAfterRetry = (
        await findTransactions("user-gap", { accountId: accA.id, symbol: "VT" })
      ).filter((tx) => tx.type === "DIVIDEND");
      const accADripsAfterRetry = (
        await findTransactions("user-gap", { accountId: accA.id, symbol: "VT" })
      ).filter((tx) => tx.type === "BUY" && tx.isDrip);
      const accBDivsAfterRetry = (
        await findTransactions("user-gap", { accountId: accB.id, symbol: "VT" })
      ).filter((tx) => tx.type === "DIVIDEND");
      expect(accADivsAfterRetry.map((tx) => toIsoDate(tx.date)).sort()).toEqual(
        ["2024-06-01", "2024-09-01"],
      );
      expect(accADripsAfterRetry).toHaveLength(2);
      expect(accBDivsAfterRetry.map((tx) => toIsoDate(tx.date)).sort()).toEqual(
        ["2024-06-01", "2024-09-01"],
      );

      // 2. Corrections preserved: edit Account B's June amount and re-sync -> zero duplicates, correction intact.
      const accBJune = accBDivsAfterRetry.find(
        (tx) => toIsoDate(tx.date) === "2024-06-01",
      )!;
      await updateTransaction(accBJune.id, {
        unitPrice: 1.07,
        notes: "Corrected broker payout",
      });

      const afterCorrectionSync = await importDividends("user-gap", "VT");
      expect(afterCorrectionSync).toEqual({ status: "ok", inserted: 0, skipped: 4 });
      const accBJuneAfter = await findTransactionById(accBJune.id, "user-gap");
      expect(accBJuneAfter).toMatchObject({
        unitPrice: 1.07,
        notes: "Corrected broker payout",
      });

      // 3. Finding 2: Delete Account B's older June payout while September still exists -> next sync restores June!
      await deleteTransaction(accBJune.id);
      const restoreRun = await importDividends("user-gap", "VT");
      expect(restoreRun.error).toBeUndefined();
      expect(restoreRun.inserted).toBe(1);
      expect(restoreRun.skipped).toBe(3);

      const accBDivsAfterRestore = (
        await findTransactions("user-gap", { accountId: accB.id, symbol: "VT" })
      ).filter((tx) => tx.type === "DIVIDEND");
      expect(
        accBDivsAfterRestore.map((tx) => toIsoDate(tx.date)).sort(),
      ).toEqual(["2024-06-01", "2024-09-01"]);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("does not let an ambiguous same-day date block unrelated payouts and handles repeated distinct eventIds safely", async () => {
    await openLocalD1();
    vi.stubEnv("NRA_TAX", "0.15");

    const acc = await createAccount("user-same-day", {
      name: "Schwab",
      currency: "USD",
    });
    await createTransactions([
      makeTx(acc.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: false,
      }),
    ]);

    // 1. Ambiguous 2024-09-15 must NOT block unrelated 2024-06-01 and 2024-12-01 payouts.
    const mixedFeed = [
      { exDate: day("2024-06-01"), amount: 1.0 },
      { exDate: day("2024-09-15"), amount: 0.5 },
      { exDate: day("2024-09-15"), amount: 0.5 },
      { exDate: day("2024-12-01"), amount: 1.2 },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      mixedFeed.filter((item) => !from || item.exDate >= from),
    );

    const mixedResult = await importDividends("user-same-day", "VT");
    expect(mixedResult.inserted).toBe(2);
    expect(mixedResult.error).toMatch(/ambiguous/i);
    expect(mixedResult.error).toContain("2024-09-15");

    const divsAfterMixed = (
      await findTransactions("user-same-day", { symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(divsAfterMixed.map((tx) => toIsoDate(tx.date)).sort()).toEqual([
      "2024-06-01",
      "2024-12-01",
    ]);

    // 2. After manually recording both equal 2024-09-15 payouts, rerunning sync clears the error with zero duplicates.
    await createTransactions([
      makeTx(acc.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-09-15"),
        quantity: 100,
        unitPrice: 0.5,
      }),
      makeTx(acc.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-09-15"),
        quantity: 100,
        unitPrice: 0.5,
      }),
    ]);

    const afterManual = await importDividends("user-same-day", "VT");
    expect(afterManual).toEqual({ status: "ok", inserted: 0, skipped: 4 });

    // 3. Same-day equal-amount payouts WITH distinct provider eventIds import once, rerun cleanly,
    //    preserve value corrections, and recover cleanly if one is deleted.
    const distinctIdFeed = [
      ...mixedFeed,
      { exDate: day("2025-03-15"), amount: 0.75, eventId: "div-reg-2025q1" },
      { exDate: day("2025-03-15"), amount: 0.75, eventId: "div-spec-2025q1" },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      distinctIdFeed.filter((item) => !from || item.exDate >= from),
    );

    const firstIdRun = await importDividends("user-same-day", "VT");
    expect(firstIdRun).toEqual({ status: "ok", inserted: 2, skipped: 4 });

    const secondIdRun = await importDividends("user-same-day", "VT");
    expect(secondIdRun).toEqual({ status: "ok", inserted: 0, skipped: 6 });

    // Edit one distinct-ID payout (value correction) and delete the other:
    // next sync must preserve the edited one and restore only the deleted one.
    const marchDivs = (
      await findTransactions("user-same-day", { symbol: "VT" })
    ).filter(
      (tx) => tx.type === "DIVIDEND" && toIsoDate(tx.date) === "2025-03-15",
    );
    expect(marchDivs).toHaveLength(2);
    await updateTransaction(defined(marchDivs[0]?.id), {
      unitPrice: 0.79,
      notes: "Adjusted regular payout",
    });
    await deleteTransaction(defined(marchDivs[1]?.id));

    const recoverOneIdRun = await importDividends("user-same-day", "VT");
    expect(recoverOneIdRun).toEqual({ status: "ok", inserted: 1, skipped: 5 });

    const marchDivsAfter = (
      await findTransactions("user-same-day", { symbol: "VT" })
    ).filter(
      (tx) => tx.type === "DIVIDEND" && toIsoDate(tx.date) === "2025-03-15",
    );
    expect(marchDivsAfter).toHaveLength(2);
    expect(
      marchDivsAfter.map((tx) => tx.unitPrice).sort((a, b) => a - b),
    ).toEqual([0.75, 0.79]);
  });

  it("handles replay after timeout, partial failures across two accounts, historical rows, provider eventIds, and ambiguous same-day payouts", async () => {
    const { binding } = await openLocalD1();
    vi.stubEnv("NRA_TAX", "0.15");

    const accA = await createAccount("user-1", {
      name: "Account A",
      currency: "USD",
    });
    const accB = await createAccount("user-1", {
      name: "Account B",
      currency: "USD",
    });

    await createTransactions([
      makeTx(accA.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
      makeTx(accB.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 50,
        unitPrice: 100,
        reinvestDividends: false,
      }),
      // Pre-migration historical dividend on 2024-06-01 for accA (no claim row in dividend_import_events).
      makeTx(accA.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 100,
        unitPrice: 1.0,
        notes: "Legacy imported dividend",
      }),
    ]);

    await savePrices("VT", "YAHOO", [
      { date: day("2024-06-03"), close: 120, currency: "USD" },
      { date: day("2024-09-02"), close: 130, currency: "USD" },
      { date: day("2024-12-16"), close: 140, currency: "USD" },
    ]);

    // 1. Partial failure across two accounts holding one symbol:
    //    accA commits cleanly while accB fails via trigger; retry skips accA and commits accB.
    await binding
      .prepare(
        `CREATE TRIGGER fail_acc_b_dividend
         BEFORE INSERT ON transactions
         WHEN NEW.account_id = '${accB.id}' AND NEW.type = 'DIVIDEND'
         BEGIN
           SELECT RAISE(ABORT, 'accB write timeout');
         END`,
      )
      .run();

    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-06-01"), amount: 1.0 },
      { exDate: day("2024-09-01"), amount: 1.2 },
    ]);

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const partial = await importDividends("user-1", "VT");
      expect(partial.error).toBe("Failed to save dividends");
      // accA skipped legacy 2024-06-01 and committed 2024-09-01 (+ DRIP); accB committed nothing.
      const accARowsAfterPartial = await findTransactions("user-1", {
        accountId: accA.id,
        symbol: "VT",
      });
      expect(
        accARowsAfterPartial.filter((r) => r.type === "DIVIDEND"),
      ).toHaveLength(2);
      expect(
        accARowsAfterPartial.filter((r) => r.type === "BUY" && r.isDrip),
      ).toHaveLength(1);
      const accBRowsAfterPartial = await findTransactions("user-1", {
        accountId: accB.id,
        symbol: "VT",
      });
      expect(
        accBRowsAfterPartial.filter((r) => r.type === "DIVIDEND"),
      ).toHaveLength(0);

      // Clear trigger and retry: accA is skipped (historical + claim), accB commits both dividends!
      await binding.prepare("DROP TRIGGER fail_acc_b_dividend").run();
      const retry = await importDividends("user-1", "VT");
      expect(retry.error).toBeUndefined();
      expect(retry.inserted).toBe(2);
      expect(retry.skipped).toBe(2);
    } finally {
      consoleSpy.mockRestore();
    }

    // 2. Replay after timeout: exact same eventKey called directly again returns false (verified claim).
    const replayKey = buildDividendImportEventKey({
      provider: "YAHOO",
      accountId: accA.id,
      instrumentType: "EQUITY",
      symbol: "VT",
      exDate: day("2024-09-01"),
      amount: 1.2,
    });
    expect(
      await saveDividendEvent(replayKey, [
        makeTx(accA.id, {
          type: "DIVIDEND",
          symbol: "VT",
          date: day("2024-09-01"),
          quantity: 100,
          unitPrice: 1.2,
        }),
      ]),
    ).toBe(false);

    // 3. Ambiguous same-day payouts without provider eventId (identical amounts) are rejected for review.
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-12-15"), amount: 0.75 },
      { exDate: day("2024-12-15"), amount: 0.75 },
    ]);
    const ambiguous = await importDividends("user-1", "VT");
    expect(ambiguous.inserted).toBe(0);
    expect(ambiguous.error).toMatch(/ambiguous/i);
    expect(ambiguous.error).toContain("2024-12-15");

    // 4. Same-day payouts WITH distinct provider eventIds commit cleanly even with identical amounts.
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-12-15"), amount: 0.75, eventId: "div-regular-2024q4" },
      { exDate: day("2024-12-15"), amount: 0.75, eventId: "div-special-2024q4" },
    ]);
    const withEventIds = await importDividends("user-1", "VT");
    expect(withEventIds.error).toBeUndefined();
    expect(withEventIds.inserted).toBe(4); // 2 payouts x 2 accounts
  });

  it("releases dividend import claims on deletion or identity-changing edits while preserving claims on value corrections", async () => {
    const { db } = await openLocalD1();
    const accA = await createAccount("user-1", {
      name: "Account A",
      currency: "USD",
    });
    const accB = await createAccount("user-1", {
      name: "Account B",
      currency: "USD",
    });

    const eventKey = buildDividendImportEventKey({
      provider: "YAHOO",
      accountId: accA.id,
      instrumentType: "EQUITY",
      symbol: "VT",
      exDate: day("2025-03-01"),
      amount: 1.5,
    });
    const payoutRow = makeTx(accA.id, {
      type: "DIVIDEND",
      symbol: "VT",
      date: day("2025-03-01"),
      quantity: 100,
      unitPrice: 1.5,
      nraTax: 0.15,
    });

    expect(await saveDividendEvent(eventKey, [payoutRow])).toBe(true);
    const [imported] = await findTransactions("user-1", { symbol: "VT" });

    // Editing amount/tax/notes preserves the claim so sync will not duplicate over the user's correction.
    await updateTransaction(defined(imported?.id), {
      unitPrice: 1.52,
      nraTax: 0.3,
      notes: "Corrected broker amount",
    });
    expect(
      await db
        .select()
        .from(dividendImportEvents)
        .where(eq(dividendImportEvents.eventKey, eventKey)),
    ).toHaveLength(1);
    expect(await saveDividendEvent(eventKey, [payoutRow])).toBe(false);

    // Deleting the imported payout cascades and removes the claim so re-import is NOT permanently blocked.
    await deleteTransaction(defined(imported?.id));
    expect(
      await db
        .select()
        .from(dividendImportEvents)
        .where(eq(dividendImportEvents.eventKey, eventKey)),
    ).toEqual([]);
    expect(await saveDividendEvent(eventKey, [payoutRow])).toBe(true);

    // Moving the imported payout to another account (identity change) releases the old claim atomically.
    const [reimported] = await findTransactions("user-1", { symbol: "VT" });
    await updateTransaction(defined(reimported?.id), { accountId: accB.id });
    expect(
      await db
        .select()
        .from(dividendImportEvents)
        .where(eq(dividendImportEvents.eventKey, eventKey)),
    ).toEqual([]);
    expect(await saveDividendEvent(eventKey, [payoutRow])).toBe(true);

    // Deleting the account cascades transactions and claims cleanly.
    await deleteAccount(accA.id, "user-1");
    expect(
      await db
        .select()
        .from(dividendImportEvents)
        .where(eq(dividendImportEvents.eventKey, eventKey)),
    ).toEqual([]);
  });

  it("prevents historical payment-date duplicates per account/symbol with visible warnings without letting claimed rows suppress recovery", async () => {
    await openLocalD1();
    vi.stubEnv("NRA_TAX", "0");

    const accA = await createAccount("user-paydate", {
      name: "Manual History",
      currency: "USD",
    });
    const accB = await createAccount("user-paydate", {
      name: "Fresh Account",
      currency: "USD",
    });

    await createTransactions([
      // Account A held VT from Jan 1 with manual/CSV dividends dated on payment dates (Mar 22, Jun 22).
      makeTx(accA.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
      }),
      makeTx(accA.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-03-22"),
        quantity: 100,
        unitPrice: 0.5,
      }),
      makeTx(accA.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-22"),
        quantity: 100,
        unitPrice: 0.6,
      }),
      // Account A also holds AAPL with no manual dividends -> cutoff must be per account AND per symbol.
      makeTx(accA.id, {
        symbol: "AAPL",
        date: day("2024-01-01"),
        quantity: 10,
        unitPrice: 180,
      }),
      // Account B held VT from Jan 1 with no manual dividends -> Account A's cutoff must not affect Account B.
      makeTx(accB.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 50,
        unitPrice: 100,
      }),
    ]);

    const vtFeed = [
      { exDate: day("2024-03-15"), amount: 0.5 },
      { exDate: day("2024-06-15"), amount: 0.6 },
      { exDate: day("2024-09-15"), amount: 0.7 },
    ];
    const aaplFeed = [{ exDate: day("2024-05-10"), amount: 0.25 }];
    vi.mocked(fetchDividends).mockImplementation(async (symbol, from) => {
      const feed = symbol === "AAPL" ? aaplFeed : vtFeed;
      return feed.filter((item) => !from || item.exDate >= from);
    });

    const firstVt = await importDividends("user-paydate", "VT");
    expect(firstVt.error).toBeUndefined();
    expect(firstVt.inserted).toBe(4); // Sep for A + Mar/Jun/Sep for B
    expect(firstVt.skipped).toBe(2); // Mar/Jun skipped for A
    expect(firstVt.warning).toMatch(/2024-03-15/);
    expect(firstVt.warning).toMatch(/1 more/);

    // Account A must NOT duplicate Mar 15 or Jun 15; only Sep 15 is added.
    const accADivs = (
      await findTransactions("user-paydate", { accountId: accA.id, symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(accADivs.map((tx) => toIsoDate(tx.date)).sort()).toEqual([
      "2024-03-22",
      "2024-06-22",
      "2024-09-15",
    ]);

    // Account B received all 3 payouts (claimed).
    const accBDivs = (
      await findTransactions("user-paydate", { accountId: accB.id, symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(accBDivs.map((tx) => toIsoDate(tx.date)).sort()).toEqual([
      "2024-03-15",
      "2024-06-15",
      "2024-09-15",
    ]);

    // Claimed rows on Account B must NOT act as an unclaimed cutoff: deleting Mar 15 restores Mar 15 cleanly.
    const accBMar = accBDivs.find((tx) => toIsoDate(tx.date) === "2024-03-15")!;
    await deleteTransaction(accBMar.id);

    const allResult = await importAllDividends("user-paydate");
    expect(allResult.errors).toEqual([]);
    expect(allResult.inserted).toBe(2); // Restored B's VT Mar 15 + A's AAPL May 10
    expect(allResult.warnings).toEqual([
      { symbol: "VT", warning: expect.stringContaining("2024-03-15") },
    ]);

    const accBDivsAfter = (
      await findTransactions("user-paydate", { accountId: accB.id, symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(accBDivsAfter.map((tx) => toIsoDate(tx.date)).sort()).toEqual([
      "2024-03-15",
      "2024-06-15",
      "2024-09-15",
    ]);
    const aaplDivs = (
      await findTransactions("user-paydate", { accountId: accA.id, symbol: "AAPL" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(aaplDivs.map((tx) => toIsoDate(tx.date))).toEqual(["2024-05-10"]);
  });

  it("keeps dividend import claims across date-only corrections without duplicate DRIP and releases claims on account/symbol/type changes or deletion", async () => {
    const { db } = await openLocalD1();
    vi.stubEnv("NRA_TAX", "0");

    const accA = await createAccount("user-date-edit", {
      name: "Primary",
      currency: "USD",
    });
    const accB = await createAccount("user-date-edit", {
      name: "Secondary",
      currency: "USD",
    });
    await createTransactions([
      makeTx(accA.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
    ]);
    await savePrices("VT", "YAHOO", [
      { date: day("2024-03-18"), close: 50, currency: "USD" },
    ]);

    const feed = [{ exDate: day("2024-03-15"), amount: 0.5 }];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      feed.filter((item) => !from || item.exDate >= from),
    );

    const first = await importDividends("user-date-edit", "VT");
    expect(first).toEqual({ status: "ok", inserted: 1, skipped: 0 });
    expect(await db.select().from(dividendImportEvents)).toHaveLength(1);

    const getVtRows = () =>
      findTransactions("user-date-edit", { accountId: accA.id, symbol: "VT" });
    const importedDiv = (await getVtRows()).find((tx) => tx.type === "DIVIDEND")!;
    const importedDrip = (await getVtRows()).find((tx) => tx.isDrip)!;

    // 1. Date-only correction on the dividend keeps the claim and skips cleanly on re-sync (no duplicate dividend or DRIP).
    await updateTransaction(importedDiv.id, { date: day("2024-03-22") });
    expect(await db.select().from(dividendImportEvents)).toHaveLength(1);
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 1,
    });
    expect((await getVtRows()).filter((tx) => tx.type === "DIVIDEND")).toHaveLength(1);
    expect((await getVtRows()).filter((tx) => tx.isDrip)).toHaveLength(1);

    // Also moving the DRIP buy to the payment date still avoids duplicating dividend or DRIP on re-sync.
    await updateTransaction(importedDrip.id, { date: day("2024-03-22") });
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 1,
    });
    expect((await getVtRows()).filter((tx) => tx.type === "DIVIDEND")).toHaveLength(1);
    expect((await getVtRows()).filter((tx) => tx.isDrip)).toHaveLength(1);

    // 2. Deleting a date-corrected payout cascades and releases its claim so sync restores it (without duplicating DRIP if DRIP remains on ex-date, or restoring both if DRIP was moved/deleted).
    await deleteTransaction(importedDrip.id);
    await deleteTransaction(importedDiv.id);
    expect(await db.select().from(dividendImportEvents)).toEqual([]);
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 0,
    });

    // 3. Changing symbol releases the claim so VT can re-import.
    const afterRestore1 = (await getVtRows()).find((tx) => tx.type === "DIVIDEND")!;
    await updateTransaction(afterRestore1.id, { symbol: "VTI" });
    expect(await db.select().from(dividendImportEvents)).toEqual([]);
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 0,
    });

    // 4. Changing type (DIVIDEND -> BUY) releases the claim so VT can re-import.
    const afterRestore2 = (await getVtRows()).find((tx) => tx.type === "DIVIDEND")!;
    await updateTransaction(afterRestore2.id, { type: "BUY" });
    expect(await db.select().from(dividendImportEvents)).toEqual([]);
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 0,
    });

    // 5. Moving account (accA -> accB) releases the claim so accA can re-import (accB has 0 shares so skips 1).
    const afterRestore3 = (await getVtRows()).find((tx) => tx.type === "DIVIDEND")!;
    await updateTransaction(afterRestore3.id, { accountId: accB.id });
    expect(await db.select().from(dividendImportEvents)).toEqual([]);
    expect(await importDividends("user-date-edit", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 1,
    });
    expect((await getVtRows()).filter((tx) => tx.type === "DIVIDEND")).toHaveLength(1);
    expect((await getVtRows()).filter((tx) => tx.isDrip)).toHaveLength(1);
  });

  it("defers later reinvesting payouts visibly after an ambiguous date until resolved (120 shares / 12 DRIP), while independent and non-reinvesting accounts continue", async () => {
    await openLocalD1();
    vi.stubEnv("NRA_TAX", "0");

    const accReinv = await createAccount("user-ambig-drip", {
      name: "Reinvesting",
      currency: "USD",
    });
    const accCash = await createAccount("user-ambig-drip", {
      name: "Cash Only",
      currency: "USD",
    });
    const accLater = await createAccount("user-ambig-drip", {
      name: "Later Buyer",
      currency: "USD",
    });

    await createTransactions([
      makeTx(accReinv.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
      makeTx(accCash.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 50,
        unitPrice: 100,
        reinvestDividends: false,
      }),
      makeTx(accLater.id, {
        symbol: "VT",
        date: day("2024-07-01"),
        quantity: 80,
        unitPrice: 100,
        reinvestDividends: true,
      }),
    ]);

    await savePrices("VT", "YAHOO", [
      { date: day("2024-06-03"), close: 10, currency: "USD" },
      { date: day("2024-09-02"), close: 10, currency: "USD" },
    ]);

    const feed = [
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-09-01"), amount: 1 },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      feed.filter((item) => !from || item.exDate >= from),
    );

    // 1. First sync: accReinv defers Sep 1 visibly; accCash (non-reinvesting) and accLater (bought after Jun 1) import Sep 1 immediately!
    const first = await importDividends("user-ambig-drip", "VT");
    expect(first.inserted).toBe(2);
    expect(first.error).toMatch(/2024-06-01/);
    expect(first.error).toMatch(/2024-09-01/);
    expect(first.error).toMatch(/deferred/i);

    const reinvAfterFirst = await findTransactions("user-ambig-drip", {
      accountId: accReinv.id,
      symbol: "VT",
    });
    expect(reinvAfterFirst.filter((tx) => tx.type === "DIVIDEND")).toEqual([]);
    expect(reinvAfterFirst.filter((tx) => tx.isDrip)).toEqual([]);

    const cashAfterFirst = await findTransactions("user-ambig-drip", {
      accountId: accCash.id,
      symbol: "VT",
    });
    expect(
      cashAfterFirst.filter((tx) => tx.type === "DIVIDEND").map((tx) => ({
        date: toIsoDate(tx.date),
        quantity: tx.quantity,
      })),
    ).toEqual([{ date: "2024-09-01", quantity: 50 }]);

    const laterAfterFirst = await findTransactions("user-ambig-drip", {
      accountId: accLater.id,
      symbol: "VT",
    });
    expect(
      laterAfterFirst.filter((tx) => tx.type === "DIVIDEND").map((tx) => ({
        date: toIsoDate(tx.date),
        quantity: tx.quantity,
      })),
    ).toEqual([{ date: "2024-09-01", quantity: 80 }]);
    expect(
      laterAfterFirst.filter((tx) => tx.isDrip).map((tx) => tx.quantity),
    ).toEqual([8]);

    // 2. Manually resolve June 1 on both accounts holding on June 1 (accReinv with 2x 10-share DRIPs, accCash dividends only).
    await createTransactions([
      makeTx(accReinv.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 100,
        unitPrice: 1,
      }),
      makeTx(accReinv.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 10,
        unitPrice: 10,
        isDrip: true,
      }),
      makeTx(accReinv.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 100,
        unitPrice: 1,
      }),
      makeTx(accReinv.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 10,
        unitPrice: 10,
        isDrip: true,
      }),
      makeTx(accCash.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 50,
        unitPrice: 1,
      }),
      makeTx(accCash.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-01"),
        quantity: 50,
        unitPrice: 1,
      }),
    ]);

    // 3. Re-sync: accReinv now imports Sep 1 with exact 120 shares and 12 DRIP shares, with zero errors or warnings.
    const second = await importDividends("user-ambig-drip", "VT");
    expect(second.error).toBeUndefined();
    expect(second.warning).toBeUndefined();
    expect(second.inserted).toBe(1);

    const reinvAfterSecond = await findTransactions("user-ambig-drip", {
      accountId: accReinv.id,
      symbol: "VT",
    });
    const sepDiv = reinvAfterSecond.find(
      (tx) => tx.type === "DIVIDEND" && toIsoDate(tx.date) === "2024-09-01",
    );
    const sepDrip = reinvAfterSecond.find(
      (tx) => tx.isDrip && toIsoDate(tx.date) === "2024-09-01",
    );
    expect(sepDiv).toMatchObject({ quantity: 120, unitPrice: 1 });
    expect(sepDrip).toMatchObject({ quantity: 12, unitPrice: 10, isDrip: true });

    // 4. Subsequent sync is completely idempotent.
    const third = await importDividends("user-ambig-drip", "VT");
    expect(third.error).toBeUndefined();
    expect(third.warning).toBeUndefined();
    expect(third.inserted).toBe(0);
  });

  it("prevents duplicate claims after date-only edits plus provider amount revisions using persisted original ex-date, while avoiding guesses on multi-payout groups", async () => {
    const { db } = await openLocalD1();
    vi.stubEnv("NRA_TAX", "0");

    const accA = await createAccount("user-revise", {
      name: "Primary",
      currency: "USD",
    });
    const accB = await createAccount("user-revise", {
      name: "Secondary",
      currency: "USD",
    });
    await createTransactions([
      makeTx(accA.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
    ]);
    await savePrices("VT", "YAHOO", [
      { date: day("2024-03-18"), close: 10, currency: "USD" },
      { date: day("2024-06-17"), close: 10, currency: "USD" },
      { date: day("2024-09-16"), close: 10, currency: "USD" },
    ]);

    let feed: { exDate: Date; amount: number; eventId?: string }[] = [
      { exDate: day("2024-03-15"), amount: 0.5 },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      feed.filter((item) => !from || item.exDate >= from),
    );

    // 1. Import Mar 15 ($0.50), then move dividend and DRIP to Mar 22.
    expect(await importDividends("user-revise", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 0,
    });
    const rowsAfterImport = await findTransactions("user-revise", {
      accountId: accA.id,
      symbol: "VT",
    });
    const marDiv = rowsAfterImport.find((tx) => tx.type === "DIVIDEND")!;
    const marDrip = rowsAfterImport.find((tx) => tx.isDrip)!;
    await updateTransaction(marDiv.id, { date: day("2024-03-22") });
    await updateTransaction(marDrip.id, { date: day("2024-03-22") });

    // Same feed still skips cleanly.
    expect(await importDividends("user-revise", "VT")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 1,
    });

    // 2. Provider revises Mar 15 amount ($0.50 -> $0.25): must NOT add a second dividend or second DRIP.
    feed = [{ exDate: day("2024-03-15"), amount: 0.25 }];
    const afterRevision = await importDividends("user-revise", "VT");
    expect(afterRevision).toEqual({ status: "ok", inserted: 0, skipped: 1 });
    expect(await importDividends("user-revise", "VT")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 1,
    });

    const accARows = await findTransactions("user-revise", {
      accountId: accA.id,
      symbol: "VT",
    });
    expect(accARows.filter((tx) => tx.type === "DIVIDEND")).toHaveLength(1);
    expect(accARows.filter((tx) => tx.isDrip)).toHaveLength(1);
    expect(await db.select().from(dividendImportEvents)).toHaveLength(1);

    // 3. Independent Account B holding VT without a claim still receives the Mar 15 ($0.25) payout (scoped by account).
    await createTransactions([
      makeTx(accB.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 40,
        unitPrice: 100,
        reinvestDividends: false,
      }),
    ]);
    expect(await importDividends("user-revise", "VT")).toEqual({ status: "ok",
      inserted: 1,
      skipped: 1,
    });
    const accBDivs = (
      await findTransactions("user-revise", { accountId: accB.id, symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(accBDivs).toHaveLength(1);
    expect(accBDivs[0]).toMatchObject({
      date: day("2024-03-15"),
      quantity: 40,
      unitPrice: 0.25,
    });

    // 4. Multi-payout same-day group without eventIds: import both Jun 15 payouts, move one to Jun 22,
    //    then revise its amount -> must report ambiguous and defer Sep 15 instead of guessing/duplicating.
    feed = [
      { exDate: day("2024-03-15"), amount: 0.25 },
      { exDate: day("2024-06-15"), amount: 0.5 },
      { exDate: day("2024-06-15"), amount: 1.25 },
    ];
    expect(await importDividends("user-revise", "VT")).toEqual({ status: "ok",
      inserted: 4,
      skipped: 2,
    });
    const accAJunHalf = (
      await findTransactions("user-revise", { accountId: accA.id, symbol: "VT" })
    ).find(
      (tx) =>
        tx.type === "DIVIDEND" &&
        toIsoDate(tx.date) === "2024-06-15" &&
        tx.unitPrice === 0.5,
    )!;
    await updateTransaction(accAJunHalf.id, { date: day("2024-06-22") });

    feed = [
      { exDate: day("2024-03-15"), amount: 0.25 },
      { exDate: day("2024-06-15"), amount: 0.25 },
      { exDate: day("2024-06-15"), amount: 1.25 },
      { exDate: day("2024-09-15"), amount: 1.0 },
    ];
    const multiRevised = await importDividends("user-revise", "VT");
    expect(multiRevised.error).toMatch(/2024-06-15/);
    expect(multiRevised.error).toMatch(/2024-09-15/);
    // accA must NOT duplicate Jun 15 or prematurely import Sep 15.
    const accADivsAfterMulti = (
      await findTransactions("user-revise", { accountId: accA.id, symbol: "VT" })
    ).filter((tx) => tx.type === "DIVIDEND");
    expect(accADivsAfterMulti).toHaveLength(3);
    expect(
      accADivsAfterMulti.some((tx) => toIsoDate(tx.date) === "2024-09-15"),
    ).toBe(false);

    // 5. Distinct provider eventIds keep exact identity even after date edit + amount revision.
    const accC = await createAccount("user-revise", {
      name: "EventIds",
      currency: "USD",
    });
    await createTransactions([
      makeTx(accC.id, {
        symbol: "VTI",
        date: day("2024-01-01"),
        quantity: 50,
        unitPrice: 100,
        reinvestDividends: false,
      }),
    ]);
    let vtiFeed = [
      { exDate: day("2024-06-15"), amount: 0.5, eventId: "vti-reg" },
      { exDate: day("2024-06-15"), amount: 0.5, eventId: "vti-spec" },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (symbol, from) => {
      const source = symbol === "VTI" ? vtiFeed : feed;
      return source.filter((item) => !from || item.exDate >= from);
    });
    expect(await importDividends("user-revise", "VTI")).toEqual({ status: "ok",
      inserted: 2,
      skipped: 0,
    });
    const vtiDivs = (
      await findTransactions("user-revise", { accountId: accC.id, symbol: "VTI" })
    ).filter((tx) => tx.type === "DIVIDEND");
    await updateTransaction(defined(vtiDivs[0]?.id), { date: day("2024-06-22") });
    vtiFeed = [
      { exDate: day("2024-06-15"), amount: 0.25, eventId: "vti-reg" },
      { exDate: day("2024-06-15"), amount: 0.5, eventId: "vti-spec" },
    ];
    expect(await importDividends("user-revise", "VTI")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 2,
    });
  });

  it("keeps later affected DRIP payouts deferred across partial payment-date entries and unrelated later manual payouts until exact interval cash is reconciled (including combined legacy payouts)", async () => {
    await openLocalD1();
    vi.stubEnv("NRA_TAX", "0");

    await savePrices("VT", "YAHOO", [
      { date: day("2024-06-03"), close: 10, currency: "USD" },
      { date: day("2024-09-02"), close: 10, currency: "USD" },
      { date: day("2024-12-02"), close: 10, currency: "USD" },
    ]);

    const junSepFeed = [
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-09-01"), amount: 1 },
    ];
    let currentFeed = junSepFeed;
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      currentFeed.filter((item) => !from || item.exDate >= from),
    );

    // Scenario 1: Partial payment-date entry (Jun 8) must keep Sep 1 deferred; completing Jun 8 resolves to 120 shares / 12 DRIP and reruns cleanly.
    const accPartialPay = await createAccount("user-partial-pay", {
      name: "Partial PayDate",
      currency: "USD",
    });
    await createTransactions([
      makeTx(accPartialPay.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
    ]);

    const first = await importDividends("user-partial-pay", "VT");
    expect(first.inserted).toBe(0);
    expect(first.error).toMatch(/2024-06-01/);
    expect(first.error).toMatch(/2024-09-01/);

    // Record ONLY 1 of 2 June payouts (and its DRIP) on payment date Jun 8.
    await createTransactions([
      makeTx(accPartialPay.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-08"),
        quantity: 100,
        unitPrice: 1,
      }),
      makeTx(accPartialPay.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2024-06-08"),
        quantity: 10,
        unitPrice: 10,
        isDrip: true,
      }),
    ]);

    const afterPartialPay = await importDividends("user-partial-pay", "VT");
    expect(afterPartialPay.inserted).toBe(0);
    expect(afterPartialPay.error).toMatch(/2024-06-01/);
    expect(afterPartialPay.error).toMatch(/2024-09-01/);
    expect(
      (await findTransactions("user-partial-pay", { symbol: "VT" })).filter(
        (tx) => toIsoDate(tx.date) === "2024-09-01",
      ),
    ).toEqual([]);

    // Now add the second June payout + DRIP on Jun 8 -> September imports at 120 shares / 12 DRIP!
    await createTransactions([
      makeTx(accPartialPay.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-06-08"),
        quantity: 100,
        unitPrice: 1,
      }),
      makeTx(accPartialPay.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2024-06-08"),
        quantity: 10,
        unitPrice: 10,
        isDrip: true,
      }),
    ]);

    const afterFullPay = await importDividends("user-partial-pay", "VT");
    expect(afterFullPay.error).toBeUndefined();
    expect(afterFullPay.warning).toBeUndefined();
    expect(afterFullPay.inserted).toBe(1);
    const partialPayRows = await findTransactions("user-partial-pay", {
      symbol: "VT",
    });
    expect(
      partialPayRows.find(
        (tx) => tx.type === "DIVIDEND" && toIsoDate(tx.date) === "2024-09-01",
      ),
    ).toMatchObject({ quantity: 120, unitPrice: 1 });
    expect(
      partialPayRows.find(
        (tx) => tx.isDrip && toIsoDate(tx.date) === "2024-09-01",
      ),
    ).toMatchObject({ quantity: 12, unitPrice: 10, isDrip: true });

    // Rerun adds nothing.
    expect(await importDividends("user-partial-pay", "VT")).toEqual({ status: "ok",
      inserted: 0,
      skipped: 3,
    });

    // Scenario 2: Combined legacy payout (single 100 @ $2 + 20 DRIP on Jun 1 and Jun 8) reconciles cash total and imports Sep 1 at 120 shares / 12 DRIP.
    for (const [suffix, recordedDate] of [
      ["ex", "2024-06-01"],
      ["pay", "2024-06-08"],
    ] as const) {
      const userId = `user-combined-${suffix}`;
      const acc = await createAccount(userId, {
        name: `Combined ${suffix}`,
        currency: "USD",
      });
      await createTransactions([
        makeTx(acc.id, {
          symbol: "VT",
          date: day("2024-01-01"),
          quantity: 100,
          unitPrice: 100,
          reinvestDividends: true,
        }),
        makeTx(acc.id, {
          type: "DIVIDEND",
          symbol: "VT",
          date: day(recordedDate),
          quantity: 100,
          unitPrice: 2,
        }),
        makeTx(acc.id, {
          type: "BUY",
          symbol: "VT",
          date: day(recordedDate),
          quantity: 20,
          unitPrice: 10,
          isDrip: true,
        }),
      ]);

      const combinedRes = await importDividends(userId, "VT");
      expect(combinedRes.error).toBeUndefined();
      expect(combinedRes.warning).toBeUndefined();
      expect(combinedRes.inserted).toBe(1);

      const rows = await findTransactions(userId, { symbol: "VT" });
      expect(
        rows.find(
          (tx) => tx.type === "DIVIDEND" && toIsoDate(tx.date) === "2024-09-01",
        ),
      ).toMatchObject({ quantity: 120, unitPrice: 1 });
      expect(
        rows.find((tx) => tx.isDrip && toIsoDate(tx.date) === "2024-09-01"),
      ).toMatchObject({ quantity: 12, unitPrice: 10, isDrip: true });

      expect(await importDividends(userId, "VT")).toEqual({ status: "ok",
        inserted: 0,
        skipped: 3,
      });
    }

    // Scenario 3: Unrelated later manual payout (Sep 1 recorded while Jun 1 is still missing) must keep Dec 1 deferred.
    currentFeed = [...junSepFeed, { exDate: day("2024-12-01"), amount: 1 }];
    const accLaterManual = await createAccount("user-later-manual", {
      name: "Later Manual",
      currency: "USD",
    });
    await createTransactions([
      makeTx(accLaterManual.id, {
        symbol: "VT",
        date: day("2024-01-01"),
        quantity: 100,
        unitPrice: 100,
        reinvestDividends: true,
      }),
      makeTx(accLaterManual.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2024-09-01"),
        quantity: 100,
        unitPrice: 1,
      }),
      makeTx(accLaterManual.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2024-09-01"),
        quantity: 10,
        unitPrice: 10,
        isDrip: true,
      }),
    ]);

    const laterManualRes = await importDividends("user-later-manual", "VT");
    expect(laterManualRes.inserted).toBe(0);
    expect(laterManualRes.error).toMatch(/2024-06-01/);
    expect(laterManualRes.error).toMatch(/2024-12-01/);
    expect(laterManualRes.error).toMatch(/deferred/i);
    expect(
      (await findTransactions("user-later-manual", { symbol: "VT" })).filter(
        (tx) => toIsoDate(tx.date) === "2024-12-01",
      ),
    ).toEqual([]);
  });

  it("findForeignRateDates adds the settlement date of each sale without repeating dates", async () => {
    await openLocalD1();
    const usdAccount = await createAccount("u", {
      name: "USD Broker",
      currency: "USD",
    });
    await createTransactions([
      makeTx(usdAccount.id, {
        type: "BUY",
        symbol: "VT",
        date: day("2025-08-01"),
      }),
      makeTx(usdAccount.id, {
        type: "SELL",
        symbol: "VT",
        date: day("2025-08-01"),
      }),
      makeTx(usdAccount.id, {
        type: "DIVIDEND",
        symbol: "VT",
        date: day("2025-08-04"),
      }),
    ]);

    const dates = await findForeignRateDates("u");
    expect(dates.get("USD")?.map(toIsoDate)).toEqual([
      "2025-08-01",
      "2025-08-04",
    ]);
  });

  it("executes account, transaction, and batch-import Server Actions end-to-end against local D1", async () => {
    await openLocalD1();
    await savePtaxRates([
      { date: day("2025-01-01"), currency: "USD", buyRate: 5.0, sellRate: 5.1 },
      { date: day("2025-01-02"), currency: "USD", buyRate: 5.2, sellRate: 5.3 },
    ]);

    const toForm = (fields: Record<string, string>) => {
      const fd = new FormData();
      for (const [key, value] of Object.entries(fields)) fd.append(key, value);
      return fd;
    };

    // 1. createAccountAction creates the default user and account on a fresh D1 DB.
    await expect(
      createAccountAction(
        { ok: true },
        toForm({ name: "Action Broker", currency: "USD" }),
      ),
    ).rejects.toThrow(/redirect:\/accounts\//);

    const [createdAccount] = await findAccounts("default");
    expect(createdAccount).toMatchObject({
      name: "Action Broker",
      currency: "USD",
    });

    // 2. updateAccountAction updates the account.
    await expect(
      updateAccountAction(
        defined(createdAccount?.id),
        { ok: true },
        toForm({ name: "Action Broker Updated", currency: "USD" }),
      ),
    ).rejects.toThrow(`redirect:/accounts/${createdAccount?.id}`);

    // 3. createTransactionAction stores the transaction + PTAX snapshot from local D1.
    await expect(
      createTransactionAction(
        defined(createdAccount?.id),
        { ok: true },
        toForm({
          type: "BUY",
          symbol: "acme",
          date: "2025-01-01",
          quantity: "10",
          unitPrice: "100",
          fee: "0",
        }),
      ),
    ).rejects.toThrow(`redirect:/accounts/${createdAccount?.id}`);

    const [createdTx] = await findTransactions("default", { symbol: "ACME" });
    expect(createdTx).toMatchObject({
      symbol: "ACME",
      quantity: 10,
      fxSnapshots: { "USD/BRL": { source: "PTAX", buy: 5.0, sell: 5.1 } },
    });

    // 4. updateTransactionAction refreshes PTAX snapshot when date changes.
    await expect(
      updateTransactionAction(
        defined(createdTx?.id),
        { ok: true },
        toForm({
          accountId: defined(createdAccount?.id),
          type: "BUY",
          symbol: "ACME",
          date: "2025-01-02",
          quantity: "12",
          unitPrice: "100",
          fee: "0",
        }),
      ),
    ).rejects.toThrow(`redirect:/accounts/${createdAccount?.id}`);

    const updatedTx = await findTransactionById(defined(createdTx?.id), "default");
    expect(updatedTx).toMatchObject({
      quantity: 12,
      fxSnapshots: { "USD/BRL": { source: "PTAX", buy: 5.2, sell: 5.3 } },
    });

    // 5. batchImportAction imports CSV rows with explicit rowOrder against local D1.
    const importRes = await batchImportAction(
      [
        "type,symbol,date,quantity,currency,unitprice,fee,account",
        "SELL,ACME,2025-01-02,10,USD,160,0,Action Broker Updated",
        "BUY,ACME,2025-01-02,10,USD,150,0,Action Broker Updated",
      ].join("\n"),
      "newest-first",
    );
    expect(importRes).toMatchObject({ imported: 2, failed: 0 });

    // 6. deleteTransactionAction & deleteAccountAction clean up cleanly.
    await expect(deleteTransactionAction(defined(createdTx?.id))).rejects.toThrow(
      `redirect:/accounts/${createdAccount?.id}`,
    );
    expect(await findTransactionById(defined(createdTx?.id), "default")).toBeNull();

    await expect(deleteAccountAction(defined(createdAccount?.id))).rejects.toThrow(
      "redirect:/accounts",
    );
    expect(await findAccounts("default")).toEqual([]);
  });
});
