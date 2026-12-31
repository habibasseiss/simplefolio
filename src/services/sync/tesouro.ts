import {
  findStoredPriceStates,
  savePrices,
  type StoredPriceState,
} from "@/data/prices";
import {
  findTesouroBondTitles,
  findTesouroLatestDate,
  replaceTesouroBonds,
} from "@/data/tesouro";
import {
  findTradedInstruments,
  type TradedInstrument,
} from "@/data/transactions";
import { mondayOf, toIsoDate } from "@/domain/dates";
import { coversHistory, priceFetchStart } from "@/domain/portfolio/price-range";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import { loadTesouroRelease } from "@/integrations/tesouro/client";
import type { TesouroRelease } from "@/integrations/tesouro/csv";
import {
  getTesouroFreshness,
  saoPauloToday,
} from "@/integrations/tesouro/freshness";
import type { PriceSyncResult } from "./prices";
import { formatSyncError, logSyncError } from "./report";

/** Sales can leave a rounding remainder of a fully sold bond. */
const HELD_QUANTITY = 1e-8;

/**
 * Downloads the Tesouro CSV once, replaces the stored bond list, and saves the
 * weekly prices of every bond the user has traded. Without `force`, nothing is
 * downloaded while the stored quotes and prices are up to date.
 */
export async function syncTesouroQuotes(
  userId: string,
  { force = false } = {},
): Promise<PriceSyncResult> {
  const [instruments, states, latestDate] = await Promise.all([
    findTradedInstruments(userId, "TESOURO"),
    findStoredPriceStates("TESOURO"),
    findTesouroLatestDate(),
  ]);
  const today = saoPauloToday();
  // A stored date in the future is a bad row: let the download replace it.
  const stored = latestDate && latestDate <= today ? latestDate : null;
  if (!force && stored && (await isUpToDate(stored, instruments, states))) {
    return { synced: 0, errors: [] };
  }
  const symbols = instruments.map(({ symbol }) => symbol);

  let release: TesouroRelease;
  try {
    release = await refreshBonds(
      new Map(
        instruments.map(({ symbol, firstTradeDate }) => [
          symbol,
          {
            bondName: tickerToBondName(symbol),
            from: priceFetchStart(firstTradeDate, states.get(symbol)),
          },
        ]),
      ),
      stored,
    );
  } catch (error) {
    logSyncError("sync.tesouro.failed", error, { provider: "TESOURO" });
    const reason = formatSyncError(error);
    return {
      synced: 0,
      errors: symbols,
      warnings: [`Tesouro Direto quotes could not be refreshed: ${reason}`],
    };
  }

  const saved = await saveHeldPrices(symbols, states, release);
  const warnings = warningsAbout(release, instruments);
  return { ...saved, ...(warnings.length > 0 ? { warnings } : {}) };
}

async function saveHeldPrices(
  symbols: readonly string[],
  states: ReadonlyMap<string, StoredPriceState>,
  release: TesouroRelease,
) {
  let synced = 0;
  const errors: string[] = [];
  for (const symbol of symbols) {
    try {
      synced += await savePrices(
        symbol,
        "TESOURO",
        release.heldPrices.get(symbol) ?? [],
        { replaceAll: states.get(symbol)?.needsReload ?? false },
      );
    } catch (error) {
      logSyncError("sync.prices.instrument_failed", error, {
        provider: "TESOURO",
      });
      errors.push(symbol);
    }
  }
  return { synced, errors };
}

function warningsAbout(
  release: TesouroRelease,
  instruments: readonly TradedInstrument[],
): string[] {
  const warnings: string[] = [];
  const freshness = getTesouroFreshness(release.latestBaseDate);
  if (freshness.status !== "current") warnings.push(freshness.reason);
  const isUnmatured = unmaturedIn(release.latestBonds.map(({ title }) => title));
  const unpriced = instruments.filter(
    ({ symbol, quantity }) =>
      quantity > HELD_QUANTITY &&
      isUnmatured(symbol) &&
      !release.heldPrices.get(symbol)?.length,
  );
  if (unpriced.length > 0) {
    const names = unpriced.map(({ symbol }) => tickerToBondName(symbol));
    warnings.push(`No Tesouro Direto prices found for ${names.join(", ")}.`);
  }
  return warnings;
}

/**
 * Tells bonds that can still get quotes from matured ones. A ticker ends in its
 * maturity year; within this year, only a quoted bond counts as unmatured.
 */
function unmaturedIn(quotedTitles: readonly string[]) {
  const quoted = new Set(quotedTitles.map((title) => title.toLowerCase()));
  const year = Number(saoPauloToday().slice(0, 4));
  return (symbol: string): boolean => {
    const name = tickerToBondName(symbol);
    return quoted.has(name.toLowerCase()) || Number(name.slice(-4)) > year;
  };
}

/**
 * Whether the stored release is current and every unmatured traded bond has
 * prices from its first trade to the release's week. The prices are checked
 * too, because saving them can fail after the release was stored.
 */
async function isUpToDate(
  stored: string,
  instruments: readonly TradedInstrument[],
  states: ReadonlyMap<string, StoredPriceState>,
): Promise<boolean> {
  if (getTesouroFreshness(stored).status !== "current") return false;
  const isUnmatured = unmaturedIn(await findTesouroBondTitles());
  const week = mondayOf(stored);
  return instruments.every(({ symbol, firstTradeDate }) => {
    if (!isUnmatured(symbol)) return true;
    const state = states.get(symbol);
    return (
      coversHistory(firstTradeDate, state) &&
      toIsoDate(state.latestDate) >= week
    );
  });
}

async function refreshBonds(
  held: Parameters<typeof loadTesouroRelease>[0],
  stored: string | null,
): Promise<TesouroRelease> {
  const release = await loadTesouroRelease(held);
  if (stored && release.latestBaseDate < stored) {
    throw new Error(
      `The download ends on ${release.latestBaseDate}, before the stored quotes (${stored})`,
    );
  }
  await replaceTesouroBonds(release.latestBonds);
  return release;
}
