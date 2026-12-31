import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncAll, type SyncReport } from "..";
import { importAllDividends } from "../dividends";
import { syncUsdRates } from "../fx-rates";
import { syncPrices } from "../prices";
import { backfillFxSnapshots, syncPtaxRates } from "../ptax";
import {
  formatSyncError,
  logSyncError,
  summarizeSyncReport,
} from "../report";

vi.mock("../dividends");
vi.mock("../fx-rates");
vi.mock("../prices");
vi.mock("../ptax");

const done = { inserted: 1, skipped: 0, errors: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });

/** The shape of a Drizzle error: the SQL and its values are in the message. */
const drizzleError = Object.assign(
  new Error("Failed query: INSERT INTO transactions VALUES (?)\nparams: AAPL,987.65"),
  { query: "INSERT INTO transactions VALUES (?)", params: ["AAPL", 987.65] },
);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(syncPrices).mockResolvedValue({ synced: 1, errors: [] });
  vi.mocked(syncUsdRates).mockResolvedValue([]);
  vi.mocked(importAllDividends).mockResolvedValue(done);
  vi.mocked(syncPtaxRates).mockResolvedValue({ synced: 1, skipped: 0, errors: [] });
  vi.mocked(backfillFxSnapshots).mockResolvedValue({ updated: 1, skipped: 0 });
});

it("finishes each step before starting the next", async () => {
  const finished: string[] = [];
  vi.mocked(syncPrices).mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    finished.push("prices");
    return { synced: 1, errors: [] };
  });
  vi.mocked(importAllDividends).mockImplementation(async () => {
    expect(finished).toEqual(["prices"]);
    return done;
  });
  expect(await syncAll("u")).toEqual({
    prices: ok({ synced: 1, errors: [] }),
    dividends: ok(done),
    ptaxSync: ok({ synced: 1, skipped: 0, errors: [] }),
    ptaxBackfill: ok({ updated: 1, skipped: 0 }),
  });
});

it("captures a failing step and still runs the later ones", async () => {
  vi.mocked(syncPrices).mockRejectedValue(new Error("boom"));
  vi.mocked(syncPtaxRates).mockRejectedValue(new Error("bang"));
  expect(await syncAll("u")).toEqual({
    prices: { status: "error", message: "boom" },
    dividends: ok(done),
    ptaxSync: { status: "error", message: "bang" },
    ptaxBackfill: ok({ updated: 1, skipped: 0 }),
  });
});

it("marks a step that left items out as partial, with each reason", async () => {
  vi.mocked(syncPrices).mockResolvedValue({
    synced: 0,
    errors: ["AAPL"],
    warnings: ["Tesouro data is stale"],
  });
  vi.mocked(importAllDividends).mockResolvedValue({
    ...done,
    errors: [{ symbol: "VT", error: "No price to reinvest the dividend." }],
    warnings: [{ symbol: "MSFT", warning: "Skipped unverified payout." }],
  });
  const report = await syncAll("u");
  expect(report.prices).toMatchObject({
    status: "partial",
    errors: ["could not fetch AAPL"],
    warnings: ["Tesouro data is stale"],
  });
  expect(report.dividends).toMatchObject({
    status: "partial",
    errors: ["VT: No price to reinvest the dividend."],
    warnings: ["MSFT: Skipped unverified payout."],
  });
  const summary = summarizeSyncReport(report);
  expect(summary.status).toBe("error");
  expect(summary.issues).toContain("Dividends: VT: No price to reinvest the dividend.");
  expect(summary.briefIssues).toEqual([
    "Prices: could not fetch AAPL",
    "Prices: Tesouro data is stale",
    "Dividends: could not import VT",
    "Dividends: skipped unverified historical payouts for MSFT",
  ]);
  expect(summary.counts.dividendsInserted).toBe(1);
});

it("marks a step that only warned as a warning", async () => {
  vi.mocked(syncPrices).mockResolvedValue({ synced: 1, errors: [], warnings: ["stale"] });
  expect((await syncAll("u")).prices).toMatchObject({ status: "warning", warnings: ["stale"] });
});

it("warns when exchange rates could not be stored, keeping the prices", async () => {
  vi.mocked(syncUsdRates).mockResolvedValueOnce(["no current exchange rate for BRL"]);
  expect((await syncAll("u")).prices).toMatchObject({
    status: "warning",
    data: { synced: 1 },
    warnings: ["no current exchange rate for BRL"],
  });

  vi.mocked(syncUsdRates).mockRejectedValueOnce(drizzleError);
  expect((await syncAll("u")).prices).toMatchObject({
    status: "warning",
    warnings: ["exchange rates: Database query failed"],
  });
});

it("keeps SQL and bound values out of the report and the logs", async () => {
  vi.mocked(syncPrices).mockRejectedValue(drizzleError);
  const report = await syncAll("u");
  expect(report.prices).toEqual({ status: "error", message: "Database query failed" });
  const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
  expect(logged).toContain("sync.step.failed");
  expect(logged).not.toMatch(/AAPL|987\.65|INSERT/);
});

describe("formatSyncError", () => {
  it("keeps one line, without URL query strings", () => {
    expect(
      formatSyncError(new Error("GET https://x.test/v1?crumb=abc failed\n  at f")),
    ).toBe("GET https://x.test/v1 failed");
  });

  it("hides D1 errors and URL credentials", () => {
    expect(formatSyncError(new Error("D1_ERROR: no such column: AAPL"))).toBe(
      "Database query failed",
    );
    expect(
      formatSyncError(new Error("GET https://user:s3cret@x.test/v1?k=1 failed")),
    ).toBe("GET https://x.test/v1 failed");
  });

  it("does not print values that are not errors", () => {
    expect(formatSyncError({ secret: 1 })).toBe("Unknown error");
  });
});

it("logs the status and cause identifiers, never a message", () => {
  const cause = Object.assign(new TypeError("AAPL 987.65"), { code: "ECONNRESET" });
  logSyncError("e", Object.assign(new Error("AAPL", { cause }), { status: 503 }));
  logSyncError("e", new Error("wrapped", { cause: new Error("D1_ERROR: AAPL") }));
  const [first, second] = vi.mocked(console.error).mock.calls.map((call) => String(call[1]));
  expect(JSON.parse(String(first))).toEqual({
    event: "e",
    errorName: "Error",
    httpStatus: 503,
    causeName: "TypeError",
    causeCode: "ECONNRESET",
  });
  expect(JSON.parse(String(second))).toMatchObject({ category: "database" });
  expect(`${first}${second}`).not.toMatch(/AAPL|987/);
});

describe("summarizeSyncReport", () => {
  const clean: SyncReport = {
    prices: ok({ synced: 4, errors: [] }),
    dividends: ok(done),
    ptaxSync: ok({ synced: 3, skipped: 5, errors: [] }),
    ptaxBackfill: ok({ updated: 2, skipped: 0 }),
  };

  it("counts what a clean run wrote", () => {
    expect(summarizeSyncReport(clean)).toEqual({
      status: "ok",
      issues: [],
      briefIssues: [],
      counts: { pricesSynced: 4, dividendsInserted: 1, ptaxSynced: 3, snapshotsUpdated: 2 },
    });
  });

  it("is a warning when nothing was left out", () => {
    const summary = summarizeSyncReport({
      ...clean,
      prices: { status: "warning", data: { synced: 1, errors: [] }, warnings: ["stale"] },
    });
    expect(summary).toMatchObject({ status: "warning", issues: ["Prices: stale"] });
  });

  it.each<[string, Partial<SyncReport>]>([
    ["a step threw", { ptaxBackfill: { status: "error", message: "busy" } }],
    [
      "an item failed",
      { prices: { status: "partial", data: { synced: 0, errors: ["X"] }, errors: ["x"], warnings: [] } },
    ],
  ])("is an error when %s", (_name, change) => {
    expect(summarizeSyncReport({ ...clean, ...change }).status).toBe("error");
  });
});
