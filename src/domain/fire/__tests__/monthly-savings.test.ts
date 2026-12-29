import { describe, expect, it } from "vitest"
import { calculateAverageMonthlySavings } from "../monthly-savings"

const now = new Date("2026-12-25T00:00:00Z")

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
  }
}

describe("calculateAverageMonthlySavings", () => {
  it("uses complete UTC months, excluding reinvestment, income, and future trades", () => {
    const entries = [
      buy("2025-12-01"),
      buy("2026-11-30"),
      buy("2026-12-01"),
      buy("2026-12-31"),
      buy("2025-11-30"),
      buy("2026-06-01", true),
      { ...buy("2026-06-01"), type: "DIVIDEND" as const },
    ]
    expect(calculateAverageMonthlySavings(entries, () => 0.5, now)).toBe(100)
  })

  it("subtracts net sale proceeds, preserving negative net contributions", () => {
    const entries = [
      buy("2026-09-01"),
      { ...buy("2026-10-01"), type: "SELL" as const, quantity: 15, fee: 6 },
    ]
    expect(calculateAverageMonthlySavings(entries, () => 1, now, 3)).toBe(-98)
    expect(calculateAverageMonthlySavings(entries, () => 1, now, 6)).toBe(-49)
  })

  it("distinguishes missing history from a period with no contributions", () => {
    expect(calculateAverageMonthlySavings([], () => 1, now)).toBeNull()
    expect(calculateAverageMonthlySavings([buy("2026-12-02")], () => 1, now)).toBeNull()
    expect(calculateAverageMonthlySavings([buy("2024-12-02")], () => 1, now)).toBe(0)
  })
})
