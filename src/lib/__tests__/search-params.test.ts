import { describe, expect, it } from "vitest";
import {
  isWithinRange,
  matchesCategory,
  matchesType,
  parseCategories,
  parseDateRange,
  parseTypes,
} from "../search-params";

describe("search params", () => {
  it("parses lists, dropping unknown entries", () => {
    expect(parseTypes(undefined)).toBeNull();
    expect(parseTypes("BUY,nope,SELL")).toEqual(["BUY", "SELL"]);
    expect(parseTypes(["BUY", "SELL"])).toEqual(["BUY", "SELL"]);
    expect(parseCategories("bonds,x")).toEqual(["bonds"]);
  });

  it("matches everything for an empty selection", () => {
    expect(matchesType("SELL", [])).toBe(true);
    expect(matchesType("SELL", ["BUY"])).toBe(false);
    expect(matchesCategory("BOND", null)).toBe(true);
    expect(matchesCategory("BOND", ["stocks"])).toBe(false);
    expect(matchesCategory("EQUITY", ["stocks"])).toBe(true);
  });

  it("ignores malformed dates", () => {
    expect(parseDateRange({ from: "2026-02-30", to: "yesterday" })).toEqual({
      from: undefined,
      to: undefined,
    });
    expect(parseDateRange({ from: "2026-02-28" }).from).toBe("2026-02-28");
  });

  it("includes both ends of a range", () => {
    const range = { from: "2026-01-01", to: "2026-01-31" };
    expect(isWithinRange(new Date("2026-01-01T00:00:00Z"), range)).toBe(true);
    expect(isWithinRange(new Date("2026-01-31T00:00:00Z"), range)).toBe(true);
    expect(isWithinRange(new Date("2026-02-01T00:00:00Z"), range)).toBe(false);
  });
});
