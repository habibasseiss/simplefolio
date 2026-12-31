import {
  findPtaxRate,
  type FxRate,
  FxRateTable,
  loadPtaxRates,
  savePtaxRates,
} from "@/data/fx-rates";
import {
  findForeignRateDates,
  findTransactionsWithoutSnapshot,
  setFxSnapshot,
} from "@/data/transactions";
import { toIsoDate, toUtcMidnight } from "@/domain/dates";
import {
  buildFxSnapshot,
  type FxSnapshots,
} from "@/domain/transaction/fx-snapshots.types";
import { PTAX_LOOKBACK_DAYS, PtaxFetchError } from "@/domain/transaction/ptax";
import { fetchPtaxRates } from "@/integrations/ptax";
import { mapWithConcurrency } from "@/lib/concurrency";
import { buildSafeSyncErrorLog, sanitizeErrorDetail } from "./report";

const MAX_PARALLEL_UPDATES = 4;

export interface PtaxSyncResult {
  synced: number;
  skipped: number;
  errors: string[];
}

export interface FxBackfillResult {
  updated: number;
  skipped: number;
}

/** Stores the official rate of every date that needs one and does not have it. */
export async function syncPtaxRates(userId: string): Promise<PtaxSyncResult> {
  const datesByCurrency = await findForeignRateDates(userId);
  const stored = await loadPtaxRates([...datesByCurrency.keys()]);
  const result: PtaxSyncResult = { synced: 0, skipped: 0, errors: [] };

  for (const [currency, dates] of datesByCurrency) {
    const missing = dates.filter((date) => !stored.has(currency, date));
    result.skipped += dates.length - missing.length;
    if (missing.length === 0) continue;

    try {
      const { rates, failure } = await fetchRatesFor(currency, missing);
      result.synced += await savePtaxRates(rates);
      result.skipped += missing.length - rates.length;
      // Reported only after what did arrive is stored.
      if (failure) throw failure;
    } catch (error) {
      console.error(
        "[ptax]",
        JSON.stringify(
          buildSafeSyncErrorLog("sync.ptax.fetch_failed", error, { currency }),
        ),
      );
      result.errors.push(`${currency}: ${sanitizeErrorDetail(error)}`);
    }
  }
  return result;
}

/** Fills in the FX snapshot of transactions saved before their rate existed. */
export async function backfillFxSnapshots(
  userId: string,
): Promise<FxBackfillResult> {
  const transactions = await findTransactionsWithoutSnapshot(userId);
  const stored = await loadPtaxRates(
    transactions.map((tx) => tx.account.currency),
  );

  const groups = new Map<string, { ids: string[]; snapshot: FxSnapshots }>();
  let skipped = 0;
  for (const { id, date, account } of transactions) {
    // Exact dates only: the sync already stores the applicable rate for days
    // without one, so a gap means the download failed and will be retried.
    const rate = stored.find(account.currency, date);
    if (!rate) {
      skipped++;
      continue;
    }
    const key = `${account.currency}|${rate.buyRate}|${rate.sellRate}`;
    const group = groups.get(key);
    if (group) group.ids.push(id);
    else groups.set(key, { ids: [id], snapshot: toSnapshot(account.currency, rate) });
  }

  const counts = await mapWithConcurrency(
    [...groups.values()],
    MAX_PARALLEL_UPDATES,
    ({ ids, snapshot }) => setFxSnapshot(ids, snapshot),
  );
  return { updated: counts.reduce((sum, count) => sum + count, 0), skipped };
}

/**
 * The snapshot to store on a transaction being saved. Returns null for BRL or
 * when no rate is available; a PTAX problem must never block the save.
 */
export async function getPtaxSnapshot(
  currency: string,
  date: Date,
): Promise<FxSnapshots | null> {
  if (currency === "BRL") return null;
  try {
    const stored = await findPtaxRate(currency, date);
    if (stored) return toSnapshot(currency, stored);

    const { rates, failure } = await fetchRatesFor(currency, [date]);
    if (failure) throw failure;
    if (rates.length === 0) return null;
    await savePtaxRates(rates);
    return toSnapshot(currency, rates[0]);
  } catch (error) {
    console.error(
      "[ptax]",
      JSON.stringify(
        buildSafeSyncErrorLog("ptax.snapshot.failed", error, { currency }),
      ),
    );
    return null;
  }
}

/**
 * Fetches the rates of `dates`. Dates without one are absent; `failure` says
 * that some could not be asked or answered.
 */
async function fetchRatesFor(currency: string, dates: readonly Date[]) {
  let fetched: Awaited<ReturnType<typeof fetchPtaxRates>>;
  let failure: PtaxFetchError | undefined;
  try {
    fetched = await fetchPtaxRates(currency, dates);
  } catch (error) {
    if (!(error instanceof PtaxFetchError)) throw error;
    failure = error;
    fetched = error.rates;
  }
  const table = new FxRateTable(
    [...fetched].map(([isoDate, { buy, sell }]) => ({
      date: new Date(isoDate),
      currency,
      buyRate: buy,
      sellRate: sell,
    })),
  );
  const rates = dates.flatMap((date) => {
    // An unanswered date must not borrow the rate fetched for an earlier one.
    const exactOnly = failure?.unresolved.has(toIsoDate(date)) ?? false;
    const rate = findApplicableRate(table, currency, date, exactOnly);
    return rate ? [{ date, currency, ...rate }] : [];
  });
  return { rates, failure };
}

/**
 * Days without a rate use the closest earlier one, but only once they are over:
 * today's closing rate may still be published, so it stays empty until then.
 */
function findApplicableRate(
  table: FxRateTable,
  currency: string,
  date: Date,
  exactOnly: boolean,
): FxRate | null {
  const isPast = toUtcMidnight(date) < toUtcMidnight(new Date());
  return table.find(currency, date, isPast && !exactOnly ? PTAX_LOOKBACK_DAYS : 0);
}

function toSnapshot(currency: string, { buyRate, sellRate }: FxRate) {
  return buildFxSnapshot(currency, "BRL", "PTAX", buyRate, sellRate);
}
