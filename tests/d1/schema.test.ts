import { asc, eq, inArray, isNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { chunkForSql, D1_MAX_BOUND_PARAMETERS } from "@/data/batch";
import {
  createDatabase,
  DEFAULT_USER_NAME,
  getDb,
  seedDefaultUser,
  setTestDbResolver,
} from "@/data/db";
import {
  accounts,
  createId,
  fxRateHistory,
  priceHistory,
  symbols,
  transactions,
  users,
} from "@/data/schema";
import { getCurrentUserId } from "@/data/user";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import {
  createLocalD1,
  listMigrationFiles,
  runWranglerMigrationsLocal,
  withDisposableTempDir,
  wranglerPersistStatePath,
  type LocalD1Handle,
} from "./setup";
import { defined } from "../../src/domain/required";

const handles: LocalD1Handle[] = [];

async function openLocalD1(
  options: Parameters<typeof createLocalD1>[0] = {},
): Promise<LocalD1Handle> {
  const handle = await createLocalD1(options);
  handles.push(handle);
  return handle;
}

/**
 * Asserts a promise rejects and that the combined error + `.cause` chain
 * matches `pattern` (Drizzle wraps underlying SQLite/D1 errors in `.cause`).
 */
async function expectSqliteError(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, "Expected promise to reject").toBeDefined();
  const messages: string[] = [];
  let current: unknown = caught;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  expect(messages.join("\n")).toMatch(pattern);
}

afterEach(async () => {
  setTestDbResolver(null);
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.dispose();
  }
});

describe("D1 test harness & real Wrangler migrations", () => {
  it("fails when querying or seeding an uninitialized database", async () => {
    const { db } = await openLocalD1({ migrate: false });

    await expectSqliteError(db.select().from(users), /no such table: users/i);
    await expectSqliteError(
      db.select().from(transactions),
      /no such table: transactions/i,
    );
    await expectSqliteError(seedDefaultUser(db), /no such table: users/i);
  });

  it("applies real migrations with Wrangler twice with zero pending migrations on repeat and no DDL seed", async () => {
    const migrationFiles = await listMigrationFiles();
    expect(migrationFiles.length).toBeGreaterThanOrEqual(1);
    expect(migrationFiles.every((file) => file.endsWith(".sql"))).toBe(true);

    await withDisposableTempDir(async (persistDir) => {
      const firstRun = await runWranglerMigrationsLocal(persistDir);
      expect(firstRun.stdout).toContain(migrationFiles[0]);

      const secondRun = await runWranglerMigrationsLocal(persistDir);
      expect(secondRun.stdout).toMatch(/no migrations to apply/i);

      const { binding, db } = await openLocalD1({
        migrate: false,
        persistPath: wranglerPersistStatePath(persistDir),
      });

      const appliedRows = await binding
        .prepare("SELECT name FROM d1_migrations ORDER BY id ASC")
        .all<{ name: string }>();
      expect(appliedRows.results.map((r) => r.name)).toEqual(migrationFiles);

      const tables = await binding
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        )
        .all<{ name: string }>();
      const tableNames = tables.results.map((r) => r.name);
      expect(tableNames).toEqual(
        expect.arrayContaining([
          "users",
          "accounts",
          "transactions",
          "price_history",
          "fx_rate_history",
          "symbols",
          "tesouro_bonds",
          "d1_migrations",
        ]),
      );

      // Seed must stay separate from DDL so imported installations retain their source user.
      const existingUsers = await db.select().from(users);
      expect(existingUsers).toEqual([]);

      // Verify expected indexes exist on the migrated database.
      const indexes = await binding
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        )
        .all<{ name: string }>();
      const indexNames = indexes.results.map((r) => r.name);
      expect(indexNames).toEqual(
        expect.arrayContaining([
          "transactions_id_unique",
          "transactions_account_date_created_seq_idx",
          "transactions_symbol_idx",
          "price_history_symbol_provider_date_uidx",
          "fx_rate_history_date_currency_source_uidx",
          "fx_rate_history_currency_source_idx",
          "tesouro_bonds_title_idx",
          "tesouro_bonds_base_date_idx",
        ]),
      );
    });
  });

  it("resolves getDb() lazily per invocation via the test-only resolver and supports schema-aware queries", async () => {
    const first = await openLocalD1({ migrate: true, seed: true });
    const second = await openLocalD1({ migrate: true, seed: false });

    let resolverCalls = 0;
    let activeBinding = first.binding;
    setTestDbResolver(() => {
      resolverCalls++;
      return activeBinding;
    });

    const db1 = getDb();
    expect(resolverCalls).toBe(1);
    const firstUsers = await db1.query.users.findMany({
      with: { accounts: true },
    });
    expect(firstUsers).toHaveLength(1);
    expect(firstUsers[0]?.id).toBe(getCurrentUserId());
    expect(firstUsers[0]?.accounts).toEqual([]);

    // Switching the resolver binding takes effect immediately on the next getDb() call.
    activeBinding = second.binding;
    const db2 = getDb();
    expect(resolverCalls).toBe(2);
    expect(await db2.select().from(users)).toEqual([]);

    // Direct createDatabase(binding) also returns a schema-aware Drizzle instance.
    const directDb = createDatabase(first.binding);
    expect(await directDb.query.users.findMany()).toHaveLength(1);

    // Clearing the test resolver restores Cloudflare context lookup (fails outside Worker request).
    setTestDbResolver(null);
    expect(() => getDb()).toThrow();
  });

  it("blocks configuring the test resolver in production outside Vitest", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV =
        "production";
      delete process.env.VITEST;

      expect(() =>
        setTestDbResolver(() => {
          throw new Error("should not be called");
        }),
      ).toThrow(/cannot be configured in production/i);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
    }
  });
});

describe("Fresh-install seed vs imported installations", () => {
  it("seeds user default idempotently on fresh installations only", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: false });
    const firstDate = new Date("2026-01-01T00:00:00.000Z");
    const laterDate = new Date("2026-06-01T12:34:56.789Z");

    expect(await seedDefaultUser(db, firstDate)).toBe(true);
    expect(await seedDefaultUser(db, laterDate)).toBe(false);

    const rows = await db.select().from(users);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: "default",
      name: DEFAULT_USER_NAME,
      createdAt: firstDate,
    });
  });

  it("preserves an imported source user without adding default or overwriting timestamps", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: false });
    const originalDate = new Date("2023-05-10T14:22:33.456Z");

    await db.insert(users).values({
      id: "cm000000000000000000source",
      name: "Imported Owner",
      createdAt: originalDate,
    });

    expect(await seedDefaultUser(db)).toBe(false);

    const rows = await db.select().from(users);
    expect(rows).toEqual([
      {
        id: "cm000000000000000000source",
        name: "Imported Owner",
        createdAt: originalDate,
      },
    ]);

    // Imported default user with historical timestamp & custom name is also retained untouched
    const importedDefault = await openLocalD1({ migrate: true, seed: false });
    await importedDefault.db.insert(users).values({
      id: "default",
      name: "Legacy Owner",
      createdAt: originalDate,
    });
    expect(await seedDefaultUser(importedDefault.db)).toBe(false);
    expect(await importedDefault.db.select().from(users)).toEqual([
      {
        id: "default",
        name: "Legacy Owner",
        createdAt: originalDate,
      },
    ]);
  });
});

describe("D1 SQLite schema constraints, types, and round-trips", () => {
  it("enforces foreign key rejection and cascading deletes", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: false });

    // Reject Account pointing to missing User
    await expectSqliteError(
      db.insert(accounts).values({
        name: "Orphan Account",
        currency: "USD",
        userId: "nonexistent-user",
      }),
      /FOREIGN KEY constraint failed/i,
    );

    await db.insert(users).values({ id: "u1", name: "User 1" });
    await db.insert(users).values({ id: "u2", name: "User 2" });

    const [acc1] = await db
      .insert(accounts)
      .values({ name: "IBKR", currency: "USD", userId: "u1" })
      .returning();
    const [acc2] = await db
      .insert(accounts)
      .values({ name: "Broker 2", currency: "BRL", userId: "u1" })
      .returning();
    const [accOther] = await db
      .insert(accounts)
      .values({ name: "Other User Acc", currency: "EUR", userId: "u2" })
      .returning();

    // Reject Transaction pointing to missing Account
    await expectSqliteError(
      db.insert(transactions).values({
        type: "BUY",
        symbol: "AAPL",
        date: new Date("2025-01-10T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 185.5,
        accountId: "nonexistent-account",
      }),
      /FOREIGN KEY constraint failed/i,
    );

    await db.insert(transactions).values([
      {
        type: "BUY",
        symbol: "AAPL",
        date: new Date("2025-01-10T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 185.5,
        accountId: defined(acc1?.id),
      },
      {
        type: "BUY",
        symbol: "PETR4.SA",
        date: new Date("2025-01-10T00:00:00.000Z"),
        quantity: 100,
        unitPrice: 36.2,
        accountId: defined(acc2?.id),
      },
      {
        type: "BUY",
        symbol: "VWCE.DE",
        date: new Date("2025-01-10T00:00:00.000Z"),
        quantity: 5,
        unitPrice: 120,
        accountId: defined(accOther?.id),
      },
    ]);

    // Deleting acc1 cascades only acc1's transactions
    await db.delete(accounts).where(eq(accounts.id, defined(acc1?.id)));
    expect(
      await db
        .select()
        .from(transactions)
        .where(eq(transactions.accountId, defined(acc1?.id))),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(transactions)
        .where(eq(transactions.accountId, defined(acc2?.id))),
    ).toHaveLength(1);

    // Deleting u1 cascades remaining accounts and transactions, leaving u2 untouched
    await db.delete(users).where(eq(users.id, "u1"));
    expect(await db.select().from(accounts)).toHaveLength(1);
    expect(await db.select().from(transactions)).toHaveLength(1);
    expect((await db.select().from(transactions))[0]?.accountId).toBe(
      defined(accOther?.id),
    );
  });

  it("enforces uniqueness on transaction id, price history composite key, FX composite key, and symbol ticker", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: true });
    const [acc] = await db
      .insert(accounts)
      .values({ name: "Main", currency: "USD", userId: "default" })
      .returning();

    const tradeDate = new Date("2025-02-03T00:00:00.000Z");

    // Transaction public ID uniqueness
    await db.insert(transactions).values({
      id: "tx-unique-1",
      type: "BUY",
      symbol: "AAPL",
      date: tradeDate,
      quantity: 1,
      unitPrice: 200,
      accountId: defined(acc?.id),
    });
    await expectSqliteError(
      db.insert(transactions).values({
        id: "tx-unique-1",
        type: "BUY",
        symbol: "AAPL",
        date: tradeDate,
        quantity: 2,
        unitPrice: 201,
        accountId: defined(acc?.id),
      }),
      /UNIQUE constraint failed: transactions\.id/i,
    );

    // PriceHistory (symbol, instrumentProvider, date) uniqueness + provider isolation
    await db.insert(priceHistory).values({
      symbol: "SHARED_SYM",
      instrumentProvider: "YAHOO",
      date: tradeDate,
      close: 100.25,
      currency: "USD",
      dividendAdjusted: true,
    });
    await expectSqliteError(
      db.insert(priceHistory).values({
        symbol: "SHARED_SYM",
        instrumentProvider: "YAHOO",
        date: tradeDate,
        close: 101.0,
        currency: "USD",
      }),
      /UNIQUE constraint failed: price_history\.symbol, price_history\.instrument_provider, price_history\.date/i,
    );
    // Different provider on the same symbol+date is allowed
    await db.insert(priceHistory).values({
      symbol: "SHARED_SYM",
      instrumentProvider: "TESOURO",
      date: tradeDate,
      close: 1500.5,
      currency: "BRL",
      dividendAdjusted: false,
    });
    expect(await db.select().from(priceHistory)).toHaveLength(2);

    // FxRateHistory (date, currency, source) uniqueness + source isolation
    await db.insert(fxRateHistory).values({
      date: tradeDate,
      currency: "USD",
      source: "PTAX",
      buyRate: 5.7123,
      sellRate: 5.7129,
    });
    await expectSqliteError(
      db.insert(fxRateHistory).values({
        date: tradeDate,
        currency: "USD",
        source: "PTAX",
        buyRate: 5.8,
        sellRate: 5.81,
      }),
      /UNIQUE constraint failed: fx_rate_history\.date, fx_rate_history\.currency, fx_rate_history\.source/i,
    );
    // Different source on the same date+currency is allowed
    await db.insert(fxRateHistory).values({
      date: tradeDate,
      currency: "USD",
      source: "ECB",
      buyRate: 5.72,
      sellRate: 5.72,
    });
    expect(await db.select().from(fxRateHistory)).toHaveLength(2);

    // Symbol ticker uniqueness
    await db.insert(symbols).values({
      ticker: "SGOV",
      name: "iShares 0-3 Month Treasury Bond ETF",
      exchange: "NYSEArca",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      withholdingRefundable: true,
    });
    await expectSqliteError(
      db.insert(symbols).values({
        ticker: "SGOV",
        name: "Duplicate",
      }),
      /UNIQUE constraint failed: symbols\.ticker/i,
    );
  });

  it("enforces checked 0/1 booleans and valid JSON object / SQL NULL for fxSnapshots", async () => {
    const { binding, db } = await openLocalD1({ migrate: true, seed: true });
    const [acc] = await db
      .insert(accounts)
      .values({ name: "Broker", currency: "USD", userId: "default" })
      .returning();

    const nowMs = Date.UTC(2025, 0, 15, 12, 0, 0);

    // Invalid boolean value in transactions.reinvest_dividends
    await expect(
      binding
        .prepare(
          `INSERT INTO transactions (
            id, type, symbol, instrument_type, instrument_provider, date,
            quantity, unit_price, fee, reinvest_dividends, is_drip,
            account_id, created_at, updated_at
          ) VALUES (?, 'BUY', 'AAPL', 'EQUITY', 'YAHOO', ?, 1, 100, 0, 2, 0, ?, ?, ?)`,
        )
        .bind(createId(), nowMs, defined(acc?.id), nowMs, nowMs)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // Invalid boolean value in transactions.is_drip
    await expect(
      binding
        .prepare(
          `INSERT INTO transactions (
            id, type, symbol, instrument_type, instrument_provider, date,
            quantity, unit_price, fee, reinvest_dividends, is_drip,
            account_id, created_at, updated_at
          ) VALUES (?, 'BUY', 'AAPL', 'EQUITY', 'YAHOO', ?, 1, 100, 0, 0, -1, ?, ?, ?)`,
        )
        .bind(createId(), nowMs, defined(acc?.id), nowMs, nowMs)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // Invalid JSON text and literal JSON "null" string in fx_snapshots are rejected
    await expect(
      binding
        .prepare(
          `INSERT INTO transactions (
            id, type, symbol, instrument_type, instrument_provider, date,
            quantity, unit_price, fee, fx_snapshots, reinvest_dividends, is_drip,
            account_id, created_at, updated_at
          ) VALUES (?, 'BUY', 'AAPL', 'EQUITY', 'YAHOO', ?, 1, 100, 0, '{bad-json', 0, 0, ?, ?, ?)`,
        )
        .bind(createId(), nowMs, defined(acc?.id), nowMs, nowMs)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    await expect(
      binding
        .prepare(
          `INSERT INTO transactions (
            id, type, symbol, instrument_type, instrument_provider, date,
            quantity, unit_price, fee, fx_snapshots, reinvest_dividends, is_drip,
            account_id, created_at, updated_at
          ) VALUES (?, 'BUY', 'AAPL', 'EQUITY', 'YAHOO', ?, 1, 100, 0, 'null', 0, 0, ?, ?, ?)`,
        )
        .bind(createId(), nowMs, defined(acc?.id), nowMs, nowMs)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // Invalid boolean in price_history.dividend_adjusted
    await expect(
      binding
        .prepare(
          `INSERT INTO price_history (
            id, symbol, instrument_provider, date, close, currency, dividend_adjusted
          ) VALUES (?, 'AAPL', 'YAHOO', ?, 200, 'USD', 2)`,
        )
        .bind(createId(), nowMs)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // Invalid boolean in symbols.withholding_refundable
    await expect(
      binding
        .prepare(
          `INSERT INTO symbols (
            ticker, instrument_type, instrument_provider, withholding_refundable
          ) VALUES ('BADBOOL', 'EQUITY', 'YAHOO', 5)`,
        )
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // SQLite DEFAULT false satisfies CHECK(... IN (0, 1)) and reads back as false / integer 0
    await binding
      .prepare(`INSERT INTO symbols (ticker) VALUES ('RAW_DEFAULT_SYM')`)
      .run();
    const rawSym = await binding
      .prepare(
        `SELECT withholding_refundable AS val, typeof(withholding_refundable) AS typ
         FROM symbols WHERE ticker = 'RAW_DEFAULT_SYM'`,
      )
      .first<{ val: number; typ: string }>();
    expect(rawSym).toEqual({ val: 0, typ: "integer" });
    const [drizzleSym] = await db
      .select()
      .from(symbols)
      .where(eq(symbols.ticker, "RAW_DEFAULT_SYM"));
    expect(drizzleSym?.withholdingRefundable).toBe(false);
    expect(drizzleSym?.instrumentType).toBe("EQUITY");
    expect(drizzleSym?.instrumentProvider).toBe("YAHOO");
  });

  it("round-trips UTC millisecond timestamps, floats, opaque IDs, JSON null vs snapshot, and omitted vs explicit null partial updates", async () => {
    const { binding, db } = await openLocalD1({ migrate: true, seed: true });

    const accCreated = new Date("2024-01-02T03:04:05.678Z");
    const accUpdated = new Date("2024-01-02T03:04:05.678Z");
    const [acc] = await db
      .insert(accounts)
      .values({
        name: "US Brokerage",
        currency: "USD",
        website: "https://broker.example.com",
        userId: "default",
        createdAt: accCreated,
        updatedAt: accUpdated,
      })
      .returning();

    // Opaque text ID generated consistently
    expect(typeof defined(acc?.id)).toBe("string");
    expect(defined(acc?.id).length).toBeGreaterThanOrEqual(20);

    const snapshot: FxSnapshots = {
      "USD/BRL": { source: "PTAX", buy: 4.9931, sell: 4.9937 },
    };
    const tradeDate = new Date("2024-03-15T00:00:00.000Z");
    const txCreated = new Date("2024-03-15T18:22:11.987Z");
    const txUpdated = new Date("2024-03-15T18:22:11.987Z");

    const [txWithSnap] = await db
      .insert(transactions)
      .values({
        type: "DIVIDEND",
        symbol: "SGOV",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: tradeDate,
        quantity: 12.345678,
        unitPrice: 111.11250305175781,
        fee: 0.75,
        purchaseRate: 6.12,
        nraTax: 0.3,
        notes: "keep me on omitted update",
        fxSnapshots: snapshot,
        reinvestDividends: true,
        isDrip: true,
        accountId: defined(acc?.id),
        createdAt: txCreated,
        updatedAt: txUpdated,
      })
      .returning();

    const [txWithNullSnap] = await db
      .insert(transactions)
      .values({
        type: "BUY",
        symbol: "TESOURO_IPCA_2035",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
        date: tradeDate,
        quantity: 1.5,
        unitPrice: 2345.67,
        fxSnapshots: null,
        accountId: defined(acc?.id),
        createdAt: txCreated,
        updatedAt: txUpdated,
      })
      .returning();

    // Verify exact round-trip of timestamps (stored as SQLite integers), floats, booleans, and JSON
    expect(txWithSnap?.date.getTime()).toBe(tradeDate.getTime());
    expect(txWithSnap?.createdAt.getTime()).toBe(txCreated.getTime());
    expect(txWithSnap?.updatedAt.getTime()).toBe(txUpdated.getTime());
    expect(txWithSnap?.quantity).toBe(12.345678);
    expect(txWithSnap?.unitPrice).toBe(111.11250305175781);
    expect(txWithSnap?.purchaseRate).toBe(6.12);
    expect(txWithSnap?.nraTax).toBe(0.3);
    expect(txWithSnap?.reinvestDividends).toBe(true);
    expect(txWithSnap?.isDrip).toBe(true);
    expect(txWithSnap?.fxSnapshots).toEqual(snapshot);
    expect(txWithNullSnap?.fxSnapshots).toBeNull();

    const rawTypes = await binding
      .prepare(
        `SELECT typeof(date) AS dateType, typeof(created_at) AS createdType,
                typeof(quantity) AS qtyType, typeof(fx_snapshots) AS snapType,
                typeof(reinvest_dividends) AS dripFlagType
         FROM transactions WHERE id = ?`,
      )
      .bind(defined(txWithNullSnap?.id))
      .first<{
        dateType: string;
        createdType: string;
        qtyType: string;
        snapType: string;
        dripFlagType: string;
      }>();
    expect(rawTypes).toEqual({
      dateType: "integer",
      createdType: "integer",
      qtyType: "real",
      snapType: "null",
      dripFlagType: "integer",
    });

    // SQL IS NULL query finds the null-snapshot transaction and not the non-null one
    const missingSnap = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(isNull(transactions.fxSnapshots));
    expect(missingSnap.map((r) => r.id)).toEqual([defined(txWithNullSnap?.id)]);

    // Partial update: undefined/omitted preserves stored value, explicit null clears column to SQL NULL
    const explicitUpdateTime = new Date("2025-04-01T10:20:30.400Z");
    await db
      .update(transactions)
      .set({
        notes: undefined,
        isDrip: undefined,
        reinvestDividends: undefined,
        purchaseRate: undefined,
        nraTax: null,
        fxSnapshots: null,
        updatedAt: explicitUpdateTime,
      })
      .where(eq(transactions.id, defined(txWithSnap?.id)));

    const [afterUpdate] = await db
      .select()
      .from(transactions)
      .where(eq(transactions.id, defined(txWithSnap?.id)));

    expect(afterUpdate?.notes).toBe("keep me on omitted update");
    expect(afterUpdate?.isDrip).toBe(true);
    expect(afterUpdate?.reinvestDividends).toBe(true);
    expect(afterUpdate?.purchaseRate).toBe(6.12);
    expect(afterUpdate?.nraTax).toBeNull();
    expect(afterUpdate?.fxSnapshots).toBeNull();
    expect(afterUpdate?.createdAt.getTime()).toBe(txCreated.getTime());
    expect(afterUpdate?.updatedAt.getTime()).toBe(explicitUpdateTime.getTime());

    // Confirm fx_snapshots was cleared to true SQL NULL (not string "null")
    const clearedRaw = await binding
      .prepare("SELECT typeof(fx_snapshots) AS t FROM transactions WHERE id = ?")
      .bind(defined(txWithSnap?.id))
      .first<{ t: string }>();
    expect(clearedRaw?.t).toBe("null");

    // Account partial update: omit website preserves it; explicit null clears it; updatedAt advances explicitly
    await db
      .update(accounts)
      .set({ name: "US Brokerage Renamed", website: undefined })
      .where(eq(accounts.id, defined(acc?.id)));
    const [accAfterRename] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.id, defined(acc?.id)));
    expect(accAfterRename?.name).toBe("US Brokerage Renamed");
    expect(accAfterRename?.website).toBe("https://broker.example.com");
    expect(accAfterRename?.createdAt.getTime()).toBe(accCreated.getTime());
    expect(accAfterRename?.updatedAt.getTime()).toBeGreaterThan(
      accUpdated.getTime(),
    );

    await db
      .update(accounts)
      .set({ website: null })
      .where(eq(accounts.id, defined(acc?.id)));
    const [accAfterClear] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.id, defined(acc?.id)));
    expect(accAfterClear?.website).toBeNull();
  });

  it("assigns monotonic internal transaction sequence for identical timestamps and supports explicit backfill", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: true });
    const [acc] = await db
      .insert(accounts)
      .values({ name: "Tie Account", currency: "USD", userId: "default" })
      .returning();

    const sameDay = new Date("2025-05-01T00:00:00.000Z");
    const sameCreatedAt = new Date("2025-05-01T15:00:00.000Z");

    const inserted = await db
      .insert(transactions)
      .values([
        {
          id: "tx-tie-a",
          type: "BUY",
          symbol: "AAPL",
          date: sameDay,
          quantity: 10,
          unitPrice: 100,
          accountId: defined(acc?.id),
          createdAt: sameCreatedAt,
          updatedAt: sameCreatedAt,
        },
        {
          id: "tx-tie-b",
          type: "SELL",
          symbol: "AAPL",
          date: sameDay,
          quantity: 5,
          unitPrice: 110,
          accountId: defined(acc?.id),
          createdAt: sameCreatedAt,
          updatedAt: sameCreatedAt,
        },
        {
          id: "tx-tie-c",
          type: "BUY",
          symbol: "AAPL",
          date: sameDay,
          quantity: 2,
          unitPrice: 105,
          accountId: defined(acc?.id),
          createdAt: sameCreatedAt,
          updatedAt: sameCreatedAt,
        },
      ])
      .returning();

    expect(inserted.map((r) => r.sequence)).toEqual([1, 2, 3]);

    // Delete the highest row; AUTOINCREMENT must not reuse sequence 3.
    await db.delete(transactions).where(eq(transactions.id, "tx-tie-c"));

    const [afterDelete] = await db
      .insert(transactions)
      .values({
        type: "BUY",
        symbol: "AAPL",
        date: sameDay,
        quantity: 3,
        unitPrice: 108,
        accountId: defined(acc?.id),
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      })
      .returning();

    expect(defined(afterDelete?.sequence)).toBe(4);
    expect(defined(afterDelete?.id)).not.toBe("tx-tie-c");

    // Explicit backfill from Task 1 ordering advances sqlite_sequence for future inserts.
    await db.insert(transactions).values([
      {
        sequence: 50,
        id: "cm_legacy_cuid_first",
        type: "BUY",
        symbol: "MSFT",
        date: sameDay,
        quantity: 1,
        unitPrice: 400,
        accountId: defined(acc?.id),
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
      {
        sequence: 51,
        id: "cm_legacy_cuid_second",
        type: "SELL",
        symbol: "MSFT",
        date: sameDay,
        quantity: 1,
        unitPrice: 410,
        accountId: defined(acc?.id),
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      },
    ]);

    const [postBackfill] = await db
      .insert(transactions)
      .values({
        type: "BUY",
        symbol: "MSFT",
        date: sameDay,
        quantity: 2,
        unitPrice: 405,
        accountId: defined(acc?.id),
        createdAt: sameCreatedAt,
        updatedAt: sameCreatedAt,
      })
      .returning();

    expect(defined(postBackfill?.sequence)).toBe(52);

    const orderedMsft = await db
      .select({ id: transactions.id, sequence: transactions.sequence })
      .from(transactions)
      .where(eq(transactions.symbol, "MSFT"))
      .orderBy(
        asc(transactions.date),
        asc(transactions.createdAt),
        asc(transactions.sequence),
      );
    expect(orderedMsft).toEqual([
      { id: "cm_legacy_cuid_first", sequence: 50 },
      { id: "cm_legacy_cuid_second", sequence: 51 },
      { id: defined(postBackfill?.id), sequence: 52 },
    ]);
  });
});

describe("chunkForSql D1 bound-parameter budgeting", () => {
  it("handles 0, 1, 100, and 101 parameters cleanly", () => {
    expect(D1_MAX_BOUND_PARAMETERS).toBe(100);
    expect(chunkForSql([], 1)).toEqual([]);
    expect(chunkForSql(["a"], 1)).toEqual([["a"]]);

    const hundred = Array.from({ length: 100 }, (_, i) => i);
    const hundredChunks = chunkForSql(hundred, 1);
    expect(hundredChunks).toHaveLength(1);
    expect(hundredChunks[0]).toHaveLength(100);

    const hundredOne = Array.from({ length: 101 }, (_, i) => i);
    const hundredOneChunks = chunkForSql(hundredOne, 1);
    expect(hundredOneChunks).toHaveLength(2);
    expect(hundredOneChunks[0]).toHaveLength(100);
    expect(hundredOneChunks[1]).toEqual([100]);
  });

  it("accounts for multi-column widths and reserved parameter slots", () => {
    const rows = Array.from({ length: 25 }, (_, i) => i);

    // 5 params per row, 0 reserved -> 20 rows (100 params), then 5 rows (25 params)
    const noReserved = chunkForSql(rows, 5, 0);
    expect(noReserved.map((c) => c.length)).toEqual([20, 5]);

    // 5 params per row, 5 reserved -> 19 rows (95 + 5 = 100), then 6 rows (30 + 5 = 35)
    const withReserved = chunkForSql(rows, 5, 5);
    expect(withReserved.map((c) => c.length)).toEqual([19, 6]);
    expect(withReserved.flat()).toEqual(rows);

    // Exact capacity of 1 row per chunk
    expect(chunkForSql(["x", "y"], 100, 0)).toEqual([["x"], ["y"]]);
    expect(chunkForSql(["x", "y"], 1, 99)).toEqual([["x"], ["y"]]);
  });

  it("rejects invalid widths and excessive reserved parameter counts even on empty input", () => {
    expect(() => chunkForSql([], 0)).toThrow(RangeError);
    expect(() => chunkForSql([], -1)).toThrow(RangeError);
    expect(() => chunkForSql([], 1.5)).toThrow(RangeError);
    expect(() => chunkForSql([], Number.NaN)).toThrow(RangeError);
    expect(() => chunkForSql([], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => chunkForSql([], 101)).toThrow(RangeError);

    expect(() => chunkForSql([], 1, -1)).toThrow(RangeError);
    expect(() => chunkForSql([], 1, 1.5)).toThrow(RangeError);
    expect(() => chunkForSql([], 1, Number.NaN)).toThrow(RangeError);
    expect(() => chunkForSql([], 1, 100)).toThrow(RangeError);
    expect(() => chunkForSql(["a"], 10, 91)).toThrow(RangeError);
  });

  it("keeps 101-item reads and writes within real D1 bound parameter limits", async () => {
    const { db } = await openLocalD1({ migrate: true, seed: false });
    const tickers = Array.from(
      { length: 101 },
      (_, i) => `SYM${String(i).padStart(3, "0")}`,
    );

    // Insert 101 symbols with 6 bound columns per row via chunkForSql
    const symbolRows = tickers.map((ticker) => ({
      ticker,
      name: `Company ${ticker}`,
      exchange: "NASDAQ",
      instrumentType: "EQUITY" as const,
      instrumentProvider: "YAHOO" as const,
      withholdingRefundable: false,
    }));
    const insertChunks = chunkForSql(symbolRows, 6);
    expect(insertChunks.every((chunk) => chunk.length * 6 <= 100)).toBe(true);
    for (const chunk of insertChunks) {
      await db.insert(symbols).values(chunk);
    }

    // Unchunked 101-parameter IN query fails on real D1 (exceeds 100 bound params)
    await expectSqliteError(
      db.select().from(symbols).where(inArray(symbols.ticker, tickers)),
      /too many SQL variables|maximum of 100/i,
    );

    // Chunked read via chunkForSql succeeds and returns all 101 symbols
    const found: string[] = [];
    for (const chunk of chunkForSql(tickers, 1)) {
      const part = await db
        .select({ ticker: symbols.ticker })
        .from(symbols)
        .where(inArray(symbols.ticker, chunk));
      found.push(...part.map((r) => r.ticker));
    }
    expect(found.sort()).toEqual(tickers);
  });
});
