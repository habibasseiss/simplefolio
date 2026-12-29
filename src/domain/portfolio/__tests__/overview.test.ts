import { describe, expect, it } from "vitest";
import { computeContributionChart } from "../chart";
import { currencyAllocation } from "../currency-allocation";
import type { LedgerEntry } from "../types";

function entry(day: number, data: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    date: new Date(Date.UTC(2026, 0, day)),
    symbol: "VT",
    account: { currency: "USD" },
    type: "BUY",
    quantity: 2,
    unitPrice: 100,
    fee: 0,
    ...data,
  };
}

function rateOf(currency: string) {
  return currency === "BRL" ? 0.2 : 1;
}

describe("overview", () => {
  it("allocates the same symbol across currencies and skips unpriced holdings", () => {
    const entries = [
      entry(1),
      entry(2, { account: { currency: "BRL" }, quantity: 4 }),
      entry(3, { type: "SELL", quantity: 1 }),
      entry(4, { symbol: "Other" }),
    ];
    expect(currencyAllocation(entries, [
      { symbol: "VT", price: 110 },
      { symbol: "Other", price: null },
    ], rateOf)).toEqual([
      { currency: "BRL", value: 440 },
      { currency: "USD", value: 110 },
    ]);
  });

  it("counts purchases less sales including fees, excluding dividends and DRIP", () => {
    const entries = [
      entry(1, { fee: 3 }),
      entry(2, { type: "DIVIDEND", unitPrice: 10, nraTax: 0.3 }),
      entry(3, { type: "SELL", quantity: 1, unitPrice: 240, fee: 1 }),
      entry(4, { symbol: "Unpriced" }),
    ].map(tx => ({ ...tx, isDrip: false }));
    entries.push({ ...entry(4, { quantity: 1, unitPrice: 14 }), isDrip: true });
    const prices = [1, 2, 4].map((day) => ({
      date: new Date(Date.UTC(2026, 0, day)), close: 500, currency: "BRL",
    }));
    expect(computeContributionChart(entries, new Map([["VT", prices]]), rateOf)).toEqual([
      { date: "2026-01-01", value: 200, contributions: 203 },
      { date: "2026-01-02", value: 200, contributions: 203 },
      { date: "2026-01-04", value: 200, contributions: -36 },
    ]);
  });
});
