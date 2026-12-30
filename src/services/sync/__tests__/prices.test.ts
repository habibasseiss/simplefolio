import { beforeEach, describe, expect, it, vi } from "vitest";
import { findStoredPriceStates, savePrices } from "@/data/prices";
import { findTradedInstruments } from "@/data/transactions";
import type { ProviderId } from "@/domain/instrument";
import { PRICE_PROVIDERS } from "@/integrations/price-providers";
import { syncPrices } from "../prices";

vi.mock("@/data/prices");
vi.mock("@/data/transactions");
vi.mock("@/integrations/price-providers", () => ({
  PRICE_PROVIDERS: {
    YAHOO: { fetchPrices: vi.fn() },
    TESOURO: { fetchPrices: vi.fn() },
  },
}));

const firstTradeDate = new Date("2024-01-10");
const earliestDate = new Date("2020-01-01");
const latestDate = new Date("2024-06-10");
const point = { date: latestDate, close: 10, currency: "USD" };
const yahooFetch = vi.mocked(PRICE_PROVIDERS.YAHOO.fetchPrices);
const tesouroFetch = vi.mocked(PRICE_PROVIDERS.TESOURO.fetchPrices);

const traded = (symbol: string, instrumentProvider: ProviderId = "YAHOO") => ({
  symbol,
  instrumentType: "EQUITY" as const,
  instrumentProvider,
  quantity: 1,
  firstTradeDate,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(findStoredPriceStates).mockResolvedValue(new Map());
  vi.mocked(savePrices).mockImplementation(async (_s, _p, points) => points.length);
  yahooFetch.mockResolvedValue([point]);
  tesouroFetch.mockResolvedValue([point, point]);
});

describe("syncPrices", () => {
  it("loads the full history through each instrument's own provider", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([
      traded("VT"),
      traded("BOND", "TESOURO"),
    ]);
    expect(await syncPrices("u")).toEqual({ synced: 3, errors: [] });
    expect(yahooFetch).toHaveBeenCalledWith("VT", firstTradeDate);
    expect(tesouroFetch).toHaveBeenCalledWith("BOND", firstTradeDate);
  });

  it("refetches only the last week when prices are stored", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([traded("VT")]);
    vi.mocked(findStoredPriceStates).mockResolvedValue(
      new Map([["VT", { earliestDate, latestDate, needsReload: false }]]),
    );
    await syncPrices("u", "YAHOO");
    expect(findTradedInstruments).toHaveBeenCalledWith("u", "YAHOO");
    expect(findStoredPriceStates).toHaveBeenCalledExactlyOnceWith("YAHOO");
    expect(yahooFetch).toHaveBeenCalledWith("VT", new Date("2024-06-03"));
    expect(savePrices).toHaveBeenCalledWith("VT", "YAHOO", [point], {
      replaceAll: false,
    });
  });

  it("loads older prices when a trade is backdated", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([traded("VT")]);
    vi.mocked(findStoredPriceStates).mockResolvedValue(
      new Map([
        [
          "VT",
          {
            earliestDate: new Date("2024-03-01"),
            latestDate,
            needsReload: false,
          },
        ],
      ]),
    );
    await syncPrices("u", "YAHOO");
    expect(yahooFetch).toHaveBeenCalledWith("VT", firstTradeDate);
    expect(savePrices).toHaveBeenCalledWith("VT", "YAHOO", [point], {
      replaceAll: false,
    });
  });

  it("replaces the whole history when it needs a reload", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([traded("VT")]);
    vi.mocked(findStoredPriceStates).mockResolvedValue(
      new Map([["VT", { earliestDate, latestDate, needsReload: true }]]),
    );
    await syncPrices("u", "YAHOO");
    expect(yahooFetch).toHaveBeenCalledWith("VT", firstTradeDate);
    expect(savePrices).toHaveBeenCalledWith("VT", "YAHOO", [point], {
      replaceAll: true,
    });
  });

  it("reports failing symbols and continues with the others", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([
      traded("BAD"),
      traded("VT"),
    ]);
    yahooFetch.mockRejectedValueOnce(new Error("down"));
    expect(await syncPrices("u")).toEqual({ synced: 1, errors: ["BAD"] });
    expect(console.error).toHaveBeenCalled();
  });

  it("surfaces stale provider freshness warnings without discarding synced points", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([
      traded("TESOURO_SELIC_2029", "TESOURO"),
    ]);
    PRICE_PROVIDERS.TESOURO.getFreshnessWarning = vi
      .fn()
      .mockResolvedValue(
        "Tesouro Direto data is stale (latest quote date: 2025-11-28; expected at least 2025-12-02).",
      );
    try {
      expect(await syncPrices("u", "TESOURO")).toEqual({
        synced: 2,
        errors: [],
        warnings: [
          "Tesouro Direto data is stale (latest quote date: 2025-11-28; expected at least 2025-12-02).",
        ],
      });
    } finally {
      delete PRICE_PROVIDERS.TESOURO.getFreshnessWarning;
    }
  });

  it("logs only safe allowlisted diagnostics on price sync failure without leaking raw Drizzle errors or symbols", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([traded("SECRET_SYM")]);
    const drizzleErr = Object.assign(
      new Error("Failed query: INSERT INTO price_history VALUES (?, ?)\nparams: SECRET_SYM,42.5"),
      { code: "SQLITE_BUSY", params: ["SECRET_SYM", 42.5] },
    );
    yahooFetch.mockRejectedValueOnce(drizzleErr);

    expect(await syncPrices("u")).toEqual({ synced: 0, errors: ["SECRET_SYM"] });
    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.length).toBe(1);
    for (const arg of calls[0] ?? []) {
      expect(arg).not.toBeInstanceOf(Error);
    }
    const logged = (calls[0] ?? []).map(String).join(" ");
    expect(logged).not.toContain("SECRET_SYM");
    expect(logged).not.toContain("42.5");
    expect(logged).not.toContain("INSERT INTO");
    expect(logged).toContain("SQLITE_BUSY");
  });
});
