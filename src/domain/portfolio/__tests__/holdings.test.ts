import { describe, expect, it } from "vitest";
import { buildHoldings, splitByPosition } from "../holdings";
import { buildPositions } from "../position";
import type { LedgerEntry } from "../types";

const trade = (
  type: LedgerEntry["type"],
  date: string,
  quantity: number,
  unitPrice: number,
  currency = "USD",
): LedgerEntry => ({
  symbol: "VT",
  type,
  date: new Date(date),
  quantity,
  unitPrice,
  fee: 0,
  account: { currency },
});

describe("buildPositions", () => {
  it("keeps the average cost of remaining shares after a sale", () => {
    const { shares, cost } = buildPositions(
      [
        trade("SELL", "2024-03-01", 5, 200),
        trade("BUY", "2024-01-01", 10, 100),
        trade("DIVIDEND", "2024-02-01", 10, 1),
      ],
      () => 1,
    ).get("VT")!;
    expect(shares).toBe(5);
    expect(cost).toBe(500);
  });

  it("clears floating-point residue when a position is closed", () => {
    const positions = buildPositions(
      [trade("BUY", "2024-01-01", 1.2, 10), trade("SELL", "2024-01-02", 1.2000000001, 10)],
      () => 1,
    );
    expect(positions.get("VT")).toEqual({ shares: 0, cost: 0 });
  });

  it("converts each trade from its account currency", () => {
    const positions = buildPositions(
      [trade("BUY", "2024-01-01", 1, 100), trade("BUY", "2024-01-02", 1, 100, "BRL")],
      (currency) => (currency === "BRL" ? 0.2 : 1),
    );
    expect(positions.get("VT")!.cost).toBe(120);
  });
});

describe("buildHoldings", () => {
  const instruments = [
    { symbol: "VT", name: "World", instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
    { symbol: "SOLD", name: null, instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
    { symbol: "NEW", name: null, instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
  ] as const;
  const positions = new Map([
    ["VT", { shares: 2, cost: 100 }],
    ["SOLD", { shares: 0, cost: 0 }],
    ["NEW", { shares: 1, cost: 10 }],
  ]);

  it("values open positions and leaves unpriced ones without a value", () => {
    const holdings = buildHoldings(
      instruments,
      positions,
      new Map([["VT", [{ date: new Date("2024-01-01"), close: 30, currency: "EUR" }]]]),
      () => 2,
    );
    expect(holdings.map((h) => h.symbol)).toEqual(["VT", "NEW"]);
    expect(holdings[0]).toMatchObject({ price: 60, value: 120, pnl: 20, pnlPct: 20, averageCost: 50 });
    expect(holdings[1]).toMatchObject({ price: null, value: null, pnl: null, pnlPct: null });
  });
});

describe("splitByPosition", () => {
  it("treats floating-point residue as zero", () => {
    const { active, zeroed } = splitByPosition([
      { symbol: "A", quantity: 3 },
      { symbol: "B", quantity: -0.0000000001 },
    ]);
    expect(active.map((s) => s.symbol)).toEqual(["A"]);
    expect(zeroed.map((s) => s.symbol)).toEqual(["B"]);
  });
});
