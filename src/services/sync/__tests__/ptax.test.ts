import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findPtaxRate,
  FxRateTable,
  loadPtaxRates,
  savePtaxRates,
} from "@/data/fx-rates";
import {
  findForeignRateDates,
  findTransactionsWithoutSnapshot,
  setFxSnapshot,
} from "@/data/transactions";
import { PtaxFetchError } from "@/domain/transaction/ptax";
import { fetchPtaxRates } from "@/integrations/ptax";
import { backfillFxSnapshots, getPtaxSnapshot, syncPtaxRates } from "../ptax";

vi.mock("@/data/transactions");
vi.mock("@/integrations/ptax");
vi.mock("@/data/fx-rates", async (importActual) => ({
  FxRateTable: (await importActual<typeof import("@/data/fx-rates")>())
    .FxRateTable,
  findPtaxRate: vi.fn(),
  loadPtaxRates: vi.fn(),
  savePtaxRates: vi.fn(),
}));

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const TODAY = "2025-04-22";
const HOLIDAY = "2025-04-21";
const THURSDAY = "2025-04-17";
const rate = { buy: 5.85, sell: 5.86 };
const storedRate = { buyRate: 5.85, sellRate: 5.86 };
const snapshot = { "USD/BRL": { source: "PTAX", ...rate } };

const table = (...dates: string[]) =>
  new FxRateTable(
    dates.map((date) => ({ date: day(date), currency: "USD", ...storedRate })),
  );

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: new Date(`${TODAY}T15:00:00Z`), toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(loadPtaxRates).mockResolvedValue(table());
  vi.mocked(savePtaxRates).mockImplementation(async (rates) => rates.length);
  vi.mocked(setFxSnapshot).mockImplementation(async (ids) => ids.length);
  vi.mocked(fetchPtaxRates).mockResolvedValue(new Map([[THURSDAY, rate]]));
});
afterEach(() => vi.useRealTimers());

describe("syncPtaxRates", () => {
  const trades = (...dates: string[]) =>
    vi
      .mocked(findForeignRateDates)
      .mockResolvedValue(new Map([["USD", dates.map(day)]]));

  it("does nothing without foreign transactions", async () => {
    vi.mocked(findForeignRateDates).mockResolvedValue(new Map());
    expect(await syncPtaxRates("u")).toEqual({
      synced: 0,
      skipped: 0,
      errors: [],
    });
  });

  it("requests exactly the missing dates", async () => {
    trades("2025-03-03", THURSDAY, HOLIDAY);
    vi.mocked(loadPtaxRates).mockResolvedValue(table("2025-03-03"));
    expect(await syncPtaxRates("u")).toEqual({
      synced: 2,
      skipped: 1,
      errors: [],
    });
    expect(fetchPtaxRates).toHaveBeenCalledExactlyOnceWith("USD", [
      day(THURSDAY),
      day(HOLIDAY),
    ]);
    // The holiday takes the previous trading day's rate under its own date
    expect(savePtaxRates).toHaveBeenCalledWith([
      { date: day(THURSDAY), currency: "USD", ...storedRate },
      { date: day(HOLIDAY), currency: "USD", ...storedRate },
    ]);
  });

  it("reports nothing when only today and future dates are missing", async () => {
    trades(TODAY, "2025-04-23");
    vi.mocked(fetchPtaxRates).mockResolvedValue(new Map());
    expect(await syncPtaxRates("u")).toEqual({
      synced: 0,
      skipped: 2,
      errors: [],
    });
  });

  it("stores partial rates, then reports, without lending them to unanswered dates", async () => {
    trades(THURSDAY, HOLIDAY);
    vi.mocked(fetchPtaxRates).mockRejectedValue(
      new PtaxFetchError(
        "PTAX request for USD: 2025-04-21 failed: 429",
        new Map([[THURSDAY, rate]]),
        new Set([HOLIDAY]),
      ),
    );
    expect(await syncPtaxRates("u")).toEqual({
      synced: 1,
      skipped: 1,
      errors: ["USD: PTAX request for USD: 2025-04-21 failed: 429"],
    });
    expect(savePtaxRates).toHaveBeenCalledExactlyOnceWith([
      { date: day(THURSDAY), currency: "USD", ...storedRate },
    ]);
  });

  it("makes no request when every date is stored", async () => {
    trades(THURSDAY);
    vi.mocked(loadPtaxRates).mockResolvedValue(table(THURSDAY));
    expect(await syncPtaxRates("u")).toMatchObject({ synced: 0, skipped: 1 });
    expect(fetchPtaxRates).not.toHaveBeenCalled();
  });

  it("skips today, future dates and dates without a rate within 7 days", async () => {
    trades("2025-04-08", TODAY, "2025-04-23");
    expect(await syncPtaxRates("u")).toEqual({
      synced: 0,
      skipped: 3,
      errors: [],
    });
  });

  it("reports a failing currency and continues", async () => {
    vi.mocked(findForeignRateDates).mockResolvedValue(
      new Map([
        ["EUR", [day(HOLIDAY)]],
        ["USD", [day(HOLIDAY)]],
      ]),
    );
    vi.mocked(fetchPtaxRates).mockRejectedValueOnce(new Error("network error"));
    expect(await syncPtaxRates("u")).toEqual({
      synced: 1,
      skipped: 0,
      errors: ["EUR: network error"],
    });
  });
});

describe("backfillFxSnapshots", () => {
  const pending = (...dates: string[]) =>
    vi.mocked(findTransactionsWithoutSnapshot).mockResolvedValue(
      dates.map((date, index) => ({
        id: `t${index}`,
        date: day(date),
        account: { currency: "USD" },
      })),
    );

  it("groups equal rates and skips dates that have none", async () => {
    pending(THURSDAY, THURSDAY, HOLIDAY);
    vi.mocked(loadPtaxRates).mockResolvedValue(table(THURSDAY));
    expect(await backfillFxSnapshots("u")).toEqual({ updated: 2, skipped: 1 });
    expect(setFxSnapshot).toHaveBeenCalledExactlyOnceWith(
      ["t0", "t1"],
      snapshot,
    );
  });

  it("leaves today empty until its own rate is stored", async () => {
    pending(TODAY);
    vi.mocked(loadPtaxRates).mockResolvedValue(table(THURSDAY));
    expect(await backfillFxSnapshots("u")).toEqual({ updated: 0, skipped: 1 });

    vi.mocked(loadPtaxRates).mockResolvedValue(table(TODAY));
    expect(await backfillFxSnapshots("u")).toEqual({ updated: 1, skipped: 0 });
  });
});

describe("getPtaxSnapshot", () => {
  it("needs no rate for BRL", async () => {
    expect(await getPtaxSnapshot("BRL", day(HOLIDAY))).toBeNull();
    expect(findPtaxRate).not.toHaveBeenCalled();
  });

  it("uses the stored rate before calling the API", async () => {
    vi.mocked(findPtaxRate).mockResolvedValue(storedRate);
    expect(await getPtaxSnapshot("USD", day(THURSDAY))).toEqual(snapshot);
    expect(fetchPtaxRates).not.toHaveBeenCalled();
  });

  it("fetches and stores a missing rate", async () => {
    expect(await getPtaxSnapshot("USD", day(HOLIDAY))).toEqual(snapshot);
    expect(savePtaxRates).toHaveBeenCalledWith([
      { date: day(HOLIDAY), currency: "USD", ...storedRate },
    ]);
  });

  it("accepts only an exact rate for today", async () => {
    expect(await getPtaxSnapshot("USD", day(TODAY))).toBeNull();
    expect(savePtaxRates).not.toHaveBeenCalled();
    vi.mocked(fetchPtaxRates).mockResolvedValue(new Map([[TODAY, rate]]));
    expect(await getPtaxSnapshot("USD", day(TODAY))).toEqual(snapshot);
  });

  it("returns null instead of throwing", async () => {
    vi.mocked(fetchPtaxRates).mockRejectedValue(new Error("down"));
    expect(await getPtaxSnapshot("USD", day(HOLIDAY))).toBeNull();
    vi.mocked(findPtaxRate).mockRejectedValue(new Error("db"));
    expect(await getPtaxSnapshot("USD", day(HOLIDAY))).toBeNull();
  });

  it("logs only safe allowlisted diagnostics without leaking raw Drizzle errors or params", async () => {
    const drizzleErr = Object.assign(
      new Error("Failed query: SELECT * FROM fx_rate_history params: secret-val-999"),
      { code: "D1_ERROR", params: ["secret-val-999"] },
    );
    vi.mocked(findPtaxRate).mockRejectedValueOnce(drizzleErr);

    expect(await getPtaxSnapshot("USD", day(HOLIDAY))).toBeNull();
    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.length).toBe(1);
    for (const arg of calls[0] ?? []) {
      expect(arg).not.toBeInstanceOf(Error);
    }
    const logged = (calls[0] ?? []).map(String).join(" ");
    expect(logged).not.toContain("secret-val-999");
    expect(logged).not.toContain("SELECT * FROM");
    expect(logged).toContain("D1_ERROR");
  });
});
