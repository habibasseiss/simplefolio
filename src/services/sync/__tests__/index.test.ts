import { beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeSyncReport, syncAll, type SyncReport } from "..";
import { importAllDividends } from "../dividends";
import { syncPrices } from "../prices";
import { backfillFxSnapshots, syncPtaxRates } from "../ptax";

vi.mock("../dividends");
vi.mock("../prices");
vi.mock("../ptax");

const done = { inserted: 1, skipped: 0, errors: [] };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(syncPrices).mockResolvedValue({ synced: 1, errors: [] });
  vi.mocked(importAllDividends).mockResolvedValue(done);
  vi.mocked(syncPtaxRates).mockResolvedValue({
    synced: 1,
    skipped: 0,
    errors: [],
  });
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
    prices: { synced: 1, errors: [] },
    dividends: done,
    ptaxSync: { synced: 1, skipped: 0, errors: [] },
    ptaxBackfill: { updated: 1, skipped: 0 },
  });
});

it("captures a failing step and still runs the later ones", async () => {
  vi.mocked(syncPrices).mockRejectedValue(new Error("boom"));
  vi.mocked(syncPtaxRates).mockRejectedValue(new Error("bang"));
  expect(await syncAll("u")).toEqual({
    prices: { error: "Error: boom" },
    dividends: done,
    ptaxSync: { error: "Error: bang" },
    ptaxBackfill: { updated: 1, skipped: 0 },
  });
});

describe("analyzeSyncReport", () => {
  const okReport: SyncReport = {
    prices: { synced: 4, errors: [] },
    dividends: { inserted: 2, skipped: 1, errors: [] },
    ptaxSync: { synced: 3, skipped: 5, errors: [] },
    ptaxBackfill: { updated: 2, skipped: 0 },
  };

  it("classifies a clean report as ok with accurate counts", () => {
    const summary = analyzeSyncReport(okReport);
    expect(summary.status).toBe("ok");
    expect(summary.hasErrors).toBe(false);
    expect(summary.hasWarnings).toBe(false);
    expect(summary.failedSteps).toEqual([]);
    expect(summary.partialSteps).toEqual([]);
    expect(summary.warningSteps).toEqual([]);
    expect(summary.counts).toEqual({
      pricesSynced: 4,
      dividendsInserted: 2,
      dividendsSkipped: 1,
      ptaxSynced: 3,
      ptaxSkipped: 5,
      snapshotsUpdated: 2,
      snapshotsSkipped: 0,
    });
    expect(summary.failures).toEqual([]);
    expect(summary.warnings).toEqual([]);
  });

  it("classifies non-fatal warnings without errors as warning", () => {
    const summary = analyzeSyncReport({
      ...okReport,
      prices: {
        synced: 2,
        errors: [],
        warnings: ["Tesouro Direto release is partial (missing 1 bond)"],
      },
      dividends: {
        inserted: 0,
        skipped: 1,
        errors: [],
        warnings: [
          { symbol: "AAPL", warning: "Skipped unverified historical payout" },
        ],
      },
    });
    expect(summary.status).toBe("warning");
    expect(summary.hasErrors).toBe(false);
    expect(summary.hasWarnings).toBe(true);
    expect(summary.warningSteps).toEqual(["prices", "dividends"]);
    expect(summary.warnings).toHaveLength(2);
  });

  it("classifies a single step failure as partial", () => {
    const summary = analyzeSyncReport({
      ...okReport,
      ptaxBackfill: { error: "Error: D1 busy" },
    });
    expect(summary.status).toBe("partial");
    expect(summary.hasErrors).toBe(true);
    expect(summary.failedSteps).toEqual(["ptaxBackfill"]);
    expect(summary.failures).toEqual(["ptaxBackfill: Error: D1 busy"]);
  });

  it("classifies non-empty per-step error lists as partial while retaining warnings", () => {
    const summary = analyzeSyncReport({
      prices: {
        synced: 3,
        errors: ["AAPL"],
        warnings: ["Tesouro Direto data is stale"],
      },
      dividends: {
        inserted: 1,
        skipped: 0,
        errors: [{ symbol: "MSFT", error: "Failed to fetch dividends" }],
      },
      ptaxSync: {
        synced: 1,
        skipped: 0,
        errors: ["USD: upstream 503"],
      },
      ptaxBackfill: { updated: 1, skipped: 0 },
    });
    expect(summary.status).toBe("partial");
    expect(summary.hasErrors).toBe(true);
    expect(summary.hasWarnings).toBe(true);
    expect(summary.partialSteps).toEqual(["prices", "dividends", "ptaxSync"]);
    expect(summary.warningSteps).toEqual(["prices"]);
    expect(summary.failures).toHaveLength(3);
    expect(summary.warnings).toEqual(["prices: Tesouro Direto data is stale"]);
  });

  it("classifies all four steps failing as failed", () => {
    const summary = analyzeSyncReport({
      prices: { error: "Error: prices down" },
      dividends: { error: "Error: dividends down" },
      ptaxSync: { error: "Error: ptax down" },
      ptaxBackfill: { error: "Error: backfill down" },
    });
    expect(summary.status).toBe("failed");
    expect(summary.hasErrors).toBe(true);
    expect(summary.failedSteps).toEqual([
      "prices",
      "dividends",
      "ptaxSync",
      "ptaxBackfill",
    ]);
  });

  it("sanitizes secret tokens, Basic auth, multi-cookie headers, JSON credential fields, Drizzle queries, and multiline stacks", () => {
    const summary = analyzeSyncReport({
      ...okReport,
      ptaxSync: {
        error:
          'Error: Authorization: Bearer topsecret123 Authorization: Basic dXNlcjpwYXNz Cookie: a=1; CF_Authorization=jwt-secret-999; session=sess-888 {"authorization":"Basic c2VjcmV0Mg==","token":"tok-777","secret":"sec-666","cookie":"c1=1; CF_Authorization=jwt-555","CF-Access-Client-Secret":"leak999"} https://user:pass@host/api?token=abc\n    at secretFn (/app/src/secret.ts:12:3)',
      },
      ptaxBackfill: {
        error:
          "Failed query: INSERT INTO transactions (account_id, symbol, quantity) VALUES (?, ?, ?)\nparams: acc-secret-1,AAPL,987.65",
      },
    });
    const ptaxFailure = summary.failures[0] ?? "";
    expect(ptaxFailure).not.toContain("topsecret123");
    expect(ptaxFailure).not.toContain("dXNlcjpwYXNz");
    expect(ptaxFailure).not.toContain("jwt-secret-999");
    expect(ptaxFailure).not.toContain("sess-888");
    expect(ptaxFailure).not.toContain("c2VjcmV0Mg==");
    expect(ptaxFailure).not.toContain("tok-777");
    expect(ptaxFailure).not.toContain("sec-666");
    expect(ptaxFailure).not.toContain("jwt-555");
    expect(ptaxFailure).not.toContain("leak999");
    expect(ptaxFailure).not.toContain("user:pass");
    expect(ptaxFailure).not.toContain("token=abc");
    expect(ptaxFailure).not.toContain("\n");

    const dbFailure = summary.failures[1] ?? "";
    expect(dbFailure).not.toContain("acc-secret-1");
    expect(dbFailure).not.toContain("AAPL");
    expect(dbFailure).not.toContain("987.65");
    expect(dbFailure).not.toContain("INSERT INTO");
  });

  it("never logs raw Drizzle errors or query parameters from syncAll", async () => {
    const drizzleErr = Object.assign(
      new Error(
        "Failed query: INSERT INTO transactions (account_id, symbol, quantity) VALUES (?, ?, ?)\nparams: acc-secret-1,AAPL,987.65",
      ),
      {
        code: "SQLITE_BUSY",
        query: "INSERT INTO transactions ...",
        params: ["acc-secret-1", "AAPL", 987.65],
      },
    );
    vi.mocked(syncPrices).mockRejectedValueOnce(drizzleErr);

    const report = await syncAll("u");
    expect("error" in report.prices && report.prices.error).not.toContain("acc-secret-1");
    expect("error" in report.prices && report.prices.error).not.toContain("AAPL");
    expect("error" in report.prices && report.prices.error).not.toContain("987.65");

    const loggedCalls = vi.mocked(console.error).mock.calls;
    expect(loggedCalls.length).toBeGreaterThan(0);
    for (const args of loggedCalls) {
      for (const arg of args) {
        expect(arg).not.toBeInstanceOf(Error);
      }
      const serialized = args.map(String).join(" ");
      expect(serialized).not.toContain("acc-secret-1");
      expect(serialized).not.toContain("AAPL");
      expect(serialized).not.toContain("987.65");
      expect(serialized).not.toContain("INSERT INTO");
    }
  });
});
