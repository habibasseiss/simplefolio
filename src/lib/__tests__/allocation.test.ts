import { describe, expect, it } from "vitest";
import { filterAllocationByAssetTypes } from "../allocation";

describe("filterAllocationByAssetTypes", () => {
  const data = [
    {
      symbol: "VT",
      instrumentType: "EQUITY",
      name: "Vanguard Total World Stock ETF",
      value: 750,
      pct: 75,
    },
    {
      symbol: "TESOURO_IPCA+_2029",
      instrumentType: "BOND",
      name: "Tesouro IPCA+ 2029",
      value: 250,
      pct: 25,
    },
  ];

  it("keeps equities and bonds when both asset types are enabled", () => {
    expect(
      filterAllocationByAssetTypes(data, ["EQUITY", "BOND"]).map((item) => ({
        symbol: item.symbol,
        pct: item.pct,
      })),
    ).toEqual([
      { symbol: "VT", pct: 75 },
      { symbol: "TESOURO_IPCA+_2029", pct: 25 },
    ]);
  });

  it("filters out disabled asset types and recalculates percentages", () => {
    expect(
      filterAllocationByAssetTypes(data, ["BOND"]).map((item) => ({
        symbol: item.symbol,
        pct: item.pct,
      })),
    ).toEqual([{ symbol: "TESOURO_IPCA+_2029", pct: 100 }]);
  });
});
