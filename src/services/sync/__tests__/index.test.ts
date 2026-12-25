import { beforeEach, expect, it, vi } from "vitest";
import { syncAll } from "..";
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
