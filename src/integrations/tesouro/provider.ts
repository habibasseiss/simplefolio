import type { PricePoint } from "@/domain/portfolio/types";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import type { PriceProvider } from "../types";
import { loadTesouroRelease } from "./client";

/**
 * Downloads the whole CSV for one bond. The sync reads it once for all of them
 * instead (`services/sync/tesouro.ts`).
 */
async function fetchPrices(ticker: string, from: Date): Promise<PricePoint[]> {
  const { heldPrices } = await loadTesouroRelease(
    new Map([[ticker, { bondName: tickerToBondName(ticker), from }]]),
  );
  return heldPrices.get(ticker) ?? [];
}

export const tesouroPrices: PriceProvider = {
  id: "TESOURO",
  label: "Tesouro Direto",
  fetchPrices,
};
