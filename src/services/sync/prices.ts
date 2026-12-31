import {
  findStoredPriceStates,
  savePrices,
  type StoredPriceState,
} from "@/data/prices";
import {
  findTradedInstruments,
  type TradedInstrument,
} from "@/data/transactions";
import { PROVIDER_IDS, type ProviderId } from "@/domain/instrument";
import { priceFetchStart } from "@/domain/portfolio/price-range";
import { PRICE_PROVIDERS } from "@/integrations/price-providers";
import { mapWithConcurrency } from "@/lib/concurrency";
import { logSyncError } from "./report";
import { syncTesouroQuotes } from "./tesouro";

const MAX_PARALLEL_SYMBOLS = 4;

export interface PriceSyncResult {
  /** Price points written */
  synced: number;
  /** Symbols that failed */
  errors: string[];
  /** Non-fatal warnings (e.g. stale Tesouro Direto quotes) */
  warnings?: string[];
}

/**
 * Downloads missing prices for every instrument the user has ever traded.
 * Tesouro Direto also refreshes the bond list, so it runs even with none held.
 * `force` downloads it even when the stored quotes are up to date.
 */
export async function syncPrices(
  userId: string,
  provider?: ProviderId,
  options?: { force?: boolean },
): Promise<PriceSyncResult> {
  if (provider === "TESOURO") return syncTesouroQuotes(userId, options);
  const quoted = await syncQuotedPrices(userId, provider);
  if (provider) return quoted;
  const bonds = await syncTesouroQuotes(userId);
  return {
    ...bonds,
    synced: quoted.synced + bonds.synced,
    errors: [...quoted.errors, ...bonds.errors],
  };
}

/** Instruments whose provider answers one symbol at a time. */
async function syncQuotedPrices(
  userId: string,
  provider?: ProviderId,
): Promise<PriceSyncResult> {
  const [instruments, storedStates] = await Promise.all([
    findTradedInstruments(userId, provider),
    loadStoredStates(provider ? [provider] : PROVIDER_IDS),
  ]);
  const errors: string[] = [];

  const counts = await mapWithConcurrency(
    instruments.filter((i) => i.instrumentProvider !== "TESOURO"),
    MAX_PARALLEL_SYMBOLS,
    async (instrument) => {
      const { symbol, instrumentProvider } = instrument;
      try {
        const stored = storedStates.get(instrumentProvider)?.get(symbol);
        return await syncInstrument(instrument, stored);
      } catch (error) {
        logSyncError("sync.prices.instrument_failed", error, {
          provider: instrumentProvider,
        });
        errors.push(symbol);
        return 0;
      }
    },
  );

  return { synced: counts.reduce((sum, count) => sum + count, 0), errors };
}

async function loadStoredStates(providers: readonly ProviderId[]) {
  return new Map(
    await Promise.all(
      providers.map(async (id) => [id, await findStoredPriceStates(id)] as const),
    ),
  );
}

async function syncInstrument(
  { symbol, instrumentProvider, firstTradeDate }: TradedInstrument,
  stored: StoredPriceState | undefined,
): Promise<number> {
  const points = await PRICE_PROVIDERS[instrumentProvider].fetchPrices(
    symbol,
    priceFetchStart(firstTradeDate, stored),
  );
  // `savePrices` ignores an empty list, so an empty answer never deletes data.
  return savePrices(symbol, instrumentProvider, points, {
    replaceAll: stored?.needsReload ?? false,
  });
}
