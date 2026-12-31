import { beforeEach, expect, it, vi } from "vitest";
import { getD1Binding } from "@/data/db";
import { syncAll, syncBondQuotes, type SyncReport } from "..";
import { runScheduledSync, TESOURO_CRON } from "../scheduled";

vi.mock("..");

const env = { DB: {} } as CloudflareEnv;
const report: SyncReport = {
  prices: { status: "ok", data: { synced: 2, errors: [] } },
  dividends: { status: "ok", data: { inserted: 0, skipped: 0, errors: [] } },
  ptaxSync: { status: "ok", data: { synced: 0, skipped: 0, errors: [] } },
  ptaxBackfill: { status: "ok", data: { updated: 0, skipped: 0 } },
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(syncAll).mockResolvedValue(report);
});

it("runs the sync with the Worker's own binding and logs the counts", async () => {
  vi.mocked(syncAll).mockImplementation(async () => {
    expect(getD1Binding()).toBe(env.DB);
    return report;
  });
  await runScheduledSync(env);
  expect(syncAll).toHaveBeenCalledOnce();
  expect(console.log).toHaveBeenCalledWith(
    "[cron-sync]",
    expect.stringContaining('"pricesSynced":2'),
  );
});

it("throws when a step fails, so the invocation is recorded as an error", async () => {
  vi.mocked(syncAll).mockResolvedValue({
    ...report,
    ptaxSync: { status: "error", message: "PTAX is down" },
  });
  await expect(runScheduledSync(env)).rejects.toThrow("PTAX: PTAX is down");
  expect(console.error).toHaveBeenCalledWith(
    "[cron-sync]",
    expect.stringContaining('"status":"error"'),
  );
});

it("syncs only bond quotes on the Tesouro schedule", async () => {
  vi.mocked(syncBondQuotes).mockResolvedValue({
    prices: { status: "ok", data: { synced: 3, errors: [] } },
  });
  await runScheduledSync(env, TESOURO_CRON);
  expect(syncAll).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledWith(
    "[cron-sync]",
    expect.stringContaining('"pricesSynced":3'),
  );
});
