/**
 * The first-sync comparison on synthetic data: both real releases, a throwaway
 * PostgreSQL and D1, and recorded provider data. No provider is contacted.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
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
import {
  isCheckoutModified,
  runFirstSyncCli,
} from "../../scripts/first-sync/compare";
import {
  compareAdded,
  compareFigures,
  financialSummary,
  ledgerChanges,
} from "../../scripts/first-sync/diff";
import {
  record,
  runRecordCli,
  type Fetchers,
} from "../../scripts/first-sync/record";
import { replayProviders } from "../../scripts/first-sync/recording";
import { exportSnapshot, writeExport } from "../../scripts/migration/export-pg";
import type { Dataset } from "../../scripts/migration/shared";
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

const HOLIDAYS = new Set(["2024-01-01", "2024-03-29", "2025-01-01"]);

/** The business day whose closing rate BrasilAPI answers for `date`. */
function published(date: Date): string {
  const at = new Date(date);
  while (
    at.getUTCDay() % 6 === 0 ||
    HOLIDAYS.has(at.toISOString().slice(0, 10))
  ) {
    at.setUTCDate(at.getUTCDate() - 1);
  }
  return at.toISOString().slice(0, 10);
}

const fetchers: Fetchers = {
  fetchDividends: async (symbol) => DIVIDENDS[symbol],
  fetchPrices: async () =>
    ["2024-01-01", "2024-06-03", "2024-07-01", "2024-08-01"].map((date) => ({
      date: day(date),
      close: 10,
      currency: "USD",
    })),
  fetchPtaxRates: async (_currency, dates) =>
    new Map(dates.map((date) => [published(date), { buy: 5, sell: 5.1 }])),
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
  // Traded in 2024, settled and therefore taxed in 2025.
  await tx(LATEST_PAIR, "SELL", "2024-12-31", 10, 12);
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
    expect([report.legacy.missingRates, report.next.missingRates]).toEqual([0, 0]);
    expect(
      report.differences.marketData.filter((d: { figure: string }) =>
        d.figure.endsWith("| 2024-01-01"),
      ),
    ).toEqual([]);
    const figures = report.differences.positionsAndIncome.map(
      (d: { figure: string }) => d.figure,
    );
    expect(figures).toContain("Broker (USD, acc) | ZZLATEST | shares");
    expect(figures).toContain(
      "Broker (USD, acc) | ZZOLDER | 2024 | gross dividends",
    );
    expect(figures.some((f: string) => f.includes(ORDINARY))).toBe(false);
    expect(
      report.differences.taxReport.map((d: { figure: string }) => d.figure),
    ).toContain("2024 | totals | dividendsGrossBrl");
    // The sale settles in 2025, so that year is compared too.
    expect(
      report.differences.taxReport.map((d: { figure: string }) => d.figure),
    ).toContain("2025 | asset ZZLATEST | totalCostBrl");
    expect(report).toMatchObject({
      newCheckoutModified: expect.any(Boolean),
      tieOrderSha256: null,
    });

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

  it("compares nothing when a release asks for an unrecorded day", async () => {
    const recording = JSON.parse(readFileSync(provider, "utf8"));
    // The sale's settlement day.
    recording.ptax.USD = recording.ptax.USD.filter(
      (entry: { requested: string }) => entry.requested !== "2025-01-02",
    );
    const file = join(root, "uncovered.json");
    writeFileSync(file, JSON.stringify(recording));
    const out = join(root, "run-uncovered");
    expect(await compare(out, file)).toBe(2);
    expect(readdirSync(out)).toEqual([]);
  });

  it("hashes the tie order the new release was given", async () => {
    const file = join(exported, "tie-order.json");
    writeFileSync(file, '{"schemaVersion":1,"groups":[]}\n');
    try {
      const out = join(root, "run-ties");
      expect(await compare(out)).toBe(1);
      const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
      expect(report.tieOrderSha256).toBe(
        createHash("sha256").update(readFileSync(file)).digest("hex"),
      );
    } finally {
      rmSync(file);
    }
  });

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

describe("recorded PTAX", () => {
  type Trade = [type: string, date: string, symbol?: string];
  const synthetic = (trades: Trade[], stored: [string, string][] = []) =>
    ({
      accounts: [
        { id: "usd", currency: "USD" },
        { id: "brl", currency: "BRL" },
      ],
      transactions: [
        ...trades.map(([type, date, symbol = ORDINARY]) => ({
          accountId: "usd",
          type,
          symbol,
          date: +day(date),
          instrumentType: "EQUITY",
          instrumentProvider: "YAHOO",
        })),
        {
          accountId: "brl",
          type: "BUY",
          symbol: "ZZLOCAL",
          date: +day("2024-05-06"),
          instrumentType: "STOCK",
          instrumentProvider: "YAHOO",
        },
      ],
      fx_rate_history: stored.map(([date, source]) => ({
        currency: "USD",
        source,
        date: +day(date),
      })),
    }) as unknown as Dataset;

  async function recorded(
    dataset: Dataset,
    dividends: string[] = [],
    now = day("2024-12-01"),
  ) {
    const batches: string[][] = [];
    const recording = await record(
      dataset,
      {
        ...fetchers,
        fetchDividends: async () => dividends.map((date) => pay(date)),
        fetchPtaxRates: async (currency, dates) => {
          batches.push(dates.map((date) => date.toISOString().slice(0, 10)));
          return fetchers.fetchPtaxRates(currency, dates);
        },
      },
      now,
    );
    return { recording, batches, asked: batches.flat().sort() };
  }

  it("asks only for trade days, settlement days and recorded ex-dates", async () => {
    const { asked } = await recorded(
      synthetic([
        ["BUY", "2024-03-05"],
        ["SELL", "2024-06-03"],
      ]),
      // The first is from before the first trade: it is never imported.
      ["2024-02-01", "2024-07-01"],
    );
    expect(asked).toEqual([
      "2024-03-05",
      "2024-06-03",
      "2024-06-04",
      "2024-07-01",
    ]);
  });

  it("skips days the export already has a PTAX rate for, today and later", async () => {
    const { asked, recording } = await recorded(
      synthetic(
        [
          ["BUY", "2024-03-05"],
          ["BUY", "2024-03-06"],
          ["BUY", "2024-03-07"],
          ["SELL", "2024-07-01"],
        ],
        [
          ["2024-03-05", "PTAX"],
          ["2024-03-06", "OTHER"],
        ],
      ),
      ["2024-08-01"],
      day("2024-07-01"),
    );
    expect(asked).toEqual(["2024-03-06", "2024-03-07"]);
    expect(Object.keys(recording.ptax)).toEqual(["USD"]);
  });

  it("asks in batches the client accepts", async () => {
    const trades = Array.from(
      { length: 22 },
      (_, i): Trade => ["BUY", `2024-05-${String(i + 1).padStart(2, "0")}`],
    );
    const { batches } = await recorded(synthetic(trades));
    expect(batches.map((batch) => batch.length)).toEqual([20, 2]);
  });

  it("fails when a day gets no rate", async () => {
    await expect(
      record(synthetic([["BUY", "2024-03-05"]]), {
        ...fetchers,
        fetchPtaxRates: async () => new Map(),
      }),
    ).rejects.toThrow();
  });

  it("gives a holiday the same rate in both releases", async () => {
    const { recording } = await recorded(synthetic([["BUY", "2024-03-29"]]));
    const replay = replayProviders(recording);
    const { fetchPtaxRates } = replay.modules["@/integrations/ptax"];
    const expected = [["2024-03-28", { buy: 5, sell: 5.1 }]];
    // The legacy release asks for a range from a week before.
    expect([
      ...(await fetchPtaxRates("USD", day("2024-03-22"), day("2024-03-29"))),
    ]).toEqual(expected);
    expect([...(await fetchPtaxRates("USD", [day("2024-03-29")]))]).toEqual(
      expected,
    );
    expect(replay.misses()).toBe(0);
  });

  it("rejects a past day that was not recorded, but not today or later", async () => {
    const { recording } = await recorded(synthetic([["BUY", "2024-03-05"]]));
    const replay = replayProviders(recording);
    const { fetchPtaxRates } = replay.modules["@/integrations/ptax"];
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect(await fetchPtaxRates("USD", [new Date(), tomorrow])).toEqual(
      new Map(),
    );
    expect(replay.misses()).toBe(0);
    // A rate of the day before is recorded, and must not be lent.
    await expect(
      fetchPtaxRates("USD", [day("2024-03-05"), day("2024-03-06")]),
    ).rejects.toThrow();
    expect(replay.misses()).toBe(1);
  });
});

describe("first sync command line", () => {
  // Vitest resolves `@/` by itself; the script runner does not.
  it("loads outside the test runner", () => {
    const run = spawnSync(
      "npm",
      ["run", "--silent", "first-sync:compare"],
      { encoding: "utf8" },
    );
    expect(run.stderr).toContain("Pass --from");
    expect(run.status).toBe(2);
  });
});

describe("checkout cleanliness", () => {
  it.each([
    ["package-lock.json", true],
    ["wrangler.jsonc", true],
    ["untracked.ts", true],
    ["private/report.md", false],
  ])("after writing %s, reports modified: %s", (path, modified) => {
    const repo = mkdtempSync(join(root, "repo-"));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
        { cwd: repo, stdio: "ignore" },
      );
    git("init");
    writeFileSync(join(repo, ".gitignore"), "/private/\n");
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    writeFileSync(join(repo, "wrangler.jsonc"), "{}\n");
    git("add", ".");
    git("commit", "-m", "base");
    // A user setting must not hide untracked files.
    git("config", "status.showUntrackedFiles", "no");
    expect(isCheckoutModified(repo)).toBe(false);
    mkdirSync(join(repo, "private"), { recursive: true });
    writeFileSync(join(repo, path), "changed\n");
    expect(isCheckoutModified(repo)).toBe(modified);
  });
});

describe("accounts that share a name", () => {
  const stamp = Date.parse("2024-06-03");
  const account = (id: string) => ({ id, name: "Broker", currency: "USD" });
  const row = (id: string, accountId: string) => ({
    id,
    accountId,
    symbol: "VT",
    type: "DIVIDEND",
    isDrip: false,
    date: stamp,
    createdAt: stamp,
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    quantity: 10,
    unitPrice: 1,
    fee: 0,
    nraTax: 0,
  });
  const dataset = (transactions: ReturnType<typeof row>[]) =>
    ({
      accounts: [account("acc-a"), account("acc-b")],
      transactions,
    }) as unknown as Dataset;

  it("keeps their added rows and income apart", () => {
    const before = dataset([]);
    const legacy = dataset([row("1", "acc-a")]);
    const next = dataset([row("2", "acc-b")]);
    const rows = compareAdded(
      ledgerChanges(before, legacy).added,
      ledgerChanges(before, next).added,
    );
    expect(rows.onlyLegacy).toMatchObject([{ accountId: "acc-a" }]);
    expect(rows.onlyNew).toMatchObject([{ accountId: "acc-b" }]);
    expect(rows.different).toEqual([]);
    expect(
      compareFigures(financialSummary(legacy), financialSummary(next)).map(
        (difference) => difference.figure,
      ),
    ).toEqual([
      "Broker (USD, acc-a) | VT | 2024 | gross dividends",
      "Broker (USD, acc-a) | VT | 2024 | tax withheld",
      "Broker (USD, acc-b) | VT | 2024 | gross dividends",
      "Broker (USD, acc-b) | VT | 2024 | tax withheld",
    ]);
  });

  it("names the account of a changed row", () => {
    const before = dataset([row("1", "acc-b")]);
    const after = dataset([{ ...row("1", "acc-b"), quantity: 11 }]);
    expect(ledgerChanges(before, after).changed).toMatchObject([
      { accountId: "acc-b" },
    ]);
  });
});
