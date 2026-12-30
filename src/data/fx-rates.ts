import { addDays, toIsoDate, toUtcMidnight } from "@/domain/dates";
import { prisma } from "@/data/prisma";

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
  if (currencies.length === 0) return new FxRateTable([]);
  return new FxRateTable(
    await prisma.fxRateHistory.findMany({
      where: { currency: { in: [...new Set(currencies)] }, source: "PTAX" },
      select: { date: true, currency: true, buyRate: true, sellRate: true },
    }),
  );
}

/** All stored FX rate history rows in deterministic natural-key order. */
export async function findAllFxRates(): Promise<StoredFxRateRow[]> {
  return prisma.fxRateHistory.findMany({
    orderBy: [{ source: "asc" }, { currency: "asc" }, { date: "asc" }],
    select: {
      date: true,
      currency: true,
      source: true,
      buyRate: true,
      sellRate: true,
    },
  });
}

/** Stores new PTAX rates; dates that already have one are left alone. */
export async function savePtaxRates(
  rates: ReadonlyArray<{ date: Date; currency: string } & FxRate>,
): Promise<number> {
  if (rates.length === 0) return 0;
  const { count } = await prisma.fxRateHistory.createMany({
    data: rates.map((rate) => ({
      ...rate,
      date: toUtcMidnight(rate.date),
      source: "PTAX",
    })),
    skipDuplicates: true,
  });
  return count;
}

/** The stored PTAX rate for exactly this date. */
export function findPtaxRate(
  currency: string,
  date: Date,
): Promise<FxRate | null> {
  return prisma.fxRateHistory.findUnique({
    where: {
      date_currency_source: {
        date: toUtcMidnight(date),
        currency,
        source: "PTAX",
      },
    },
    select: { buyRate: true, sellRate: true },
  });
}
