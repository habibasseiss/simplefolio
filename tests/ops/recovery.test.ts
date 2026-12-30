/**
 * Backup, restore and rollback drills on synthetic data: PGlite as the old
 * database and isolated local D1 directories as the new one.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupCli } from "../../scripts/backup-d1";
import { exportSnapshot } from "../../scripts/migration/export-pg";
import { importDataset } from "../../scripts/migration/import-d1";
import { transform } from "../../scripts/migration/transform";
import { expiredBackups, openBackup, parseKey } from "../../scripts/ops/backup-format";
import { runCaptureCli } from "../../scripts/parity/capture";
import { compare } from "../../scripts/parity/compare";
import { runRestoreCli } from "../../scripts/restore-d1";
import { applyDelta, computeDelta, runDeltaCli } from "../../scripts/rollback-delta";
import { createLocalD1 } from "../d1/setup";
import { SYNTHETIC_FX_RATES } from "../parity/fixtures";
import { createLegacyPg, seedLegacyPg, syntheticTieOrder } from "../parity/pg-source";

const KEY = "ab".repeat(32);
const env = { BACKUP_ENCRYPTION_KEY: KEY };
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-recovery-test-"));
const source = join(scratch, "live-d1");
let pg: PGlite;
let output: string[] = [];

beforeEach(() => {
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...a) => void output.push(a.join(" ")));
  }
});

afterAll(async () => {
  await pg?.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function sql(persist: string, ...statements: string[]) {
  const handle = await createLocalD1({ persistPath: join(persist, "v3"), migrate: false });
  try {
    const results = [];
    for (const statement of statements) {
      results.push((await handle.binding.prepare(statement).all()).results);
    }
    return results;
  } finally {
    await handle.dispose();
  }
}

/** Takes a local backup and returns its manifest path. */
async function backup(persist: string, out: string, at: string, extra: string[] = []) {
  const deviceOf = (path: string) => (path.endsWith("offsite") ? 2 : 1);
  const code = await runBackupCli(
    ["--env", "local", "--persist-to", persist, "--out", out, ...extra],
    { env, now: () => new Date(at), deviceOf },
  );
  expect(output.filter((l) => l.startsWith("Migration failed"))).toEqual([]);
  expect(code).toBe(0);
  return join(out, `local-${at.replace(/[-:.]/g, "")}.manifest.json`);
}

const restore = (manifest: string, persist: string, variables = env) =>
  runRestoreCli(["--target", "local", "--persist-to", persist, "--from", manifest], { env: variables });

async function capture(persist: string, name: string) {
  const out = join(scratch, name);
  const code = await runCaptureCli([
    "--out", out, "--persist-to", persist,
    "--currencies", "USD,BRL", "--fx-rates", JSON.stringify(SYNTHETIC_FX_RATES),
  ]);
  expect(code).toBe(0);
  return JSON.parse(readFileSync(join(out, "parity-snapshot.json"), "utf8"));
}

let cutover: string;

beforeAll(async () => {
  pg = await createLegacyPg();
  await seedLegacyPg(pg);
  // Values a text dump could mangle.
  await pg.query(
    `UPDATE "Transaction" SET notes = $1, quantity = $2, "unitPrice" = $3 WHERE id = 'tx-05-acme-sameday-buy'`,
    ["linha 1\nlinha 2\r\n'aspas'; -- ‘ação’ 📈 \\x", 0.1 + 0.2, 1 / 3],
  );
  const handle = await createLocalD1({ persistPath: join(source, "v3") });
  await importDataset(handle.binding, transform(await exportSnapshot(pg), syntheticTieOrder()));
  await handle.dispose();
});

describe("encrypted backup", () => {
  it("writes an unreadable, verified, dated copy in two places", async () => {
    const out = join(scratch, "backups");
    const offsite = join(scratch, "offsite");
    mkdirSync(offsite);
    writeFileSync(join(offsite, ".simplefolio-offsite"), "");
    cutover = await backup(source, out, "2026-03-01T00:00:00.000Z", ["--offsite", offsite]);

    expect([".simplefolio-offsite", ...readdirSync(out)].sort()).toEqual(readdirSync(offsite).sort());
    const manifest = JSON.parse(readFileSync(cutover, "utf8"));
    expect(manifest.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(openBackup(cutover, parseKey(KEY)).tables.transactions.count).toBe(20);
    const sealed = readFileSync(join(out, manifest.file));
    expect(sealed.includes("tx-05-acme")).toBe(false);
    expect(sealed.includes("CREATE TABLE")).toBe(false);
  });

  it("refuses a missing key, a wrong key and any alteration", async () => {
    const code = await runBackupCli(
      ["--env", "local", "--persist-to", source, "--out", join(scratch, "nokey")],
      { env: {} },
    );
    expect(code).toBe(2);
    expect(existsSync(join(scratch, "nokey"))).toBe(false);

    expect(() => openBackup(cutover, parseKey("cd".repeat(32)))).toThrow(/cannot be decrypted/);
    const original = readFileSync(cutover, "utf8");
    writeFileSync(cutover, original.replace("2026-03-01", "2026-03-02"));
    expect(() => openBackup(cutover, parseKey(KEY))).toThrow(/cannot be decrypted/);
    writeFileSync(cutover, original);
  });

  it("refuses a remote backup of an unprovisioned environment or without an off-site copy", async () => {
    const dump = vi.fn();
    for (const argv of [["--env", "production", "--offsite", join(scratch, "o")], ["--env", "typo"], []]) {
      expect(await runBackupCli(argv, { env, dump })).toBe(2);
    }
    expect(dump).not.toHaveBeenCalled();
  });

  it("keeps the newest copy of 30 days and 12 months", () => {
    const stems = Array.from({ length: 800 }, (_, i) => {
      const day = new Date(Date.UTC(2024, 0, 1) + i * 86_400_000);
      return `production-${day.toISOString().replace(/[-:.]/g, "")}`;
    });
    const expired = new Set(expiredBackups(stems, { daily: 30, monthly: 12 }));
    const kept = stems.filter((s) => !expired.has(s));
    // 30 days cover the two latest month ends; 10 older month ends remain.
    expect(kept).toHaveLength(40);
    expect(kept.at(-1)).toBe(stems.at(-1));
    for (const stem of kept.slice(0, 10)) {
      const next = stems[stems.indexOf(stem) + 1];
      expect(next.slice(11, 17)).not.toBe(stem.slice(11, 17));
    }
  });
});

describe("restore", () => {
  it("rebuilds a fresh database with the ledger, rows, order and portfolio intact", async () => {
    const target = join(scratch, "restored-d1");
    expect(await restore(cutover, target)).toBe(0);
    const query = [
      "SELECT * FROM transactions ORDER BY sequence",
      "SELECT name FROM d1_migrations ORDER BY name",
      "SELECT seq FROM sqlite_sequence WHERE name = 'transactions'",
    ];
    expect(await sql(target, ...query)).toEqual(await sql(source, ...query));
    expect(compare(await capture(source, "live"), await capture(target, "shadow"))).toEqual([]);
  });

  it("refuses a nonempty target and a wrong key without writing", async () => {
    const target = join(scratch, "occupied-d1");
    expect(await restore(cutover, target)).toBe(0);
    const before = await sql(target, "SELECT * FROM transactions");
    expect(await restore(cutover, target)).toBe(1);
    expect(await sql(target, "SELECT * FROM transactions")).toEqual(before);

    const untouched = join(scratch, "untouched-d1");
    expect(await restore(cutover, untouched, { BACKUP_ENCRYPTION_KEY: "cd".repeat(32) })).toBe(1);
    expect(existsSync(untouched)).toBe(false);
  });
});

describe("rollback drills", () => {
  const out = join(scratch, "drill");

  it("A: before D1 takes writes there is nothing to reconcile", async () => {
    const before = openBackup(cutover, parseKey(KEY)).snapshot;
    const after = openBackup(await backup(source, out, "2026-03-02T00:00:00.000Z"), parseKey(KEY)).snapshot;
    for (const table of Object.values(computeDelta(before, after))) {
      expect(table).toEqual({ added: [], changed: [], removed: [] });
    }
  });

  it("B: carries a new trade, an edit and a deletion back to a PostgreSQL copy", async () => {
    // The write boundary: D1 now accepts changes.
    const at = Date.parse("2026-03-03T00:00:00.000Z");
    await sql(
      source,
      `INSERT INTO transactions (id, type, symbol, instrument_type, instrument_provider, date, quantity, unit_price, fee, account_id, created_at, updated_at, fx_snapshots)
       SELECT 'tx-after-boundary', 'BUY', symbol, instrument_type, instrument_provider, ${at}, 2.5, 101.25, 0, account_id, ${at}, ${at}, fx_snapshots FROM transactions WHERE id = 'tx-05-acme-sameday-buy'`,
      `UPDATE transactions SET unit_price = 99.5, notes = 'edited after cutover', updated_at = ${at} WHERE id = 'tx-05-acme-sameday-buy'`,
      `DELETE FROM transactions WHERE id = 'tx-11-tie-glob-div'`,
    );
    const started = Date.now();
    const frozen = await backup(source, out, "2026-03-03T00:00:01.000Z");
    const target = join(scratch, "incident-d1");
    expect(await restore(frozen, target)).toBe(0);

    const before = openBackup(cutover, parseKey(KEY)).snapshot;
    const after = openBackup(frozen, parseKey(KEY)).snapshot;
    const delta = computeDelta(before, after);
    expect(delta.transactions.added.map((r) => r.id)).toEqual(["tx-after-boundary"]);
    expect(delta.transactions.changed.map((c) => c.after.id)).toEqual(["tx-05-acme-sameday-buy"]);
    expect(delta.transactions.removed.map((r) => r.id)).toEqual(["tx-11-tie-glob-div"]);

    // The restored PostgreSQL copy is the old database as it was at cutover.
    const copy = (await pg.clone()) as PGlite;
    await applyDelta(copy, delta, before, after);
    const rows = await copy.query<{ id: string }>(`SELECT id FROM "Transaction" WHERE id LIKE 'tx-after%'`);
    expect(rows.rows).toHaveLength(1);

    // A copy that moved on since the cutover is refused and left unchanged.
    const diverged = (await pg.clone()) as PGlite;
    await diverged.query(`UPDATE "Transaction" SET fee = 9 WHERE id = 'tx-05-acme-sameday-buy'`);
    const state = async () => (await exportSnapshot(diverged)).manifest;
    const unchanged = await state();
    await expect(applyDelta(diverged, delta, before, after)).rejects.toThrow(/does not match the cutover/);
    expect(await state()).toEqual(unchanged);

    await copy.close();
    await diverged.close();
    process.stdout.write(
      `drill B: ${((Date.now() - started) / 1000).toFixed(1)} s, last recoverable 2026-03-03T00:00:01.000Z\n`,
    );
  });

  it("B: moves trades before deleting their account and replaces unique keys", async () => {
    const before = openBackup(cutover, parseKey(KEY)).snapshot;
    const after = structuredClone(before);
    const [kept, dropped] = after.tables.accounts;
    for (const row of after.tables.transactions) {
      if (row.account_id === dropped.id) row.account_id = kept.id;
    }
    after.tables.accounts = after.tables.accounts.filter((row) => row !== dropped);
    after.tables.price_history[0] = { ...after.tables.price_history[0], id: "price-replacement" };
    const delta = computeDelta(before, after);
    expect(delta.transactions.changed.length).toBeGreaterThan(0);

    const copy = (await pg.clone()) as PGlite;
    await applyDelta(copy, delta, before, after);
    const count = await copy.query<{ n: number }>(`SELECT count(*)::int AS n FROM "Transaction"`);
    expect(count.rows[0].n).toBe(after.tables.transactions.length);
    await copy.close();
  });

  it("B: leaves the copy unchanged unless it matches before and after", async () => {
    const before = openBackup(cutover, parseKey(KEY)).snapshot;
    const after = structuredClone(before);
    after.tables.transactions[0].notes = "edited";
    after.tables.transactions[1].notes = "edited too";
    const delta = computeDelta(before, after);
    const state = async (copy: PGlite) => (await exportSnapshot(copy)).manifest;

    // A row that the delta never touches differs from the cutover.
    const diverged = (await pg.clone()) as PGlite;
    await diverged.query(`UPDATE "Account" SET name = 'moved on'`);
    const unchanged = await state(diverged);
    await expect(applyDelta(diverged, delta, before, after)).rejects.toThrow(/does not match the cutover/);
    expect(await state(diverged)).toEqual(unchanged);

    // An incomplete delta fails parity and is rolled back.
    delta.transactions.changed.pop();
    const copy = (await pg.clone()) as PGlite;
    const original = await state(copy);
    await expect(applyDelta(copy, delta, before, after)).rejects.toThrow(/No parity/);
    expect(await state(copy)).toEqual(original);
    await diverged.close();
    await copy.close();
  });

  it("the delta CLI reports counts only and applies only with confirmation", async () => {
    const frozen = join(out, "local-20260303T000001000Z.manifest.json");
    const argv = ["--before", cutover, "--after", frozen, "--out", join(scratch, "delta")];
    expect(await runDeltaCli(argv, env)).toBe(0);
    expect(output).toContain("transactions: 1 created, 1 edited, 1 deleted");
    expect(output.join("\n")).not.toContain("tx-after-boundary");
    expect(await runDeltaCli([...argv, "--apply"], env)).toBe(2);
    expect(await runDeltaCli([...argv, "--apply", "--confirm-restored-copy"], env)).toBe(2);
  });
});
