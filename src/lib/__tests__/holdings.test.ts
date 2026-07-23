import { describe, expect, it } from "vitest";
import { splitSymbolsByPosition } from "../holdings";

describe("splitSymbolsByPosition", () => {
  const symbols = [
    { symbol: "AAPL", instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
    { symbol: "TESOURO_SELIC_2031", instrumentType: "BOND", instrumentProvider: "TESOURO" },
    { symbol: "VT", instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
  ];

  it("separates symbols with no remaining quantity into zeroed positions", () => {
    const result = splitSymbolsByPosition(symbols, [
      { symbol: "AAPL", type: "BUY", quantity: 3 },
      { symbol: "TESOURO_SELIC_2031", type: "BUY", quantity: 1.21 },
      { symbol: "TESOURO_SELIC_2031", type: "SELL", quantity: 1.21 },
      { symbol: "VT", type: "BUY", quantity: 2 },
    ]);

    expect(result.active.map((s) => s.symbol)).toEqual(["AAPL", "VT"]);
    expect(result.zeroed.map((s) => s.symbol)).toEqual(["TESOURO_SELIC_2031"]);
  });

  it("treats tiny negative floating-point residue as zero", () => {
    const result = splitSymbolsByPosition([symbols[1]], [
      { symbol: "TESOURO_SELIC_2031", type: "BUY", quantity: 1.2 },
      { symbol: "TESOURO_SELIC_2031", type: "SELL", quantity: 1.2000000001 },
    ]);

    expect(result.active).toEqual([]);
    expect(result.zeroed.map((s) => s.symbol)).toEqual(["TESOURO_SELIC_2031"]);
  });
});
