import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { chunkForSql, execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import { priceHistory } from "@/data/schema";
import type { Instrument, ProviderId } from "@/domain/instrument";
import type { PricePoint } from "@/domain/portfolio/types";

/**
 * `price_history` has 7 insertable columns, all emitted as bound parameters by
 * Drizzle's SQLite insert builder (`id` via `$defaultFn`, `symbol`,
 * `instrumentProvider`, `date`, `close`, `currency`, and `dividendAdjusted`).
 */
const PRICE_HISTORY_INSERT_PARAMS_PER_ROW = 7;

type PricedInstrument = Pick<Instrument, "symbol" | "instrumentProvider">;

function groupByProvider(instruments: readonly PricedInstrument[]) {
  const symbolsByProvider = new Map<ProviderId, Set<string>>();
  for (const { symbol, instrumentProvider } of instruments) {
    const set = symbolsByProvider.get(instrumentProvider);
    if (set) set.add(symbol);
    else symbolsByProvider.set(instrumentProvider, new Set([symbol]));
  }
  return symbolsByProvider;
}

/** Every currency that a stored price is quoted in. */
export async function findPriceCurrencies(): Promise<string[]> {
  const rows = await getDb()
    .selectDistinct({ currency: priceHistory.currency })
    .from(priceHistory);
  return rows.map(({ currency }) => currency);
}

/**
 * Generated SQL:
 *   SELECT symbol, date, close, currency FROM price_history
 *   WHERE instrument_provider = ? AND symbol IN (?, ...)
 *   ORDER BY date ASC
 * Binds 1 reserved parameter (`provider`) + 1 parameter per symbol.
 */
function selectSeries(provider: ProviderId, symbols: string[]) {
  return getDb()
    .select({
      symbol: priceHistory.symbol,
      date: priceHistory.date,
      close: priceHistory.close,
      currency: priceHistory.currency,
    })
    .from(priceHistory)
    .where(
      and(
        eq(priceHistory.instrumentProvider, provider),
        inArray(priceHistory.symbol, symbols),
      ),
    )
    .orderBy(asc(priceHistory.date));
}

/**
 * Appends one query's rows to their series. Returns the symbols that already
 * had a series, whose dates may now be out of order.
 */
function appendPoints(
  bySymbol: Map<string, PricePoint[]>,
  rows: readonly (PricePoint & { symbol: string })[],
): string[] {
  const known = new Set(bySymbol.keys());
  const merged = new Set<string>();
  for (const { symbol, date, close, currency } of rows) {
    const point: PricePoint = { date, close, currency };
    const series = bySymbol.get(symbol);
    if (series) series.push(point);
    else bySymbol.set(symbol, [point]);
    if (known.has(symbol)) merged.add(symbol);
  }
  return [...merged];
}

/** Price series per symbol, oldest first. Symbols without prices are absent. */
export async function findPrices(
  instruments: readonly Pick<Instrument, "symbol" | "instrumentProvider">[],
): Promise<Map<string, PricePoint[]>> {
  if (instruments.length === 0) return new Map();

  const bySymbol = new Map<string, PricePoint[]>();
  const mergedAcrossChunks = new Set<string>();

  for (const [provider, symbolSet] of groupByProvider(instruments)) {
    for (const symbolChunk of chunkForSql([...symbolSet], 1, 1)) {
      const rows = await selectSeries(provider, symbolChunk);
      for (const symbol of appendPoints(bySymbol, rows)) {
        mergedAcrossChunks.add(symbol);
      }
    }
  }

  for (const symbol of mergedAcrossChunks) {
    bySymbol
      .get(symbol)
      ?.sort((a, b) => a.date.getTime() - b.date.getTime());
  }

  return bySymbol;
}

export interface StoredPriceRow {
  symbol: string;
  instrumentProvider: ProviderId;
  date: Date;
  close: number;
  currency: string;
  dividendAdjusted: boolean;
}

/** All stored price history rows in deterministic natural-key order. */
export async function findAllPriceHistory(): Promise<StoredPriceRow[]> {
  return getDb()
    .select({
      symbol: priceHistory.symbol,
      instrumentProvider: priceHistory.instrumentProvider,
      date: priceHistory.date,
      close: priceHistory.close,
      currency: priceHistory.currency,
      dividendAdjusted: priceHistory.dividendAdjusted,
    })
    .from(priceHistory)
    .orderBy(
      asc(priceHistory.symbol),
      asc(priceHistory.instrumentProvider),
      asc(priceHistory.date),
    );
}

export interface StoredPriceState {
  earliestDate: Date;
  latestDate: Date;
  /** True while old dividend-adjusted closes are still stored. */
  needsReload: boolean;
}

/** What is stored per symbol, used to decide how much history to fetch. */
export async function findStoredPriceStates(
  provider: ProviderId,
): Promise<Map<string, StoredPriceState>> {
  const rows = await getDb()
    .select({
      symbol: priceHistory.symbol,
      earliestDateMs: sql<number>`min(${priceHistory.date})`.mapWith(Number),
      latestDateMs: sql<number>`max(${priceHistory.date})`.mapWith(Number),
      needsReloadFlag:
        sql<number>`max(${priceHistory.dividendAdjusted})`.mapWith(Number),
    })
    .from(priceHistory)
    .where(eq(priceHistory.instrumentProvider, provider))
    .groupBy(priceHistory.symbol);

  return new Map(
    rows.map((row) => [
      row.symbol,
      {
        earliestDate: new Date(row.earliestDateMs),
        latestDate: new Date(row.latestDateMs),
        needsReload: row.needsReloadFlag !== 0,
      },
    ]),
  );
}

/**
 * Writes candles in bulk, overwriting the dates they cover. With `replaceAll`,
 * every stored price of the symbol is replaced atomically in a single D1 batch.
 */
export async function savePrices(
  symbol: string,
  provider: ProviderId,
  points: readonly PricePoint[],
  { replaceAll = false } = {},
): Promise<number> {
  if (points.length === 0) return 0;

  // Deduplicate repeated input dates (last wins).
  const byDate = new Map(points.map((point) => [point.date.getTime(), point]));
  const rows = [...byDate.values()].map(({ date, close, currency }) => ({
    symbol,
    instrumentProvider: provider,
    date,
    close,
    currency,
    dividendAdjusted: false,
  }));

  const db = getDb();
  const chunks = chunkForSql(rows, PRICE_HISTORY_INSERT_PARAMS_PER_ROW, 0);

  if (replaceAll) {
    const deleteStatement = db
      .delete(priceHistory)
      .where(
        and(
          eq(priceHistory.symbol, symbol),
          eq(priceHistory.instrumentProvider, provider),
        ),
      );
    const insertStatements = chunks.map((chunk) =>
      db.insert(priceHistory).values(chunk),
    );
    await execD1Batch(db, [deleteStatement, ...insertStatements]);
    return rows.length;
  }

  // Incremental upsert: uses `excluded.*` column references (0 reserved params)
  // so every chunk stays at `7 * chunk.length <= 98` bound parameters.
  const upsertStatements = chunks.map((chunk) =>
    db
      .insert(priceHistory)
      .values(chunk)
      .onConflictDoUpdate({
        target: [
          priceHistory.symbol,
          priceHistory.instrumentProvider,
          priceHistory.date,
        ],
        set: {
          close: sql`excluded.close`,
          currency: sql`excluded.currency`,
          dividendAdjusted: sql`excluded.dividend_adjusted`,
        },
      }),
  );
  await execD1Batch(db, upsertStatements);
  return rows.length;
}
