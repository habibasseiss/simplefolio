import {
  findStoredPriceStates,
  savePrices,
  type StoredPriceState,
} from "@/data/prices";
import {
  findTradedInstruments,
  type TradedInstrument,
} from "@/data/transactions";
import { addDays } from "@/domain/dates";
import { PROVIDER_IDS, type ProviderId } from "@/domain/instrument";
import { PRICE_PROVIDERS } from "@/integrations/price-providers";
import { mapWithConcurrency } from "@/lib/concurrency";

const MAX_PARALLEL_SYMBOLS = 4;
/** The latest weekly price may have been stored before its week ended. */
const REFETCH_DAYS = 7;
/** Weekly prices can start this long after the first trade without a gap. */
const START_TOLERANCE_DAYS = 10;

export interface PriceSyncResult {
  /** Price points written */
  synced: number;
  /** Symbols that failed */
  errors: string[];
}

/** Downloads missing prices for every instrument the user has ever traded. */
export async function syncPrices(
  userId: string,
  provider?: ProviderId,
): Promise<PriceSyncResult> {
  const [instruments, storedStates] = await Promise.all([
    findTradedInstruments(userId, provider),
    loadStoredStates(provider ? [provider] : PROVIDER_IDS),
  ]);
  const errors: string[] = [];

  const counts = await mapWithConcurrency(
    instruments,
    MAX_PARALLEL_SYMBOLS,
    async (instrument) => {
      const { symbol, instrumentProvider } = instrument;
      try {
        const stored = storedStates.get(instrumentProvider)?.get(symbol);
        return await syncInstrument(instrument, stored);
      } catch (error) {
        console.error(`[sync] prices failed for ${symbol}:`, error);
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
  // A trade entered later with an earlier date needs the older prices too.
  const coversFirstTrade =
    stored !== undefined &&
    stored.earliestDate <= addDays(firstTradeDate, START_TOLERANCE_DAYS);
  const isIncremental = coversFirstTrade && !stored.needsReload;
  const from = isIncremental
    ? addDays(stored.latestDate, -REFETCH_DAYS)
    : firstTradeDate;

  const points = await PRICE_PROVIDERS[instrumentProvider].fetchPrices(
    symbol,
    from,
  );
  // `savePrices` ignores an empty list, so an empty answer never deletes data.
  return savePrices(symbol, instrumentProvider, points, {
    replaceAll: stored?.needsReload ?? false,
  });
}
