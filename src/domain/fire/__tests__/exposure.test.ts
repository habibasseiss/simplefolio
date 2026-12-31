import { describe, expect, it } from "vitest"
import { classifyExposure, isExposure, summarizeExposure, type FireHolding } from "../exposure"
import { annualHistory } from "../history"

function holding(symbol: string, value = 100, name: string | null = null): FireHolding {
  return { symbol, instrumentType: "EQUITY", value, name }
}

describe("exposure estimates", () => {
  it("uses instrument metadata, fund names and tickers to recognize underlying assets", () => {
    expect(classifyExposure({ ...holding("TESOURO"), instrumentType: "BOND" })).toBe("bonds")
    expect(classifyExposure(holding("BND"))).toBe("bonds")
    expect(classifyExposure(holding("SGOV"))).toBe("cash")
    expect(classifyExposure(holding("XYZ", 100, "Global Real Estate ETF"))).toBe("property")
    expect(classifyExposure(holding("GLD"))).toBe("commodities")
    expect(classifyExposure(holding("BTC-USD"))).toBe("crypto")
    expect(classifyExposure(holding("AAPL"))).toBe("stocks")
    expect(isExposure("toString")).toBe(false)
  })

  it("weights by value and requires a classification for mixed funds", () => {
    const holdings = [holding("VT", 300), holding("XYZ", 100, "Balanced Fund")]
    expect(summarizeExposure(holdings, {}).volatilityPct).toBeNull()
    const summary = summarizeExposure(holdings, { XYZ: "bonds" })
    expect(summary.buckets.map((bucket) => bucket.pct)).toEqual([75, 25])
    expect(summary.volatilityPct).toBe(15.25)
    expect(summarizeExposure([], {}).volatilityPct).toBeNull()
  })
})

describe("annual return history", () => {
  const point = (date: string, twr: number) => ({ date, twr, value: 100, cost: 100 })
  it("chains December balances and omits partial years", () => {
    const history = annualHistory(
      [
        point("2022-12-28", 0.2),
        point("2022-12-30", 0.25),
        point("2023-12-29", 0.5),
        point("2024-12-31", 0.125),
        point("2025-12-01", 0),
      ],
      2025,
    )
    expect(history.map((row) => row.year)).toEqual([2023, 2024])
    expect(history[0]?.returnPct).toBeCloseTo(20)
    expect(history[1]?.returnPct).toBeCloseTo(-25)
  })
  it("does not join returns across gaps in price history", () => {
    const history = annualHistory(
      [
        point("2020-12-31", 0),
        point("2021-12-31", 0.25),
        point("2023-12-29", 0.5),
        point("2024-12-31", 0.125),
      ],
      2025,
    )
    expect(history.map((row) => row.year)).toEqual([2024])
  })
})
