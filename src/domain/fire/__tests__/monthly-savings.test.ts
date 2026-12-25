import { describe, expect, it } from "vitest";
import { calculateAverageMonthlySavings } from "../monthly-savings";

const now = new Date("2026-12-25T00:00:00Z");

function buy(date: string, isDrip = false) {
  return {
    symbol: "VTI",
    type: "BUY" as const,
    date: new Date(date),
    quantity: 12,
    unitPrice: 100,
    fee: 0,
    isDrip,
    account: { currency: "BRL" },
  };
}

describe("calculateAverageMonthlySavings", () => {
  it("averages external buys of the last 12 months", () => {
    const entries = [
      buy("2026-01-01"),
      buy("2026-12-01"),
      buy("2025-12-31"),
      buy("2026-06-01", true),
    ];
    expect(calculateAverageMonthlySavings(entries, () => 0.5, now)).toBe(100);
  });

  it("falls back to the default without recent buys", () => {
    expect(calculateAverageMonthlySavings([], () => 1, now)).toBe(3800);
  });
});
