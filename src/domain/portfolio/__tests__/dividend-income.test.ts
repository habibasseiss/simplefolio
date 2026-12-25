import { describe, expect, it } from "vitest";
import { dividendsByYear, summarizeDividends } from "../dividend-income";
import type { LedgerEntry } from "../types";

function entry(overrides: Partial<LedgerEntry>): LedgerEntry {
  return {
    symbol: "VTI",
    type: "DIVIDEND",
    date: new Date("2025-03-01T00:00:00Z"),
    quantity: 10,
    unitPrice: 2,
    fee: 0,
    account: { currency: "USD" },
    ...overrides,
  };
}

const rateOf = (currency: string) => (currency === "BRL" ? 0.2 : 1);

describe("dividend income", () => {
  const entries = [
    entry({ date: new Date("2026-01-01T00:00:00Z"), nraTax: 0.3 }),
    entry({ account: { currency: "BRL" } }),
    entry({ type: "BUY" }),
  ];

  it("totals converted dividends and withheld tax", () => {
    expect(summarizeDividends(entries, rateOf)).toEqual({
      count: 2,
      gross: 24,
      tax: 6,
      net: 18,
    });
  });

  it("groups net income by year, oldest first", () => {
    expect(dividendsByYear(entries, rateOf)).toEqual([
      { year: "2025", amount: 4 },
      { year: "2026", amount: 14 },
    ]);
  });
});
