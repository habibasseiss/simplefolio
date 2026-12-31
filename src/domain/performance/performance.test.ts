import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "@/domain/portfolio/types";
import { computePerformance } from "./index";
import { monthsAgo, trailingIncome } from "./income";
import { riskMetrics } from "./risk";
import { defined } from "@/domain/required";

function trade(date: string, unitPrice: number, type: LedgerEntry["type"] = "BUY") {
  return {
    symbol: "ABC", type, date: new Date(date), unitPrice, quantity: 1,
    account: { currency: "USD" }, fee: 0, isDrip: false,
  };
}

function portfolio(prices: [string, number][]) {
  const value = defined(prices.at(-1))[1];
  return {
    holdings: [{
      symbol: "ABC", name: null, instrumentType: "EQUITY" as const,
      instrumentProvider: "YAHOO" as const, shares: 1, cost: 100, averageCost: 100,
      price: value, value, pnl: value - 100, pnlPct: value - 100,
    }],
    transactions: [trade(defined(prices[0]?.[0]), 100)],
    prices: new Map([["ABC", prices.map(([date, close]) => ({
      date: new Date(date), close, currency: "USD",
    }))]]),
    rateOf: (currency: string) => currency === "BRL" ? 0.2 : 1,
  };
}

describe("performance", () => {
  it("rebases returns to the final pre-period observation and compounds calendar returns", () => {
    const p = portfolio([
      ["2024-01-01", 100], ["2025-12-31", 200],
      ["2026-01-05", 220], ["2026-02-02", 198], ["2026-12-31", 240],
    ]);
    const result = computePerformance(p, "YTD", new Date("2026-12-31"));
    expect(result.openingDate).toBe("2025-12-31");
    expect(result.chart[0]?.twr).toBeCloseTo(0.1);
    expect(result.twr).toBeCloseTo(0.2);
    expect(result.annualizedReturn).toBeCloseTo(0.2, 3);
    expect(result.monthly[1]?.twr).toBeCloseTo(-0.1);
    expect(result.monthly[2]?.twr).toBeNull();
    expect(result.yearly).toHaveLength(1);
    expect(result.yearly[0]?.twr).toBeCloseTo(0.2);
    expect(result.netContributions).toBe(0);
  });

  it("distinguishes selected income, TTM yields and previous TTM growth with tax and FX", () => {
    const p = portfolio([["2024-01-01", 100], ["2025-12-31", 100], ["2026-12-31", 200]]);
    const dividend = (date: string, amount: number) => ({
      ...trade(date, amount, "DIVIDEND"), nraTax: 0.25, account: { currency: "BRL" },
    });
    p.transactions.push(dividend("2025-12-31", 20), dividend("2026-01-01", 20),
      dividend("2026-12-20", 40), dividend("2027-01-01", 60));
    const { income } = computePerformance(p, "1M", new Date("2026-12-31"));
    expect(income).toMatchObject({
      net: 6, withheld: 2, averageMonthly: 6, ttm: 9, growth: 2,
      bySymbol: [{ symbol: "ABC", currency: "BRL", amount: 6 }],
    });
    expect(income.ttmYield).toBeCloseTo(0.045);
    expect(income.ttmYieldOnAverageValue).toBeCloseTo(9 / ((364 * 100 + 200) / 365), 8);
    expect(income.yieldOnCost).toBeCloseTo(0.09);
  });

  it("uses net purchases minus proceeds and excludes DRIP", () => {
    const p = portfolio([["2025-01-01", 100], ["2026-01-31", 100]]);
    p.transactions.push(
      { ...trade("2026-01-02", 10), fee: 1 },
      { ...trade("2026-01-05", 4), isDrip: true },
      { ...trade("2026-01-12", 20, "SELL"), fee: 2 },
    );
    const result = computePerformance(p, "YTD", new Date("2026-01-31"));
    expect(result.monthly[0]?.contributions).toBe(-7);
    expect(result.netContributions).toBe(-7);
  });

  it("clamps month boundaries, excludes the opening day and includes leap day", () => {
    const end = new Date("2024-02-29");
    expect(monthsAgo(end, 12)).toEqual(new Date("2023-02-28"));
    expect(monthsAgo(new Date("2024-03-31"), 1)).toEqual(end);
    expect(trailingIncome([
      trade("2023-02-28", 3, "DIVIDEND"), trade("2023-03-01", 4, "DIVIDEND"),
      trade("2024-02-29", 5, "DIVIDEND"),
    ], () => 1, end)).toBe(9);
  });

  it("does not attribute pre-period gains to a window missing its opening price", () => {
    const p = portfolio([["2026-01-05", 120], ["2026-01-12", 130]]);
    defined(p.transactions[0]).date = new Date("2025-07-01");
    const result = computePerformance(p, "YTD", new Date("2026-01-12"));
    expect(result.twr).toBeNull();
    expect(result.annualizedReturn).toBeNull();
    expect(result.maxDrawdown).toBeNull();
  });

  it("does not report a flat return when there are no observations in the period", () => {
    const p = portfolio([["2025-01-01", 100], ["2025-05-01", 120]]);
    const result = computePerformance(p, "1M", new Date("2026-01-31"));
    expect(result.twr).toBeNull();
    expect(result.annualizedReturn).toBeNull();
  });

  it("does not divide all dividends by a partially priced portfolio", () => {
    const p = portfolio([["2025-01-01", 100], ["2026-01-01", 120]]);
    p.transactions.push(trade("2025-12-01", 5, "DIVIDEND"));
    const missing = { ...defined(p.holdings[0]), symbol: "XYZ", price: null, value: null, pnl: null, pnlPct: null };
    const { income } = computePerformance(
      { ...p, holdings: [...p.holdings, missing] }, "ALL", new Date("2026-01-01"),
    );
    expect(income).toMatchObject({
      ttm: 5, ttmYield: null, ttmYieldOnAverageValue: null, yieldOnCost: null,
    });
  });

  it("returns unavailable metrics for an empty portfolio", () => {
    const result = computePerformance({
      holdings: [], transactions: [], prices: new Map(), rateOf: () => 1,
    }, "ALL", new Date("2026-12-29"));
    expect(result).toMatchObject({
      annualizedReturn: null, twr: null, chart: [], monthly: [], yearly: [],
      maxDrawdown: null, currentDrawdown: null, recoveryDays: null, volatility: null,
      income: { net: 0, growth: null, ttmYield: null, ttmYieldOnAverageValue: null, yieldOnCost: null },
    });
  });
});

describe("risk", () => {
  function point(date: string, twr: number) {
    return { date, twr, value: 100, cost: 100 };
  }

  it("measures recovery from the peak and ignores deposits", () => {
    const report = riskMetrics([
      point("2026-01-05", 0.25), { ...point("2026-01-12", 0), value: 300 },
      point("2026-01-19", 0.25), point("2026-01-26", 0.125),
    ]);
    expect(report.currentDrawdown).toBeCloseTo(-0.1);
    expect(report.maxDrawdown).toBeCloseTo(-0.2);
    expect(report.recoveryDays).toBe(14);
  });

  it("uses weekly closes and skips gaps when annualizing sample volatility", () => {
    const report = riskMetrics([
      point("2026-01-05", 0.2), point("2026-01-06", 0),
      point("2026-01-12", 0.1), point("2026-01-19", -0.01),
      point("2026-02-02", -0.4),
    ]);
    expect(report.weeklyMean).toBeCloseTo(0);
    expect(report.volatility).toBeCloseTo(Math.sqrt(52 * 0.02));
    expect(report.recoveryDays).toBeNull();
  });
});
