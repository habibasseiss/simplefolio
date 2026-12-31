import { afterEach, describe, expect, it, vi } from "vitest";
import { toWeeklyPrices } from "../tesouro/provider";
import { fetchDividends, fetchUsdRate, yahooPrices } from "../yahoo";

const yahoo = vi.hoisted(() => ({ chart: vi.fn(), quote: vi.fn() }));
vi.mock("yahoo-finance2", () => ({
  default: class {
    chart = yahoo.chart;
    quote = yahoo.quote;
  },
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("yahoo", () => {
  it("uses the close without dividend adjustment and converts pence", async () => {
    yahoo.chart.mockResolvedValue({
      meta: { currency: "GBp" },
      quotes: [
        { date: new Date("2024-01-01T08:00:00Z"), close: 1000, adjclose: 900 },
        { date: new Date("2024-01-08T08:00:00Z"), close: null, adjclose: null },
      ],
    });
    expect(await yahooPrices.fetchPrices("X.L", new Date())).toEqual([
      { date: new Date("2024-01-01"), close: 10, currency: "GBP" },
    ]);
  });

  it("propagates failures so they are not mistaken for empty results", async () => {
    yahoo.chart.mockRejectedValue(new Error("down"));
    await expect(yahooPrices.fetchPrices("X", new Date())).rejects.toThrow("down");
    await expect(fetchDividends("X")).rejects.toThrow("down");
  });

  it("throws when an exchange rate has no price", async () => {
    yahoo.quote.mockResolvedValue({});
    await expect(fetchUsdRate("BRL")).rejects.toThrow("USD/BRL");
  });
});

describe("toWeeklyPrices", () => {
  it("keeps the earliest quote of each week in any input order", () => {
    expect(
      toWeeklyPrices([
        { baseDate: "2024-01-10", puCompra: 3 },
        { baseDate: "2024-01-07", puCompra: 2 }, // Sunday
        { baseDate: "2024-01-02", puCompra: 1 },
        { baseDate: "2024-01-01", puCompra: 0 },
      ]).map(({ date, close }) => [date.toISOString().slice(0, 10), close]),
    ).toEqual([["2024-01-01", 1], ["2024-01-08", 3]]);
  });
});
