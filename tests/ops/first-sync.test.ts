/**
 * The first-sync comparison on synthetic data: both real releases, a throwaway
 * PostgreSQL and D1, and recorded provider data. No provider is contacted.
 */
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runFirstSyncCli } from "../../scripts/first-sync/compare";
import { runRecordCli, type Fetchers } from "../../scripts/first-sync/record";
import { exportSnapshot, writeExport } from "../../scripts/migration/export-pg";
import { createLegacyPg, insertRow } from "../parity/pg-source";

const root = mkdtempSync(join(tmpdir(), "simplefolio-first-sync-test-"));
const exported = join(root, "export");
const provider = join(root, "provider.json");
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const output: string[] = [];

/** Partly recorded, latest date: the legacy release saved one of two payouts. */
const LATEST_PAIR = "ZZLATEST";
/** The same, with a later payout already on record. */
const OLDER_PAIR = "ZZOLDER";
const ORDINARY = "ZZPLAIN";

const pay = (exDate: string, amount = 1) => ({ exDate: day(exDate), amount });
const DIVIDENDS: Record<string, ReturnType<typeof pay>[]> = {
  [LATEST_PAIR]: [pay("2024-06-03"), pay("2024-06-03", 0.5), pay("2024-07-01")],
  [OLDER_PAIR]: [
    pay("2024-06-03"),
    pay("2024-06-03", 0.5),
    pay("2024-07-01"),
    pay("2024-08-01"),
  ],
  [ORDINARY]: [pay("2024-06-03"), pay("2024-07-01")],
};

const fetchers: Fetchers = {
  fetchDividends: async (symbol) => DIVIDENDS[symbol],
  fetchPrices: async () =>
    ["2024-01-01", "2024-06-03", "2024-07-01", "2024-08-01"].map((date) => ({
      date: day(date),
      close: 10,
      currency: "USD",
    })),
  fetchPtaxRates: async (_currency, from) => {
    const rates = new Map<string, { buy: number; sell: number }>();
    for (let time = +from; time <= +day("2024-08-15"); time += 86_400_000) {
      rates.set(new Date(time).toISOString().slice(0, 10), { buy: 5, sell: 5.1 });
    }
    return rates;
  },
};

async function seed() {
  const pg = await createLegacyPg();
  const stamp = day("2024-01-01");
  await insertRow(pg, "User", { id: "default", name: "Synthetic", createdAt: stamp });
  await insertRow(pg, "Account", {
    id: "acc",
    name: "Broker",
    currency: "USD",
    userId: "default",
    createdAt: stamp,
    updatedAt: stamp,
  });
  let n = 0;
  const tx = async (symbol: string, type: string, date: string, quantity: number, unitPrice: number, isDrip = false) => {
    const recorded = new Date(+stamp + ++n * 1000);
    await insertRow(pg, "Transaction", {
      id: `tx-${n}`,
      type,
      symbol,
      date: day(date),
      quantity,
      unitPrice,
      reinvestDividends: n <= 3,
      isDrip,
      accountId: "acc",
      createdAt: recorded,
      updatedAt: recorded,
    });
  };
  for (const symbol of [LATEST_PAIR, OLDER_PAIR, ORDINARY]) {
    await tx(symbol, "BUY", "2024-01-01", 100, 10);
  }
  for (const symbol of [LATEST_PAIR, OLDER_PAIR]) {
    await tx(symbol, "DIVIDEND", "2024-06-03", 100, 1);
    await tx(symbol, "BUY", "2024-06-03", 10, 10, true);
  }
  await tx(OLDER_PAIR, "DIVIDEND", "2024-07-01", 110, 1);
  await tx(OLDER_PAIR, "BUY", "2024-07-01", 11, 10, true);
  writeExport(exported, await exportSnapshot(pg));
  await pg.close();
}

const compare = (out: string, file = provider) =>
  runFirstSyncCli([
    "--from", exported,
    "--provider", file,
    "--nra-tax", "none",
    "--out", out,
  ]);

beforeAll(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      output.push(args.join(" "));
    });
  }
  await seed();
  expect(await runRecordCli(["--from", exported, "--out", provider], fetchers)).toBe(0);
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("first sync comparison", () => {
  it("reports every difference of legacy same-day partial payouts", async () => {
    const out = join(root, "run-1");
    output.length = 0;
    expect(await compare(out)).toBe(1);

    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
    const brief = (rows: { symbol: string; type: string; date: string; quantity: number }[]) =>
      rows.map((r) => `${r.symbol} ${r.type} ${r.date} ${+r.quantity.toFixed(4)}`).sort();
    const { rows } = report.differences;

    // Latest date: only the new release adds the missing payout, backdated.
    expect(brief(rows.onlyNew)).toEqual([
      "ZZLATEST BUY 2024-06-03 5",
      "ZZLATEST DIVIDEND 2024-06-03 100",
    ]);
    expect(rows.onlyNew.every((r: { backdated: boolean }) => r.backdated)).toBe(true);
    // ...which changes July's share count.
    expect(
      rows.different.map((d: { legacy: { quantity: number }; next: { quantity: number } }) => [d.legacy.quantity, d.next.quantity]),
    ).toEqual([[11, 11.5], [110, 115]]);
    // Older date: the new release holds what the legacy one imports.
    expect(brief(rows.onlyLegacy)).toEqual([
      "ZZOLDER BUY 2024-08-01 12.1",
      "ZZOLDER DIVIDEND 2024-08-01 121",
    ]);
    expect(report.next.held).toMatchObject([{ symbol: OLDER_PAIR }]);
    expect(report.legacy.held).toEqual([]);
    expect(report.differences.held).toHaveLength(1);
    const figures = report.differences.positionsAndIncome.map(
      (d: { figure: string }) => d.figure,
    );
    expect(figures).toContain("Broker (USD) | ZZLATEST | shares");
    expect(figures).toContain("Broker (USD) | ZZOLDER | 2024 | gross dividends");
    expect(figures.some((f: string) => f.includes(ORDINARY))).toBe(false);
    expect(
      report.differences.taxReport.map((d: { figure: string }) => d.figure),
    ).toContain("2024 | totals | dividendsGrossBrl");

    // Owner-only files, temporary copies removed, nothing private printed.
    expect(readdirSync(out).sort()).toEqual(["report.json", "report.md"]);
    expect(statSync(out).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(out)) {
      expect(statSync(join(out, name)).mode & 0o777).toBe(0o600);
    }
    expect(output.join("\n")).toContain("OWNER REVIEW REQUIRED");
    expect(output.join("\n")).not.toMatch(/ZZ|Broker|dividendsGross/);
  });

  it("gives the same result when repeated", async () => {
    const read = (run: string) =>
      JSON.parse(readFileSync(join(root, run, "report.json"), "utf8")).summary;
    expect(await compare(join(root, "run-2"))).toBe(1);
    expect(read("run-2")).toEqual(read("run-1"));
    // Never overwrites an earlier report.
    expect(await compare(join(root, "run-1"))).toBe(2);
  });

  it.each(["dividends", "prices", "ptax"])(
    "compares nothing when recorded %s are missing",
    async (kind) => {
      const recording = JSON.parse(readFileSync(provider, "utf8"));
      delete recording[kind][kind === "ptax" ? "USD" : ORDINARY];
      const file = join(root, `partial-${kind}.json`);
      writeFileSync(file, JSON.stringify(recording));
      const out = join(root, `run-${kind}`);
      expect(await compare(out, file)).toBe(2);
      expect(readdirSync(out)).toEqual([]);
    },
  );

  it("refuses an altered export and a missing tax rate", async () => {
    expect(
      await runFirstSyncCli(["--from", exported, "--provider", provider, "--out", join(root, "no-tax")]),
    ).toBe(2);
    const file = join(exported, "transactions.json");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace('"quantity": 100', '"quantity": 101'));
    expect(await compare(join(root, "altered"))).toBe(2);
    writeFileSync(file, original);
  });
});
