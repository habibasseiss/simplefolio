import { describe, expect, it } from "vitest"
import { compareReturns, sharpeRatio } from "./comparisons"

describe("performance comparisons", () => {
  it("deflates total return and measures the benchmark gap in points", () => {
    const result = compareReturns(0.1, 0.08, 0.05)
    expect(result.real).toBeCloseTo(0.047619)
    expect(result.difference).toBeCloseTo(0.02)
  })

  it("distinguishes missing inputs from zero and rejects impossible inflation", () => {
    expect(compareReturns(0.1, null, -1)).toEqual({ real: null, difference: null })
    expect(compareReturns(0.1, 0, 0).difference).toBe(0.1)
    expect(sharpeRatio(0.01, 0.2, null)).toBeNull()
    expect(sharpeRatio(0.01, 0, 0.1)).toBeNull()
  })

  it("converts an annual risk-free rate to weekly before annualizing the spread", () => {
    expect(sharpeRatio(0.005, 0.2, 1.001 ** 52 - 1)).toBeCloseTo(1.04)
  })
})
