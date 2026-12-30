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
} from "../migration/shared";
import { loadExport } from "../migration/transform";
import { parseRecording, requiredData, type Recording } from "./recording";

const DAY = 86_400_000;
/** Covers the week a price belongs to and PTAX's lookback over holidays. */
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
    from: Date,
    to: Date,
  ) => Promise<Map<string, { buy: number; sell: number }>>;
}

async function liveFetchers(): Promise<Fetchers> {
  const jiti = createJiti(import.meta.url, {
    alias: { "@": join(REPO_ROOT, "src") },
  });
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

const iso = (date: Date) => date.toISOString().slice(0, 10);

/** One request at a time; the first failure ends the recording. */
export async function record(
  required: ReturnType<typeof requiredData>,
  fetchers: Fetchers,
  now: Date = new Date(),
): Promise<Recording> {
  const before = (time: number) => new Date(time - MARGIN_DAYS * DAY);
  const recording: Recording = {
    schemaVersion: 1,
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
  for (const [currency, first] of required.ptax) {
    const rates = await fetchers.fetchPtaxRates(currency, before(first), now);
    recording.ptax[currency] = [...rates].map(([date, rate]) => ({
      date,
      ...rate,
    }));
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
    const required = requiredData(loadExport(from).tables);
    let recording: Recording;
    try {
      recording = await record(required, fetchers ?? (await liveFetchers()));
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
      `Recorded ${required.dividends.size} dividend, ${required.prices.size} price and ${required.ptax.size} PTAX series.`,
    );
  });
}

if (isMainModule(import.meta.url)) {
  void runRecordCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
