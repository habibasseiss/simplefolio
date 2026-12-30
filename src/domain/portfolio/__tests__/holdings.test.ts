import { describe, expect, it } from "vitest";
import { buildHoldings, sumHoldings, splitByPosition } from "../holdings";
import { buildPositions, sortLedger } from "../position";
import {
  LEDGER_SEQUENCE,
  withLedgerSequence,
  type LedgerEntry,
} from "../types";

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

describe("same-day trades", () => {
  const recorded = (entry: LedgerEntry, minute: number): LedgerEntry => ({
    ...entry,
    createdAt: new Date(Date.UTC(2025, 0, 1, 0, minute)),
  });
  const opening = trade("BUY", "2024-01-01", 10, 100);
  const sell = trade("SELL", "2024-06-01", 10, 150);
  const buy = trade("BUY", "2024-06-01", 10, 150);
  const costOf = (entries: LedgerEntry[]) =>
    buildPositions(entries, () => 1).get("VT");

  it("keep the order in which they were recorded", () => {
    expect(
      costOf([recorded(buy, 2), recorded(sell, 1), recorded(opening, 0)]),
    ).toEqual({ shares: 10, cost: 1500 });
    expect(
      costOf([recorded(sell, 2), recorded(buy, 1), recorded(opening, 0)]),
    ).toEqual({ shares: 10, cost: 1250 });
  });

  it("put purchases first when the sale needs them", () => {
    expect(costOf([recorded(sell, 1), recorded(buy, 2)])).toEqual({
      shares: 0,
      cost: 0,
    });
  });

  it("uses ascending ledger sequence on timestamp ties even when input arrives newest first", () => {
    // Exact repro: Sell 5 followed by two Buy 10 rows sharing the same createdAt
    // (10 @ 100 recorded first, 10 @ 200 recorded second), arriving newest-first.
    const sell5 = withLedgerSequence(
      recorded(trade("SELL", "2025-08-01", 5, 150), 1),
      1,
    );
    const buy100 = withLedgerSequence(
      recorded(trade("BUY", "2025-08-01", 10, 100), 2),
      2,
    );
    const buy200 = withLedgerSequence(
      recorded(trade("BUY", "2025-08-01", 10, 200), 2),
      3,
    );

    const newestFirst = [buy200, buy100, sell5];
    expect(costOf(newestFirst)).toEqual({ shares: 15, cost: 2500 });

    // Shallow spreads must preserve the symbol-keyed rank while JSON and Object.keys omit it.
    const spread = newestFirst.map((entry) => ({ ...entry }));
    expect(spread[0][LEDGER_SEQUENCE]).toBe(3);
    expect(Object.keys(spread[0])).not.toContain("sequence");
    expect(JSON.stringify(spread[0])).not.toContain("sequence");
    expect(costOf(spread)).toEqual({ shares: 15, cost: 2500 });
  });

  it("orders ranked timestamp ties before type fallback, including mixed types and rank 0", () => {
    // All three share identical createdAt: Sell 5 (rank 0), Buy 10@100 (rank 1), Buy 10@200 (rank 2).
    const allTiedNewestFirst = [
      withLedgerSequence(recorded(trade("BUY", "2025-08-01", 10, 200), 5), 2),
      withLedgerSequence(recorded(trade("BUY", "2025-08-01", 10, 100), 5), 1),
      withLedgerSequence(recorded(trade("SELL", "2025-08-01", 5, 150), 5), 0),
    ];
    expect(costOf(allTiedNewestFirst)).toEqual({ shares: 15, cost: 2500 });

    // Mixed-type timestamp tie when shares are already held:
    // SELL recorded before BUY at identical createdAt closes the earlier lot first.
    const sellThenBuy = [
      withLedgerSequence(recorded(buy, 1), 2),
      withLedgerSequence(recorded(sell, 1), 1),
      withLedgerSequence(recorded(opening, 0), 0),
    ];
    expect(costOf(sellThenBuy)).toEqual({ shares: 10, cost: 1500 });

    // Reverse recorded sequence (BUY before SELL at identical createdAt) blends average cost first.
    const buyThenSell = [
      withLedgerSequence(recorded(sell, 1), 2),
      withLedgerSequence(recorded(buy, 1), 1),
      withLedgerSequence(recorded(opening, 0), 0),
    ];
    expect(costOf(buyThenSell)).toEqual({ shares: 10, cost: 1250 });
  });

  it("preserves legacy type fallback and stable order for unranked rows", () => {
    const unrankedSell = recorded(sell, 1);
    const unrankedDividend = recorded(trade("DIVIDEND", "2024-06-01", 10, 1), 1);
    const unrankedBuy = recorded(buy, 1);
    const sorted = sortLedger([unrankedSell, unrankedDividend, unrankedBuy]);
    expect(sorted.map((entry) => entry.type)).toEqual([
      "BUY",
      "DIVIDEND",
      "SELL",
    ]);

    // Unranked rows with identical date/createdAt/type preserve input order (no Prisma reversal).
    const first = { ...recorded(trade("BUY", "2025-08-01", 1, 100), 1), fee: 1 };
    const second = { ...recorded(trade("BUY", "2025-08-01", 1, 200), 1), fee: 2 };
    expect(sortLedger([first, second]).map((entry) => entry.fee)).toEqual([1, 2]);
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
    expect(sumHoldings(holdings)).toEqual({ value: 120, cost: 100 });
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
