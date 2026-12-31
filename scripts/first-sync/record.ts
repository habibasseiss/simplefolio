/**
 * Records, once, the provider data that `first-sync:compare` replays to both
 * releases. THIS CALLS YAHOO AND PTAX with the export's symbols and dates.
 * Usage:
 *
 *   npm run first-sync:record -- --from <export dir> --out <new private file>
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createJiti } from "jiti";
import { assertPrivateLocation } from "../migration/export-pg";
import {
  isMainModule,
  MigrationError,
  REPO_ROOT,
  runCli,
  type Dataset,
} from "../migration/shared";
import { loadExport } from "../migration/transform";
import { addDays, toIsoDate as iso } from "../../src/domain/dates";
import {
  PTAX_LOOKBACK_DAYS,
  PTAX_MAX_DATES_PER_RUN,
} from "../../src/domain/transaction/ptax";
import { parseRecording, requiredData, type Recording } from "./recording";

/** Covers the week a price belongs to. */
const MARGIN_DAYS = 14;

export interface Fetchers {
  fetchDividends: (
    symbol: string,
    from: Date,
  ) => Promise<{ exDate: Date; amount: number; eventId?: string }[]>;
  fetchPrices: (
    symbol: string,
    from: Date,
  ) => Promise<{ date: Date; close: number; currency: string }[]>;
  fetchPtaxRates: (
    currency: string,
    dates: readonly Date[],
  ) => Promise<Map<string, { buy: number; sell: number }>>;
}

/** Loads modules of `src/`, whose imports use `@/`. */
const sourceLoader = () =>
  createJiti(import.meta.url, { alias: { "@": join(REPO_ROOT, "src") } });

async function liveFetchers(): Promise<Fetchers> {
  const jiti = sourceLoader();
  const yahoo = (await jiti.import("@/integrations/yahoo")) as Fetchers;
  const { PRICE_PROVIDERS } = (await jiti.import(
    "@/integrations/price-providers",
  )) as { PRICE_PROVIDERS: { YAHOO: Pick<Fetchers, "fetchPrices"> } };
  const ptax = (await jiti.import("@/integrations/ptax")) as Fetchers;
  return {
    fetchDividends: yahoo.fetchDividends,
    fetchPrices: PRICE_PROVIDERS.YAHOO.fetchPrices,
    fetchPtaxRates: ptax.fetchPtaxRates,
  };
}

type PtaxEntry = Recording["ptax"][string][number];

/**
 * Per currency of a non-BRL account, the past days either release can need a
 * rate for: trade and settlement days and the ex-days of the recorded
 * dividends, without those the export already has a PTAX rate for.
 */
async function ptaxDates(
  dataset: Dataset,
  dividends: Recording["dividends"],
  today: string,
): Promise<Map<string, string[]>> {
  const { rateDateOf } = await sourceLoader().import<
    typeof import("../../src/domain/tax/tax-report")
  >("@/domain/tax/tax-report");
  const currencies = new Map(
    dataset.accounts.map((row) => [row.id, String(row.currency)]),
  );
  const needed = new Map<string, Set<string>>();
  const firstTrades = new Map<string, Map<string, string>>();
  for (const row of dataset.transactions) {
    const currency = currencies.get(row.accountId)!;
    if (currency === "BRL") continue;
    const date = new Date(row.date as number);
    const symbol = String(row.symbol);
    const days = needed.get(currency) ?? new Set<string>();
    needed.set(currency, days);
    const type = row.type as Parameters<typeof rateDateOf>[0]["type"];
    days.add(iso(date)).add(iso(rateDateOf({ type, symbol, date })));
    if (row.instrumentProvider !== "YAHOO" || row.instrumentType !== "EQUITY") {
      continue;
    }
    const firsts = firstTrades.get(currency) ?? new Map<string, string>();
    firstTrades.set(currency, firsts);
    const first = firsts.get(symbol);
    if (!first || iso(date) < first) firsts.set(symbol, iso(date));
  }
  return new Map(
    [...needed].map(([currency, days]) => {
      for (const [symbol, first] of firstTrades.get(currency) ?? []) {
        for (const { exDate } of dividends[symbol]) {
          if (exDate >= first) days.add(exDate);
        }
      }
      for (const row of dataset.fx_rate_history) {
        if (row.currency === currency && row.source === "PTAX") {
          days.delete(iso(new Date(row.date as number)));
        }
      }
      return [currency, [...days].filter((day) => day < today).sort()];
    }),
  );
}

/**
 * The rate that applies to each day. A holiday is answered under the business
 * day before, which the client asked for in the same batch.
 */
async function ptaxEntries(
  fetchers: Fetchers,
  currency: string,
  days: readonly string[],
): Promise<PtaxEntry[]> {
  const entries: PtaxEntry[] = [];
  for (let i = 0; i < days.length; i += PTAX_MAX_DATES_PER_RUN) {
    const batch = days.slice(i, i + PTAX_MAX_DATES_PER_RUN);
    const rates = await fetchers.fetchPtaxRates(
      currency,
      batch.map((day) => new Date(day)),
    );
    const published = [...rates.keys()].sort();
    for (const requested of batch) {
      const oldest = iso(addDays(new Date(requested), -PTAX_LOOKBACK_DAYS));
      const date = published.findLast(
        (day) => day <= requested && day >= oldest,
      );
      if (!date) throw new Error("A requested day has no rate.");
      entries.push({ requested, date, ...rates.get(date)! });
    }
  }
  return entries;
}

/** The first failure ends the recording. */
export async function record(
  dataset: Dataset,
  fetchers: Fetchers,
  now: Date = new Date(),
): Promise<Recording> {
  const required = requiredData(dataset);
  const before = (time: number) => addDays(new Date(time), -MARGIN_DAYS);
  const recording: Recording = {
    schemaVersion: 2,
    recordedAt: now.toISOString(),
    dividends: {},
    prices: {},
    ptax: {},
  };
  for (const symbol of required.dividends.keys()) {
    const list = await fetchers.fetchDividends(symbol, new Date("2000-01-01"));
    recording.dividends[symbol] = list.map((item) => ({
      ...item,
      exDate: iso(item.exDate),
    }));
  }
  for (const [symbol, first] of required.prices) {
    const points = await fetchers.fetchPrices(symbol, before(first));
    recording.prices[symbol] = points.map((point) => ({
      ...point,
      date: iso(point.date),
    }));
  }
  // After the dividends: their ex-days need rates too.
  const dates = await ptaxDates(dataset, recording.dividends, iso(now));
  for (const [currency, days] of dates) {
    recording.ptax[currency] = await ptaxEntries(fetchers, currency, days);
  }
  return parseRecording(recording);
}

export async function runRecordCli(
  argv: readonly string[],
  fetchers?: Fetchers,
): Promise<number> {
  return runCli(async () => {
    const [fromFlag, from, outFlag, out, ...rest] = argv;
    if (fromFlag !== "--from" || !from || outFlag !== "--out" || !out || rest.length > 0) {
      throw new MigrationError("Usage: --from <export dir> --out <file>", 2);
    }
    const path = resolve(out);
    assertPrivateLocation(path);
    if (existsSync(path)) {
      throw new MigrationError("The recording already exists.", 2);
    }
    const { tables } = loadExport(from);
    let recording: Recording;
    try {
      recording = await record(tables, fetchers ?? (await liveFetchers()));
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      // Provider errors name symbols.
      throw new MigrationError("A provider call failed. Nothing was written.", 2);
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(recording, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    console.log(
      `Recorded ${Object.keys(recording.dividends).length} dividend, ${Object.keys(recording.prices).length} price and ${Object.keys(recording.ptax).length} PTAX series.`,
    );
  });
}

if (isMainModule(import.meta.url)) {
  void runRecordCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
