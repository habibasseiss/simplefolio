import { describe, expect, it } from "vitest"
import { parseSavedAssumptions } from "../saved-assumptions"

describe("parseSavedAssumptions", () => {
  it("keeps finite numbers only", () => {
    expect(
      parseSavedAssumptions('{"currentAge":40,"inflationPct":"3","x":1}'),
    ).toEqual({ currentAge: 40 })
  })

  it("ignores a corrupt value", () => {
    expect(parseSavedAssumptions("{oops")).toEqual({})
    expect(parseSavedAssumptions("null")).toEqual({})
    expect(parseSavedAssumptions(null)).toEqual({})
  })
})
