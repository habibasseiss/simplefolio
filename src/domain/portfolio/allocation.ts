export type AllocationAssetType = "EQUITY" | "BOND";

export interface AllocationItem {
  symbol: string;
  instrumentType: string;
  name: string | null;
  value: number;
  pct: number;
}

export function filterAllocationByAssetTypes(
  data: AllocationItem[],
  enabledTypes: AllocationAssetType[],
): AllocationItem[] {
  const enabled = new Set(enabledTypes);
  const filtered = data.filter((item) =>
    enabled.has(item.instrumentType as AllocationAssetType),
  );
  const total = filtered.reduce((acc, item) => acc + item.value, 0);

  return filtered.map((item) => ({
    ...item,
    pct: total > 0 ? (item.value / total) * 100 : 0,
  }));
}

/**
 * Groups bond entries by base type within the same instrument type.
 * e.g. "TESOURO_IPCA+_2029" and "TESOURO_IPCA+_2035" merge into "TESOURO_IPCA+".
 * Equity entries pass through unchanged.
 */
export function groupBondsByType(data: AllocationItem[]): AllocationItem[] {
  const result = new Map<string, AllocationItem>();
  for (const item of data) {
    if (item.instrumentType === "BOND") {
      const baseSymbol = item.symbol.replace(/_\d{4}$/, "");
      const baseName = item.name
        ? item.name.replace(/\s+\d{4}$/, "")
        : baseSymbol.replace(/_/g, " ");
      const existing = result.get(baseSymbol);
      if (existing) {
        existing.value += item.value;
        existing.pct += item.pct;
      } else {
        result.set(baseSymbol, {
          symbol: baseSymbol,
          instrumentType: "BOND",
          name: baseName,
          value: item.value,
          pct: item.pct,
        });
      }
    } else {
      result.set(item.symbol, { ...item });
    }
  }
  return Array.from(result.values());
}
