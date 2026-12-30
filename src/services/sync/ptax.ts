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
import { addDays, toUtcMidnight } from "@/domain/dates";
import {
  buildFxSnapshot,
  type FxSnapshots,
} from "@/domain/transaction/fx-snapshots.types";
import { fetchPtaxRates } from "@/integrations/ptax";
import { mapWithConcurrency } from "@/lib/concurrency";
import { buildSafeSyncErrorLog, sanitizeErrorDetail } from "./report";

/** Covers weekends and the longest Brazilian bank holidays. */
export const PTAX_LOOKBACK_DAYS = 7;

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
      const rates = await fetchRatesFor(currency, missing);
      result.synced += await savePtaxRates(rates);
      result.skipped += missing.length - rates.length;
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

    const rates = await fetchRatesFor(currency, [date]);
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

/** Fetches the rates of all `dates` in one request. Dates without one are absent. */
async function fetchRatesFor(currency: string, dates: readonly Date[]) {
  const times = dates.map((date) => date.getTime());
  const fetched = await fetchPtaxRates(
    currency,
    addDays(new Date(Math.min(...times)), -PTAX_LOOKBACK_DAYS),
    new Date(Math.max(...times)),
  );
  const table = new FxRateTable(
    [...fetched].map(([isoDate, { buy, sell }]) => ({
      date: new Date(isoDate),
      currency,
      buyRate: buy,
      sellRate: sell,
    })),
  );
  return dates.flatMap((date) => {
    const rate = findApplicableRate(table, currency, date);
    return rate ? [{ date, currency, ...rate }] : [];
  });
}

/**
 * Days without a rate use the closest earlier one, but only once they are over:
 * today's closing rate may still be published, so it stays empty until then.
 */
function findApplicableRate(
  table: FxRateTable,
  currency: string,
  date: Date,
): FxRate | null {
  const isPast = toUtcMidnight(date) < toUtcMidnight(new Date());
  return table.find(currency, date, isPast ? PTAX_LOOKBACK_DAYS : 0);
}

function toSnapshot(currency: string, { buyRate, sellRate }: FxRate) {
  return buildFxSnapshot(currency, "BRL", "PTAX", buyRate, sellRate);
}
