import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { exportSnapshot, writeExport } from "../../scripts/migration/export-pg";
import { importDataset, runImportCli } from "../../scripts/migration/import-d1";
import { runPrepareCli } from "../../scripts/migration/prepare-d1";
import { separationSql } from "../../scripts/migration/separate-ties";
import { MIGRATION_TABLES } from "../../scripts/migration/shared";
import { separateTies } from "../../scripts/migration/ties";
import { loadExport, transform } from "../../scripts/migration/transform";
import { runVerifyCli, verifyTarget } from "../../scripts/migration/verify";
import {
  createIsolatedProject,
  d1Binding,
  sanitizedEnv,
  withSanitizedEnv,
} from "../../scripts/migration/wrangler";
import { runCaptureCli } from "../../scripts/parity/capture";
import type { PortfolioSnapshot } from "../../scripts/parity/compare";
import {
  applyLocalMigrations,
  createLocalD1,
  MIGRATIONS_DIR,
  type LocalD1Handle,
} from "../d1/setup";
import {
  SYNTHETIC_FX_RATES,
  SYNTHETIC_PRICES,
  SYNTHETIC_TRANSACTIONS,
} from "./fixtures";
import {
  createLegacyPg,
  insertRow,
  seedLegacyPg,
  syntheticTieOrder,
} from "./pg-source";

// Real PostgreSQL (PGlite) and Miniflare D1 instances start per test.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SECRET = "SENTINEL-private-value";
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-migration-test-"));
const pgs: PGlite[] = [];
const targets: LocalD1Handle[] = [];

afterAll(async () => {
  await base.close();
  rmSync(scratch, { recursive: true, force: true });
});

// Closed per test: every open PGlite holds its own WebAssembly heap, and a
// whole file's worth gets the Vitest worker OOM-killed.
afterEach(async () => {
  while (targets.length > 0) await targets.pop()!.dispose();
  while (pgs.length > 0) await pgs.pop()!.close();
});

async function legacy({ seed = true } = {}): Promise<PGlite> {
  const pg = await createLegacyPg();
  pgs.push(pg);
  if (seed) await seedLegacyPg(pg);
  return pg;
}

async function target(options?: { migrate?: boolean }): Promise<LocalD1Handle> {
  const handle = await createLocalD1(options);
  targets.push(handle);
  return handle;
}

let base: PGlite;
beforeAll(async () => {
  base = await createLegacyPg();
  await seedLegacyPg(base);
  await insertRow(base, "Account", {
    id: "acc-quotes",
    name: "O'Brien's \"Broker\"; DROP TABLE users;--",
    currency: "USD",
    website: null,
    userId: "default",
    createdAt: new Date("2024-02-01T00:00:00.001Z"),
    updatedAt: new Date("2024-02-01T00:00:00.999Z"),
  });
  await insertRow(base, "Transaction", {
    id: "tx-unicode",
    type: "BUY",
    symbol: "ACME",
    date: new Date("2024-02-02T00:00:00.000Z"),
    quantity: 0.1 + 0.2,
    unitPrice: 1 / 3,
    fee: 1e-9,
    purchaseRate: null,
    nraTax: null,
    notes: "linha 1\nlinha 2\r\n‘ação’ 📈 \\ 'x'",
    fxSnapshots: {
      "USD/BRL": { source: "PTAX", buy: 4.9123, sell: 4.9129 },
      "EUR/BRL": { source: "PTAX", buy: 5.3, sell: 5.31 },
    },
    reinvestDividends: false,
    isDrip: false,
    accountId: "acc-quotes",
    createdAt: new Date("2024-02-02T10:00:00.123Z"),
    updatedAt: new Date("2024-02-02T10:00:00.123Z"),
  });
});

async function baseDataset() {
  return transform(await exportSnapshot(base), syntheticTieOrder());
}

function exportDir(name: string): string {
  return join(scratch, name);
}

describe("export", () => {
  it("lists all six tables with counts and checksums, deterministically", async () => {
    const first = await exportSnapshot(base);
    const second = await exportSnapshot(base);
    expect(Object.keys(first.manifest.tables)).toEqual([...MIGRATION_TABLES]);
    expect(second.manifest.tables).toEqual(first.manifest.tables);
    expect(first.manifest.tables.transactions.count).toBe(21);
    expect(first.manifest.tables.users.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("includes zero-row tables", async () => {
    const bundle = await exportSnapshot(await legacy({ seed: false }));
    for (const table of MIGRATION_TABLES) {
      expect(bundle.manifest.tables[table].count).toBe(0);
    }
  });

  it("reads inside one read-only repeatable-read transaction", async () => {
    const statements: string[] = [];
    await exportSnapshot({
      query: (sql: string) => {
        statements.push(sql);
        return base.query(sql);
      },
    });
    expect(statements[0]).toBe(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    expect(statements.at(-1)).toBe("COMMIT");
    expect(statements.join("\n")).not.toContain("SELECT *");
  });

  it("rejects unknown columns and unknown tables", async () => {
    const column = await legacy({ seed: false });
    await column.exec(`ALTER TABLE "Account" ADD COLUMN "extra" text`);
    await expect(exportSnapshot(column)).rejects.toThrow(/Account/);

    const table = await legacy({ seed: false });
    await table.exec(`CREATE TABLE "Extra" (id text)`);
    await expect(exportSnapshot(table)).rejects.toThrow(/unknown table/i);
  });

  it("rejects timestamps finer than milliseconds without printing them", async () => {
    const pg = await legacy({ seed: false });
    await pg.exec(`ALTER TABLE "User" ALTER COLUMN "createdAt" TYPE timestamp(6)`);
    await pg.exec(
      `INSERT INTO "User" VALUES ('u', '${SECRET}', '2024-01-01 00:00:00.123456')`,
    );
    const error = await exportSnapshot(pg).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/millisecond/);
    expect((error as Error).message).not.toContain(SECRET);
    expect((error as Error).message).not.toContain("123456");
  });

  it.each(["NaN", "Infinity", "-Infinity"])(
    "rejects a %s number",
    async (value) => {
      const pg = await legacy();
      await pg.exec(`UPDATE "PriceHistory" SET "close" = '${value}'`);
      await expect(exportSnapshot(pg)).rejects.toThrow(/PriceHistory.*close/);
    },
  );

  it("rejects an infinite timestamp", async () => {
    const pg = await legacy();
    await pg.exec(`UPDATE "PriceHistory" SET "date" = 'infinity' WHERE "id" = (SELECT min("id") FROM "PriceHistory")`);
    await expect(exportSnapshot(pg)).rejects.toThrow(/PriceHistory.*date/);
  });

  it.each([
    ["a JSON null literal", "null"],
    ["an array", "[1]"],
    ["a missing rate", '{"USD/BRL":{"source":"PTAX","buy":5}}'],
    ["a zero rate", '{"USD/BRL":{"source":"PTAX","buy":0,"sell":5}}'],
    ["an extra key", '{"USD/BRL":{"source":"PTAX","buy":5,"sell":5,"x":1}}'],
    [
      "a number beyond double precision",
      '{"USD/BRL":{"source":"PTAX","buy":5.12345678901234567891,"sell":5}}',
    ],
  ])("rejects FX snapshots holding %s", async (_, json) => {
    const pg = await legacy();
    await pg.query(`UPDATE "Transaction" SET "fxSnapshots" = $1::jsonb`, [json]);
    await expect(exportSnapshot(pg)).rejects.toThrow(/fxSnapshots/);
  });

  it("writes private artifacts and refuses a non-empty directory", async () => {
    const dir = exportDir("artifacts");
    writeExport(dir, await exportSnapshot(base));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "manifest.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "transactions.json")).mode & 0o777).toBe(0o600);
    const bundle = await exportSnapshot(base);
    expect(() => writeExport(dir, bundle)).toThrow(/not empty/);
  });
});

describe("transform", () => {
  it("rejects orphaned records", async () => {
    const pg = await legacy();
    await pg.exec(
      `ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_accountId_fkey"`,
    );
    await pg.exec(
      `UPDATE "Transaction" SET "accountId" = '${SECRET}' WHERE "id" = (SELECT min("id") FROM "Transaction")`,
    );
    const bundle = await exportSnapshot(pg);
    expect(() => transform(bundle, syntheticTieOrder())).toThrow(/orphan/i);
    expect(() => transform(bundle, syntheticTieOrder())).not.toThrow(SECRET);
  });

  it("blocks ties that have no verified order", async () => {
    const bundle = await exportSnapshot(base);
    expect(() => transform(bundle)).toThrow(/tie/i);
  });

  it("blocks incomplete, altered and surplus tie groups", async () => {
    const bundle = await exportSnapshot(base);
    const full = syntheticTieOrder();
    const [first, ...rest] = full.groups;
    const variants = [
      { ...full, groups: rest },
      { ...full, groups: [{ ...first, ids: first.ids.slice(1) }, ...rest] },
      {
        ...full,
        groups: [{ ...first, ids: [first.ids[0], first.ids[0]] }, ...rest],
      },
      { ...full, groups: [...full.groups, first] },
      {
        ...full,
        groups: [
          ...full.groups,
          { ...first, createdAt: "2001-01-01T00:00:00.000Z" },
        ],
      },
    ];
    for (const variant of variants) {
      expect(() => transform(bundle, variant)).toThrow(/tie/i);
    }
  });

  it("numbers transactions in recorded order, following the verified tie order", async () => {
    const full = syntheticTieOrder();
    const swapped = {
      ...full,
      groups: full.groups.map((group) => ({
        ...group,
        ids: [...group.ids].reverse(),
      })),
    };
    const bundle = await exportSnapshot(base);
    for (const order of [full, swapped]) {
      const rows = transform(bundle, order).transactions;
      expect(rows.map((row) => row.sequence)).toEqual(
        rows.map((_, index) => index + 1),
      );
      const times = rows.map((row) => row.createdAt as number);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      for (const group of order.groups) {
        const ids = rows.map((row) => row.id as string);
        expect(ids.filter((id) => group.ids.includes(id))).toEqual(group.ids);
      }
    }
  });

  it("rejects an export edited or truncated after it was written", async () => {
    const dir = exportDir("tampered");
    writeExport(dir, await exportSnapshot(base));
    const file = join(dir, "price_history.json");
    const rows = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(rows.slice(1)));
    expect(() => loadExport(dir)).toThrow(/price_history/);
  });
});

describe("import and verify", () => {
  it("round-trips every row exactly, twice from scratch", async () => {
    const dataset = await baseDataset();
    for (let run = 0; run < 2; run++) {
      const { binding } = await target();
      const stats = await importDataset(binding, dataset);
      expect(stats.rowsWritten).toBeGreaterThan(21);
      expect(await verifyTarget(binding, dataset)).toEqual([]);

      const row = await binding
        .prepare("SELECT * FROM transactions WHERE id = 'tx-unicode'")
        .first<Record<string, unknown>>();
      expect(row).toMatchObject({
        quantity: 0.1 + 0.2,
        unit_price: 1 / 3,
        fee: 1e-9,
        purchase_rate: null,
        notes: "linha 1\nlinha 2\r\n‘ação’ 📈 \\ 'x'",
        reinvest_dividends: 0,
        created_at: Date.parse("2024-02-02T10:00:00.123Z"),
      });
      expect(JSON.parse(row!.fx_snapshots as string)["USD/BRL"]).toEqual({
        source: "PTAX",
        buy: 4.9123,
        sell: 4.9129,
      });
    }
  });

  it("imports more rows than one statement and one page can hold", async () => {
    const pg = await legacy({ seed: false });
    await pg.exec(
      `INSERT INTO "PriceHistory" ("id","symbol","date","close","currency")
       SELECT 'p' || n, 'S', timestamp '2000-01-01' + n * interval '1 day', n + 0.5, 'USD'
       FROM generate_series(1, 1203) n`,
    );
    const dataset = transform(await exportSnapshot(pg));
    const { binding } = await target();
    await importDataset(binding, dataset);
    expect(await verifyTarget(binding, dataset)).toEqual([]);
  });

  it.each([
    ["users", "INSERT INTO users VALUES ('x','x',0)"],
    ["symbols", "INSERT INTO symbols (ticker, instrument_type, instrument_provider, withholding_refundable) VALUES ('x','EQUITY','YAHOO',0)"],
    ["price_history", "INSERT INTO price_history VALUES ('x','x','YAHOO',0,1,'USD',0)"],
    ["fx_rate_history", "INSERT INTO fx_rate_history VALUES ('x',0,'USD','PTAX',1,1)"],
    ["a used sequence", "INSERT INTO sqlite_sequence (name, seq) VALUES ('transactions', 5)"],
    ["an unknown table", "CREATE TABLE extra (id text)"],
  ])("refuses a target with %s before writing", async (_, sql) => {
    const { binding } = await target();
    await binding.prepare(sql).run();
    await expect(importDataset(binding, await baseDataset())).rejects.toThrow(
      /target/i,
    );
    expect(
      await binding.prepare("SELECT count(*) n FROM accounts").first("n"),
    ).toBe(0);
  });

  it("refuses an unmigrated target", async () => {
    const { binding } = await target({ migrate: false });
    await expect(importDataset(binding, await baseDataset())).rejects.toThrow(
      /target/i,
    );
  });

  it.each([
    ["an extra column", ["ALTER TABLE accounts ADD COLUMN extra text"]],
    [
      "a trigger",
      [
        "CREATE TRIGGER t AFTER INSERT ON users BEGIN UPDATE users SET name = 'x'; END",
      ],
    ],
    ["a view", ["CREATE VIEW v AS SELECT * FROM users"]],
    ["an extra index", ["CREATE INDEX extra_idx ON users (name)"]],
    [
      "a redefined index",
      [
        "DROP INDEX transactions_symbol_idx",
        "CREATE INDEX transactions_symbol_idx ON transactions (type)",
      ],
    ],
    [
      "a redefined table",
      [
        "DROP TABLE symbols",
        "CREATE TABLE symbols (ticker text PRIMARY KEY NOT NULL, name text, exchange text, instrument_type text DEFAULT 'EQUITY' NOT NULL, instrument_provider text DEFAULT 'YAHOO' NOT NULL, withholding_refundable integer DEFAULT false NOT NULL)",
      ],
    ],
    [
      "a changed default",
      [
        "DROP TABLE users",
        "CREATE TABLE users (id text PRIMARY KEY NOT NULL, name text DEFAULT 'Default  User' NOT NULL, created_at integer NOT NULL)",
      ],
    ],
  ])("refuses a target with %s before writing", async (_, statements) => {
    const { binding } = await target();
    for (const sql of statements) await binding.prepare(sql).run();
    const dataset = await baseDataset();
    await expect(importDataset(binding, dataset)).rejects.toThrow(/schema/);
    await expect(verifyTarget(binding, dataset)).rejects.toThrow(/schema/);
    expect(
      await binding.prepare("SELECT count(*) n FROM accounts").first("n"),
    ).toBe(0);
  });

  it("leaves an interrupted import unverifiable and refuses to resume it", async () => {
    const dataset = await baseDataset();
    const { binding } = await target();
    let batches = 0;
    const failing = new Proxy(binding, {
      get(db, key) {
        if (key === "batch") {
          return (statements: D1PreparedStatement[]) => {
            if (++batches === 3) {
              return Promise.reject(new Error(`boom ${SECRET}`));
            }
            return db.batch(statements);
          };
        }
        const value = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    });
    const error = await importDataset(failing, dataset).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/new empty target/);
    expect((error as Error).message).not.toContain(SECRET);
    expect(await verifyTarget(binding, dataset)).not.toEqual([]);
    await expect(importDataset(binding, dataset)).rejects.toThrow(/not empty/);
  });

  it.each([
    ["a changed number", "UPDATE price_history SET close = close + 0.000001", /price_history/],
    ["a changed note", "UPDATE transactions SET notes = 'x' WHERE id = 'tx-unicode'", /transactions/],
    ["a fractional timestamp", "UPDATE accounts SET created_at = created_at + 0.5", /integer/],
    ["a text boolean", "PRAGMA ignore_check_constraints = 1; UPDATE symbols SET withholding_refundable = 'no'", /symbols/],
    ["a missing row", "DELETE FROM fx_rate_history WHERE rowid = 1", /fx_rate_history/],
    ["a reordered sequence", "UPDATE transactions SET sequence = 1000 WHERE sequence = 1", /order/],
  ])("reports %s", async (_, sql, problem) => {
    const dataset = await baseDataset();
    const { binding } = await target();
    await importDataset(binding, dataset);
    await binding.batch(sql.split("; ").map((s) => binding.prepare(s)));
    expect((await verifyTarget(binding, dataset)).join("\n")).toMatch(problem);
  });
});

describe("CLI gates", () => {
  const errors: string[] = [];
  beforeEach(() => {
    errors.length = 0;
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.join(" "));
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  function remoteConfig(): string {
    const path = join(scratch, "wrangler.remote.json");
    writeFileSync(
      path,
      JSON.stringify({
        name: "x",
        compatibility_date: "2026-01-01",
        env: {
          staging: {
            d1_databases: [
              {
                binding: "DB",
                database_name: "x",
                database_id: "11111111-1111-4111-8111-111111111111",
              },
            ],
          },
        },
      }),
    );
    return path;
  }

  it.each([
    ["no environment", ["--database-id", "11111111-1111-4111-8111-111111111111"], /--env/],
    ["no database id", ["--env", "staging"], /--database-id/],
    ["an unknown environment", ["--env", "nope", "--database-id", "11111111-1111-4111-8111-111111111111"], /environment/],
    ["a mismatched id", ["--env", "staging", "--database-id", "22222222-2222-4222-8222-222222222222"], /does not match/],
    ["no inactivity confirmation", ["--env", "staging", "--database-id", "11111111-1111-4111-8111-111111111111"], /--confirm-inactive/],
  ])("refuses a remote import with %s", async (_, args, message) => {
    const code = await runImportCli(
      ["--target", "remote", "--from", scratch, ...args],
      { configPath: remoteConfig() },
    );
    expect(code).toBe(2);
    expect(errors.join("\n")).toMatch(message);
  });

  it("requires an explicit target", async () => {
    expect(await runImportCli(["--from", scratch])).toBe(2);
    expect(errors.join("\n")).toMatch(/--target/);
  });

  it("exits nonzero on mismatch and zero on a faithful copy", async () => {
    const dir = exportDir("cli");
    writeExport(dir, await exportSnapshot(base));
    const persist = join(scratch, "cli-d1");
    const handle = await createLocalD1({ persistPath: join(persist, "v3") });
    await handle.dispose();
    const args = ["--target", "local", "--from", dir, "--persist-to", persist];

    expect(await runImportCli(args)).toBe(2);
    expect(errors.join("\n")).toMatch(/tie/i);
    writeFileSync(
      join(dir, "tie-order.json"),
      JSON.stringify(syntheticTieOrder()),
    );
    expect(await runImportCli(args)).toBe(0);
    expect(await runVerifyCli(args)).toBe(0);
    expect(await runImportCli(args)).toBe(1);

    const reopened = await createLocalD1({
      persistPath: join(persist, "v3"),
      migrate: false,
    });
    await reopened.binding.prepare("UPDATE accounts SET name = 'x'").run();
    await reopened.dispose();
    expect(await runVerifyCli(args)).toBe(1);
  });
});

describe("Wrangler isolation", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("builds a project holding only the config and the migrations", () => {
    const project = createIsolatedProject(
      d1Binding({ databaseName: "simplefolio" }),
    );
    try {
      expect(readdirSync(project.dir).sort()).toEqual([
        "migrations",
        "wrangler.json",
      ]);
      expect(
        readdirSync(join(project.dir, "migrations")).every((name) =>
          name.endsWith(".sql"),
        ),
      ).toBe(true);
    } finally {
      project.dispose();
    }
  });

  it("passes on neither secrets nor Wrangler settings", () => {
    const source = {
      PATH: "/bin",
      HOME: "/home/someone",
      CRON_SECRET: SECRET,
      DATABASE_URL: SECRET,
      CLOUDFLARE_API_TOKEN: SECRET,
      CLOUDFLARE_ENV: SECRET,
      NODE_OPTIONS: SECRET,
    };
    const local = sanitizedEnv("/tmp/x", false, source);
    expect(Object.values(local)).not.toContain(SECRET);
    expect(local.HOME).toBe("/tmp/x");
    const remote = sanitizedEnv("/tmp/x", true, source);
    expect(
      Object.keys(remote).filter(
        (key) => remote[key as keyof typeof remote] === SECRET,
      ),
    ).toEqual(["CLOUDFLARE_API_TOKEN"]);
  });

  it("restores the process environment", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    await withSanitizedEnv("/tmp/x", false, async () => {
      expect(process.env.CRON_SECRET).toBeUndefined();
    });
    expect(process.env.CRON_SECRET).toBe(SECRET);
  });

  it("prepares a new local target that import accepts", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const persist = join(scratch, "prepared-d1");
    expect(
      await runPrepareCli(["--target", "local", "--persist-to", persist]),
    ).toBe(0);
    const handle = await createLocalD1({
      persistPath: join(persist, "v3"),
      migrate: false,
    });
    targets.push(handle);
    await importDataset(handle.binding, await baseDataset());
    vi.restoreAllMocks();
  });

  /** Every object and row, to show a refused target was not touched. */
  async function dumpDatabase(binding: D1Database): Promise<string> {
    const { results } = await binding
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, name",
      )
      .all<{ type: string; name: string }>();
    const rows: unknown[] = [];
    for (const { type, name } of results) {
      if (type !== "table") continue;
      rows.push(
        (await binding.prepare(`SELECT * FROM "${name}"`).all()).results,
      );
    }
    return JSON.stringify([results, rows]);
  }

  /** Only the first migration, with an owner row: an interrupted setup. */
  async function partiallyMigrated(binding: D1Database): Promise<void> {
    const dir = mkdtempSync(join(scratch, "first-migration-"));
    const [first] = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    copyFileSync(join(MIGRATIONS_DIR, first), join(dir, first));
    await applyLocalMigrations(binding, dir);
    await binding
      .prepare(
        "INSERT INTO users (id, name, created_at) VALUES ('default', 'Owner', 0)",
      )
      .run();
  }

  const statements =
    (...sql: string[]) =>
    async (binding: D1Database) => {
      for (const statement of sql) await binding.prepare(statement).run();
    };

  it.each([
    [
      "an unrelated table and row",
      statements(
        "CREATE TABLE unrelated (value TEXT)",
        "INSERT INTO unrelated VALUES ('keep')",
      ),
    ],
    ["a partial migration with an owner", partiallyMigrated],
    [
      "an empty migration history",
      statements(
        "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)",
      ),
    ],
    ["only a view", statements("CREATE VIEW unrelated AS SELECT 1 AS one")],
    [
      "every migration applied and no rows",
      async (binding: D1Database) => {
        await applyLocalMigrations(binding);
      },
    ],
  ])("refuses to prepare a local target holding %s", async (_, fill) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const persist = mkdtempSync(join(scratch, "nonempty-"));
    const open = () =>
      createLocalD1({ persistPath: join(persist, "v3"), migrate: false });
    let handle = await open();
    await fill(handle.binding);
    const before = await dumpDatabase(handle.binding);
    await handle.dispose();

    expect(
      await runPrepareCli(["--target", "local", "--persist-to", persist]),
    ).toBe(1);
    expect(errors.mock.calls.join()).toMatch(/not empty/);

    handle = await open();
    targets.push(handle);
    expect(await dumpDatabase(handle.binding)).toBe(before);
    vi.restoreAllMocks();
  });

  it("prepares an existing local database that holds nothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const persist = mkdtempSync(join(scratch, "blank-"));
    const handle = await createLocalD1({
      persistPath: join(persist, "v3"),
      migrate: false,
    });
    await handle.binding.prepare("SELECT 1").run();
    await handle.dispose();
    expect(
      await runPrepareCli(["--target", "local", "--persist-to", persist]),
    ).toBe(0);
    vi.restoreAllMocks();
  });

  it("refuses to migrate a remote target without confirmation", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runPrepareCli(["--target", "remote"])).toBe(2);
    errors.mockRestore();
  });
});

describe("D1 parity capture CLI", () => {
  const errors: string[] = [];
  beforeEach(() => {
    errors.length = 0;
    vi.stubEnv("DATABASE_URL", "");
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.join(" "));
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const rates = JSON.stringify(SYNTHETIC_FX_RATES);

  it("captures an imported local D1 in the verified ledger order", async () => {
    const persist = join(scratch, "capture-d1");
    const handle = await createLocalD1({ persistPath: join(persist, "v3") });
    const dataset = await baseDataset();
    await importDataset(handle.binding, dataset);
    await handle.dispose();

    const out = join(scratch, "capture-out");
    const code = await runCaptureCli([
      "--out", out, "--persist-to", persist,
      "--currencies", "USD,BRL", "--fx-rates", rates, "--verify-reads", "2",
    ]);
    expect(errors.filter((line) => line.startsWith("Parity"))).toEqual([]);
    expect(code).toBe(0);

    const snapshot = JSON.parse(
      readFileSync(join(out, "parity-snapshot.json"), "utf8"),
    ) as PortfolioSnapshot;
    expect(snapshot.orderedTransactionIds).toHaveLength(21);
    expect(snapshot.rawPriceHistory).toHaveLength(SYNTHETIC_PRICES.length);
    const ledger = snapshot.ledgerOrderTransactionIds;
    expect(ledger.indexOf("tx-10-tie-glob-buy")).toBeLessThan(
      ledger.indexOf("tx-11-tie-glob-div"),
    );
  });

  /** A sale recorded before a purchase at the same instant. */
  async function tiedSaleSource(): Promise<PGlite> {
    const pg = await legacy();
    const template = SYNTHETIC_TRANSACTIONS.find(
      (tx) => tx.id === "tx-05-acme-sameday-buy",
    )!;
    const createdAt = new Date("2025-07-14T10:00:00.000Z");
    for (const row of [
      { id: "tx-zz-sale", type: "SELL", quantity: 1, unitPrice: 130 },
      { id: "tx-aa-purchase", type: "BUY", quantity: 5, unitPrice: 900 },
    ]) {
      await insertRow(pg, "Transaction", {
        ...template,
        ...row,
        date: new Date("2025-07-14T00:00:00.000Z"),
        fee: 0,
        fxSnapshots: null,
        createdAt,
        updatedAt: createdAt,
      });
    }
    return pg;
  }

  const tiedSaleOrder = () => ({
    schemaVersion: 1 as const,
    groups: [
      ...syntheticTieOrder().groups,
      {
        date: "2025-07-14T00:00:00.000Z",
        createdAt: "2025-07-14T10:00:00.000Z",
        ids: ["tx-zz-sale", "tx-aa-purchase"],
      },
    ],
  });

  async function transferAndCapture(
    pg: PGlite,
    name: string,
    order?: ReturnType<typeof tiedSaleOrder>,
  ): Promise<PortfolioSnapshot> {
    const persist = join(scratch, `${name}-d1`);
    const handle = await createLocalD1({ persistPath: join(persist, "v3") });
    await importDataset(
      handle.binding,
      transform(await exportSnapshot(pg), order),
    );
    await handle.dispose();
    const out = join(scratch, `${name}-out`);
    expect(
      await runCaptureCli([
        "--out", out, "--persist-to", persist,
        "--currencies", "USD,BRL", "--fx-rates", rates,
      ]),
    ).toBe(0);
    return JSON.parse(
      readFileSync(join(out, "parity-snapshot.json"), "utf8"),
    ) as PortfolioSnapshot;
  }

  it("captures a tied sale before its purchase like the verified control", async () => {
    const tied = await transferAndCapture(
      await tiedSaleSource(),
      "tied",
      tiedSaleOrder(),
    );

    const separated = await tiedSaleSource();
    const source = await exportSnapshot(separated);
    await separated.exec(
      separationSql(
        separateTies(source.tables.transactions, tiedSaleOrder()),
      ),
    );
    const control = await transferAndCapture(separated, "control");

    const ledger = tied.ledgerOrderTransactionIds;
    expect(ledger.indexOf("tx-zz-sale")).toBeLessThan(
      ledger.indexOf("tx-aa-purchase"),
    );
    expect(ledger).toEqual(control.ledgerOrderTransactionIds);
    const costs = (snapshot: PortfolioSnapshot) =>
      snapshot.portfolios.aggregate.USD.chart.map(({ date, cost }) => ({
        date,
        cost,
      }));
    expect(costs(tied)).toEqual(costs(control));
  });

  it.each([
    ["no D1 state", [], /--persist-to/],
    ["a missing directory", ["--persist-to", join(scratch, "absent")], /No local D1 state/],
  ])("refuses %s", async (_, args, message) => {
    const code = await runCaptureCli([
      "--out", join(scratch, "refused"), "--fx-rates", rates, ...args,
    ]);
    expect(code).toBe(2);
    expect(errors.join("\n")).toMatch(message);
  });
});
