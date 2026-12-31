/**
 * Backup and restore drills on synthetic data in isolated local D1
 * directories.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupCli } from "../../scripts/backup-d1";
import { expiredBackups, openBackup, parseKey } from "../../scripts/ops/backup-format";
import { runRestoreCli } from "../../scripts/restore-d1";
import { createLocalD1 } from "../d1/setup";
import { seedD1, SYNTHETIC_TRANSACTIONS } from "./fixtures";

const KEY = "ab".repeat(32);
const env = { BACKUP_ENCRYPTION_KEY: KEY };
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-recovery-test-"));
const source = join(scratch, "live-d1");
let output: string[] = [];

beforeEach(() => {
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...a) => void output.push(a.join(" ")));
  }
});

afterAll(() => {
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

let baseline: string;

beforeAll(async () => {
  const handle = await createLocalD1({ persistPath: join(source, "v3") });
  await seedD1(handle.db);
  // Values a text dump could mangle.
  await handle.binding
    .prepare("UPDATE transactions SET notes = ?, quantity = ?, unit_price = ? WHERE id = 'tx-05-acme-sameday-buy'")
    .bind("linha 1\nlinha 2\r\n'aspas'; -- ‘ação’ 📈 \\x", 0.1 + 0.2, 1 / 3)
    .run();
  await handle.dispose();
});

describe("encrypted backup", () => {
  it("writes an unreadable, verified, dated copy in two places", async () => {
    const out = join(scratch, "backups");
    const offsite = join(scratch, "offsite");
    mkdirSync(offsite);
    writeFileSync(join(offsite, ".simplefolio-offsite"), "");
    baseline = await backup(source, out, "2026-03-01T00:00:00.000Z", ["--offsite", offsite]);

    expect([".simplefolio-offsite", ...readdirSync(out)].sort()).toEqual(readdirSync(offsite).sort());
    const manifest = JSON.parse(readFileSync(baseline, "utf8"));
    expect(manifest.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(openBackup(baseline, parseKey(KEY)).tables.transactions.count).toBe(SYNTHETIC_TRANSACTIONS.length);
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

    expect(() => openBackup(baseline, parseKey("cd".repeat(32)))).toThrow(/cannot be decrypted/);
    const original = readFileSync(baseline, "utf8");
    writeFileSync(baseline, original.replace("2026-03-01", "2026-03-02"));
    expect(() => openBackup(baseline, parseKey(KEY))).toThrow(/cannot be decrypted/);
    writeFileSync(baseline, original);
  });

  it("refuses a remote backup of an unprovisioned environment or without an off-site copy", async () => {
    const dump = vi.fn();
    for (const argv of [["--env", "staging", "--offsite", join(scratch, "o")], ["--env", "typo"], []]) {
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
  it("rebuilds a fresh database with the ledger, rows and recorded order intact", async () => {
    const target = join(scratch, "restored-d1");
    expect(await restore(baseline, target)).toBe(0);
    const query = [
      "SELECT * FROM transactions ORDER BY sequence",
      "SELECT name FROM d1_migrations ORDER BY name",
      "SELECT seq FROM sqlite_sequence WHERE name = 'transactions'",
      "SELECT * FROM users ORDER BY id",
      "SELECT * FROM accounts ORDER BY id",
      "SELECT * FROM symbols ORDER BY ticker",
      "SELECT * FROM price_history ORDER BY id",
      "SELECT * FROM fx_rate_history ORDER BY id",
    ];
    expect(await sql(target, ...query)).toEqual(await sql(source, ...query));
  });

  it("refuses a nonempty target and a wrong key without writing", async () => {
    const target = join(scratch, "occupied-d1");
    expect(await restore(baseline, target)).toBe(0);
    const before = await sql(target, "SELECT * FROM transactions");
    expect(await restore(baseline, target)).toBe(1);
    expect(await sql(target, "SELECT * FROM transactions")).toEqual(before);

    const untouched = join(scratch, "untouched-d1");
    expect(await restore(baseline, untouched, { BACKUP_ENCRYPTION_KEY: "cd".repeat(32) })).toBe(1);
    expect(existsSync(untouched)).toBe(false);
  });
});

describe("recovery drill", () => {
  it("restores writes made after an earlier backup, edits and deletions included", async () => {
    const out = join(scratch, "drill");
    const at = Date.parse("2026-03-03T00:00:00.000Z");
    await sql(
      source,
      `INSERT INTO transactions (id, type, symbol, instrument_type, instrument_provider, date, quantity, unit_price, fee, account_id, created_at, updated_at, fx_snapshots)
       SELECT 'tx-after-boundary', 'BUY', symbol, instrument_type, instrument_provider, ${at}, 2.5, 101.25, 0, account_id, ${at}, ${at}, fx_snapshots FROM transactions WHERE id = 'tx-05-acme-sameday-buy'`,
      `UPDATE transactions SET unit_price = 99.5, notes = 'edited later', updated_at = ${at} WHERE id = 'tx-05-acme-sameday-buy'`,
      `DELETE FROM transactions WHERE id = 'tx-11-tie-glob-div'`,
    );
    const frozen = await backup(source, out, "2026-03-03T00:00:01.000Z");
    const target = join(scratch, "incident-d1");
    expect(await restore(frozen, target)).toBe(0);

    const query = "SELECT * FROM transactions ORDER BY sequence";
    expect(await sql(target, query)).toEqual(await sql(source, query));
    const [ids] = await sql(
      target,
      "SELECT id FROM transactions WHERE id IN ('tx-after-boundary', 'tx-11-tie-glob-div')",
    );
    expect(ids).toEqual([{ id: "tx-after-boundary" }]);
  });
});
