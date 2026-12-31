import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { chunkForSql, countBatchChanges, execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import { fxRateHistory } from "@/data/schema";
import { addDays, toIsoDate, toUtcMidnight } from "@/domain/dates";

const PTAX_SOURCE = "PTAX";
/**
 * Spot rates kept for display conversion. Unlike PTAX rows (BRL per unit), they
 * hold units of `currency` per US dollar, in both rate columns. Every PTAX read
 * filters by source, so the two never mix.
 */
const USD_SPOT_SOURCE = "YAHOO";

/**
 * `fx_rate_history` has 6 insertable columns, all emitted as bound parameters
 * by Drizzle's SQLite insert builder (`id` via `$defaultFn`, `date`,
 * `currency`, `source`, `buyRate`, and `sellRate`).
 */
const FX_RATE_INSERT_PARAMS_PER_ROW = 6;

export interface FxRate {
  buyRate: number;
  sellRate: number;
}

export interface StoredFxRateRow extends FxRate {
  date: Date;
  currency: string;
  source: string;
}

/** Official closing rates against BRL, looked up by date. */
export class FxRateTable {
  private readonly rates = new Map<string, FxRate>();

  constructor(rows: Iterable<{ date: Date; currency: string } & FxRate>) {
    for (const { date, currency, buyRate, sellRate } of rows) {
      this.rates.set(FxRateTable.key(currency, date), { buyRate, sellRate });
    }
  }

  private static key(currency: string, date: Date) {
    return `${currency}|${toIsoDate(date)}`;
  }

  has(currency: string, date: Date): boolean {
    return this.rates.has(FxRateTable.key(currency, date));
  }

  /** The rate on `date`, or on the closest earlier day within `lookbackDays`. */
  find(currency: string, date: Date, lookbackDays = 0): FxRate | null {
    for (let days = 0; days <= lookbackDays; days++) {
      const rate = this.rates.get(
        FxRateTable.key(currency, addDays(date, -days)),
      );
      if (rate) return rate;
    }
    return null;
  }
}

/** Loads every stored PTAX rate for the given currencies. */
export async function loadPtaxRates(
  currencies: readonly string[],
): Promise<FxRateTable> {
  const uniqueCurrencies = [...new Set(currencies)];
  if (uniqueCurrencies.length === 0) return new FxRateTable([]);

  const db = getDb();
  const rows: Array<{ date: Date; currency: string } & FxRate> = [];

  // Generated SQL:
  //   SELECT date, currency, buy_rate, sell_rate FROM fx_rate_history
  //   WHERE source = ? AND currency IN (?, ...)
  // Binds 1 reserved parameter (`source`) + 1 parameter per currency.
  for (const chunk of chunkForSql(uniqueCurrencies, 1, 1)) {
    const part = await db
      .select({
        date: fxRateHistory.date,
        currency: fxRateHistory.currency,
        buyRate: fxRateHistory.buyRate,
        sellRate: fxRateHistory.sellRate,
      })
      .from(fxRateHistory)
      .where(
        and(
          eq(fxRateHistory.source, PTAX_SOURCE),
          inArray(fxRateHistory.currency, chunk),
        ),
      );
    rows.push(...part);
  }

  return new FxRateTable(rows);
}

/** All stored FX rate history rows in deterministic natural-key order. */
export async function findAllFxRates(): Promise<StoredFxRateRow[]> {
  return getDb()
    .select({
      date: fxRateHistory.date,
      currency: fxRateHistory.currency,
      source: fxRateHistory.source,
      buyRate: fxRateHistory.buyRate,
      sellRate: fxRateHistory.sellRate,
    })
    .from(fxRateHistory)
    .orderBy(
      asc(fxRateHistory.source),
      asc(fxRateHistory.currency),
      asc(fxRateHistory.date),
    );
}

/** Stores new PTAX rates; dates that already have one are left alone. */
export async function savePtaxRates(
  rates: ReadonlyArray<{ date: Date; currency: string } & FxRate>,
): Promise<number> {
  if (rates.length === 0) return 0;

  const rows = rates.map((rate) => ({
    date: toUtcMidnight(rate.date),
    currency: rate.currency,
    source: PTAX_SOURCE,
    buyRate: rate.buyRate,
    sellRate: rate.sellRate,
  }));

  const db = getDb();
  const chunks = chunkForSql(rows, FX_RATE_INSERT_PARAMS_PER_ROW, 0);
  const statements = chunks.map((chunk) =>
    db
      .insert(fxRateHistory)
      .values(chunk)
      .onConflictDoNothing({
        target: [
          fxRateHistory.date,
          fxRateHistory.currency,
          fxRateHistory.source,
        ],
      }),
  );

  const results = await execD1Batch(db, statements);
  return countBatchChanges(results);
}

/** The stored PTAX rate for exactly this date. */
export async function findPtaxRate(
  currency: string,
  date: Date,
): Promise<FxRate | null> {
  const [row] = await getDb()
    .select({
      buyRate: fxRateHistory.buyRate,
      sellRate: fxRateHistory.sellRate,
    })
    .from(fxRateHistory)
    .where(
      and(
        eq(fxRateHistory.date, toUtcMidnight(date)),
        eq(fxRateHistory.currency, currency),
        eq(fxRateHistory.source, PTAX_SOURCE),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Stores the day's spot rates (units per US dollar); the latest sync wins. */
export async function saveUsdRates(
  rates: ReadonlyMap<string, number>,
  date: Date,
): Promise<void> {
  const rows = [...rates].map(([currency, rate]) => ({
    date: toUtcMidnight(date),
    currency,
    source: USD_SPOT_SOURCE,
    buyRate: rate,
    sellRate: rate,
  }));

  const db = getDb();
  const statements = chunkForSql(rows, FX_RATE_INSERT_PARAMS_PER_ROW).map(
    (chunk) =>
      db
        .insert(fxRateHistory)
        .values(chunk)
        .onConflictDoUpdate({
          target: [
            fxRateHistory.date,
            fxRateHistory.currency,
            fxRateHistory.source,
          ],
          set: {
            buyRate: sql`excluded.buy_rate`,
            sellRate: sql`excluded.sell_rate`,
          },
        }),
  );
  await execD1Batch(db, statements);
}

/** The spot rates stored for exactly this day. Missing currencies are absent. */
export async function findUsdRates(
  currencies: readonly string[],
  date: Date,
): Promise<Map<string, number>> {
  const rates = new Map<string, number>();
  const db = getDb();
  // Binds 2 reserved parameters (`source`, `date`) + 1 per currency.
  for (const chunk of chunkForSql(currencies, 1, 2)) {
    const rows = await db
      .select({ currency: fxRateHistory.currency, rate: fxRateHistory.sellRate })
      .from(fxRateHistory)
      .where(
        and(
          eq(fxRateHistory.source, USD_SPOT_SOURCE),
          eq(fxRateHistory.date, toUtcMidnight(date)),
          inArray(fxRateHistory.currency, chunk),
        ),
      );
    for (const { currency, rate } of rows) rates.set(currency, rate);
  }
  return rates;
}
