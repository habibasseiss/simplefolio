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
import { buildSafeSyncErrorLog } from "./report";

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
  /** Non-fatal warnings (e.g. stale Tesouro Direto release) */
  warnings?: string[];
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
        console.error(
          "[sync]",
          JSON.stringify(
            buildSafeSyncErrorLog("sync.prices.instrument_failed", error, {
              provider: instrumentProvider,
            }),
          ),
        );
        errors.push(symbol);
        return 0;
      }
    },
  );

  const warnings: string[] = [];
  const syncedProviders = new Set<ProviderId>(
    instruments.map((instrument) => instrument.instrumentProvider),
  );
  if (provider) syncedProviders.add(provider);

  for (const id of syncedProviders) {
    const checkFreshness = PRICE_PROVIDERS[id]?.getFreshnessWarning;
    if (!checkFreshness) continue;
    try {
      const warning = await checkFreshness();
      if (warning) warnings.push(warning);
    } catch {
      // Outages are already surfaced through per-symbol fetch errors
    }
  }

  return {
    synced: counts.reduce((sum, count) => sum + count, 0),
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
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
