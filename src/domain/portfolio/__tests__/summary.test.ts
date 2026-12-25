import { describe, expect, it } from "vitest";
import { buildHoldings } from "../holdings";
import { buildPositions } from "../position";
import { summarizePortfolio } from "../summary";
import type { LedgerEntry, PricePoint } from "../types";

type Entry = LedgerEntry & { isDrip: boolean };

const rateOf = () => 1;
const asOf = new Date("2025-01-01");
const prices = new Map<string, PricePoint[]>([
  ["VT", [{ date: new Date("2024-01-08"), close: 110, currency: "USD" }]],
]);

const entry = (overrides: Partial<Entry>): Entry => ({
  symbol: "VT",
  type: "BUY",
  date: new Date("2024-01-01"),
  quantity: 1,
  unitPrice: 100,
  fee: 0,
  isDrip: false,
  account: { currency: "USD" },
  ...overrides,
});

function summarize(...transactions: Entry[]) {
  const instruments = [...new Set(transactions.map((tx) => tx.symbol))].map(
    (symbol) => ({
      symbol,
      name: null,
      instrumentType: "EQUITY" as const,
      instrumentProvider: "YAHOO" as const,
    }),
  );
  const positions = buildPositions(transactions, rateOf);
  const holdings = buildHoldings(instruments, positions, prices, rateOf);
  return summarizePortfolio({ transactions, holdings, prices, rateOf }, asOf);
}

describe("summarizePortfolio", () => {
  it("leaves an unpriced holding out of totals and returns", () => {
    const summary = summarize(
      entry({}),
      entry({ symbol: "NEW", unitPrice: 50 }),
    );

    expect(summary).toMatchObject({ value: 110, cost: 100 });
    expect(summary.annualizedReturn).toBeCloseTo(0.1, 2);
    expect(summary.twr).toBeCloseTo(0.1);
  });

  it("reports dividends net of tax, apart from value and cost", () => {
    const summary = summarize(
      entry({}),
      entry({
        type: "DIVIDEND",
        date: new Date("2024-02-01"),
        unitPrice: 2,
        nraTax: 0.3,
      }),
    );

    expect(summary).toMatchObject({ value: 110, cost: 100 });
    expect(summary.dividends.net).toBeCloseTo(1.4);
  });

  it("has no returns for an empty portfolio", () => {
    expect(summarize()).toEqual({
      value: 0,
      cost: 0,
      dividends: { count: 0, gross: 0, tax: 0, net: 0 },
      annualizedReturn: null,
      chart: [],
      twr: null,
    });
  });
});
