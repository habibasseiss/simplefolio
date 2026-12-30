import type { Instrument, ProviderId } from "@/domain/instrument";
import type { PricePoint } from "@/domain/portfolio/types";
import { prisma } from "@/data/prisma";

/** Price series per symbol, oldest first. Symbols without prices are absent. */
export async function findPrices(
  instruments: readonly Pick<Instrument, "symbol" | "instrumentProvider">[],
): Promise<Map<string, PricePoint[]>> {
  if (instruments.length === 0) return new Map();

  const rows = await prisma.priceHistory.findMany({
    where: {
      OR: instruments.map(({ symbol, instrumentProvider }) => ({
        symbol,
        instrumentProvider,
      })),
    },
    orderBy: { date: "asc" },
    select: { symbol: true, date: true, close: true, currency: true },
  });
  return Map.groupBy(rows, (row) => row.symbol);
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
  const rows = await prisma.priceHistory.findMany({
    orderBy: [
      { symbol: "asc" },
      { instrumentProvider: "asc" },
      { date: "asc" },
    ],
    select: {
      symbol: true,
      instrumentProvider: true,
      date: true,
      close: true,
      currency: true,
      dividendAdjusted: true,
    },
  });
  return rows as StoredPriceRow[];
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
  const [latest, adjusted] = await Promise.all([
    prisma.priceHistory.groupBy({
      by: ["symbol"],
      where: { instrumentProvider: provider },
      _min: { date: true },
      _max: { date: true },
    }),
    prisma.priceHistory.groupBy({
      by: ["symbol"],
      where: { instrumentProvider: provider, dividendAdjusted: true },
    }),
  ]);
  const adjustedSymbols = new Set(adjusted.map((row) => row.symbol));
  return new Map(
    latest.map((row) => [
      row.symbol,
      {
        earliestDate: row._min.date!,
        latestDate: row._max.date!,
        needsReload: adjustedSymbols.has(row.symbol),
      },
    ]),
  );
}

/**
 * Writes candles in bulk, overwriting the dates they cover. With `replaceAll`,
 * every stored price of the symbol is replaced instead.
 */
export async function savePrices(
  symbol: string,
  provider: ProviderId,
  points: readonly PricePoint[],
  { replaceAll = false } = {},
): Promise<number> {
  if (points.length === 0) return 0;

  const byDate = new Map(points.map((point) => [point.date.getTime(), point]));
  const data = [...byDate.values()].map(({ date, close, currency }) => ({
    symbol,
    instrumentProvider: provider,
    date,
    close,
    currency,
  }));

  await prisma.$transaction([
    prisma.priceHistory.deleteMany({
      where: {
        symbol,
        instrumentProvider: provider,
        ...(replaceAll ? {} : { date: { in: data.map((row) => row.date) } }),
      },
    }),
    prisma.priceHistory.createMany({ data }),
  ]);
  return data.length;
}
