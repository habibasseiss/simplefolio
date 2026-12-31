/**
 * The recorded provider data both releases are replayed with. It must cover
 * everything the first sync asks for: an absent symbol or currency is an error,
 * never an empty answer. An explicit empty dividend list means "none".
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { toIsoDate } from "../../src/domain/dates";
import { MigrationError, type Dataset } from "../migration/shared";

const isoDate = z.iso.date();
const positive = z.number().finite().positive();

const recordingSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordedAt: z.iso.datetime(),
  /** Per Yahoo equity: the full dividend history, per share. */
  dividends: z.record(
    z.string(),
    z.array(
      z.strictObject({
        exDate: isoDate,
        amount: positive,
        eventId: z.string().min(1).optional(),
      }),
    ),
  ),
  /** Per traded Yahoo symbol: weekly closes from the first trade. */
  prices: z.record(
    z.string(),
    z.array(
      z.strictObject({ date: isoDate, close: positive, currency: z.string() }),
    ),
  ),
  /**
   * Per currency of a non-BRL account: each day asked for, with the PTAX closing
   * rate that applies to it and the day that rate was published.
   */
  ptax: z.record(
    z.string(),
    z.array(
      z.strictObject({
        requested: isoDate,
        date: isoDate,
        buy: positive,
        sell: positive,
      }),
    ),
  ),
});

export type Recording = z.infer<typeof recordingSchema>;

export interface RequiredData {
  /** Yahoo equities, with the date of their first trade. */
  dividends: Map<string, number>;
  /** Traded Yahoo symbols, with the date of their first trade. */
  prices: Map<string, number>;
  /** Currencies of non-BRL accounts, with their first transaction date. */
  ptax: Map<string, number>;
}

export function requiredData(dataset: Dataset): RequiredData {
  const currencies = new Map(
    dataset.accounts.map((row) => [row.id, String(row.currency)]),
  );
  const required: RequiredData = {
    dividends: new Map(),
    prices: new Map(),
    ptax: new Map(),
  };
  const add = (map: Map<string, number>, key: string, date: number) =>
    map.set(key, Math.min(date, map.get(key) ?? date));
  for (const row of dataset.transactions) {
    const date = row.date as number;
    const symbol = String(row.symbol);
    const currency = currencies.get(row.accountId)!;
    if (currency !== "BRL") add(required.ptax, currency, date);
    if (row.instrumentProvider !== "YAHOO") continue;
    if (row.instrumentType === "EQUITY") add(required.dividends, symbol, date);
    if (row.type !== "DIVIDEND") add(required.prices, symbol, date);
  }
  return required;
}

export function parseRecording(value: unknown): Recording {
  const result = recordingSchema.safeParse(value);
  if (!result.success) {
    // Paths hold symbols and messages can quote values: report neither.
    throw new MigrationError(
      `The provider recording is invalid (${result.error.issues.length} problem(s)).`,
      2,
    );
  }
  return result.data;
}

export function loadRecording(path: string): Recording {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new MigrationError("Cannot read the provider recording.", 2);
  }
  return parseRecording(value);
}

export function assertCovers(recording: Recording, required: RequiredData): void {
  const missing = (["dividends", "prices", "ptax"] as const).flatMap((kind) => {
    const count = [...required[kind].keys()].filter(
      (key) => !Object.hasOwn(recording[kind], key),
    ).length;
    return count > 0 ? [`${count} ${kind}`] : [];
  });
  if (missing.length > 0) {
    throw new MigrationError(
      `The provider recording lacks entries: ${missing.join(", ")}. Nothing was compared.`,
      2,
    );
  }
}

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** Stands in for the three provider clients of either release. */
export function replayProviders(recording: Recording) {
  let misses = 0;
  const read = <T>(map: Record<string, T[]>, key: string): T[] => {
    if (Object.hasOwn(map, key)) return map[key];
    misses++;
    throw new Error("Not in the provider recording.");
  };
  const unavailable = async () => {
    throw new Error("Live provider calls are disabled.");
  };
  return {
    misses: () => misses,
    modules: {
      "@/integrations/yahoo": {
        fetchDividends: async (symbol: string, from = day("2000-01-01")) =>
          read(recording.dividends, symbol)
            .map((item) => ({ ...item, exDate: day(item.exDate) }))
            .filter((item) => item.exDate >= from)
            .sort((a, b) => a.exDate.getTime() - b.exDate.getTime()),
        fetchSymbolInfo: unavailable,
        fetchQuote: unavailable,
        fetchUsdRate: unavailable,
      },
      "@/integrations/price-providers": {
        PRICE_PROVIDERS: {
          YAHOO: {
            fetchPrices: async (symbol: string, from: Date) =>
              read(recording.prices, symbol)
                .map((point) => ({ ...point, date: day(point.date) }))
                .filter((point) => point.date >= from)
                .sort((a, b) => a.date.getTime() - b.date.getTime()),
          },
        },
      },
      "@/integrations/ptax": {
        // The legacy release asks for a range, the new one for single days.
        fetchPtaxRates: async (
          currency: string,
          dates: Date | readonly Date[],
          to?: Date,
        ) => {
          const recorded = read(recording.ptax, currency);
          let answer: typeof recorded;
          if (dates instanceof Date) {
            answer = recorded.filter(
              (rate) => day(rate.date) >= dates && day(rate.date) <= to!,
            );
          } else {
            const today = toIsoDate(new Date());
            // As the client does, today and later are left without a rate.
            answer = dates
              .map(toIsoDate)
              .filter((date) => date < today)
              .map((date) => {
                const rate = recorded.find((entry) => entry.requested === date);
                if (rate) return rate;
                // Another day's rate is not an answer for this one.
                misses++;
                throw new Error("Not in the provider recording.");
              });
          }
          return new Map(
            answer.map(({ date, buy, sell }) => [date, { buy, sell }]),
          );
        },
      },
    },
  };
}
