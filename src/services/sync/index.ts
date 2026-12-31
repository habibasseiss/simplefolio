import { type AllDividendsImportResult, importAllDividends } from "./dividends";
import { syncUsdRates } from "./fx-rates";
import { type PriceSyncResult, syncPrices } from "./prices";
import {
  backfillFxSnapshots,
  type FxBackfillResult,
  type PtaxSyncResult,
  syncPtaxRates,
} from "./ptax";
import { formatSyncError, logSyncError } from "./report";

/**
 * `warning`: the step finished and `warnings` lists what to look at.
 * `partial`: it finished, but could not process what `errors` lists.
 */
export type StepOutcome<T> =
  | { status: "ok"; data: T }
  | { status: "warning"; data: T; warnings: string[] }
  | { status: "partial"; data: T; errors: string[]; warnings: string[] }
  | { status: "error"; message: string };

interface StepProblems {
  errors?: string[];
  warnings?: string[];
}

export interface SyncReport {
  dividends: StepOutcome<AllDividendsImportResult>;
  prices: StepOutcome<PriceSyncResult>;
  ptaxSync: StepOutcome<PtaxSyncResult>;
  ptaxBackfill: StepOutcome<FxBackfillResult>;
}

/**
 * Runs every sync step in turn; a failed step does not stop the later ones.
 * The order matters: reinvested dividends are priced from the synced prices,
 * and PTAX rates must cover the dividends that were just added.
 */
export async function syncAll(userId: string): Promise<SyncReport> {
  const prices = await runStep(
    "prices",
    () => syncPricesAndUsdRates(userId),
    priceProblems,
  );
  const dividends = await runStep(
    "dividends",
    () => importAllDividends(userId),
    dividendProblems,
  );
  const ptaxSync = await runStep(
    "PTAX rates",
    () => syncPtaxRates(userId),
    ({ errors }) => ({ errors }),
  );
  const ptaxBackfill = await runStep(
    "FX snapshots",
    () => backfillFxSnapshots(userId),
    () => ({}),
  );
  return { dividends, prices, ptaxSync, ptaxBackfill };
}

/** Exchange rates belong to the prices step; losing them only warns. */
async function syncPricesAndUsdRates(userId: string): Promise<PriceSyncResult> {
  const result = await syncPrices(userId);
  let rateWarnings: string[];
  try {
    rateWarnings = await syncUsdRates(userId);
  } catch (error) {
    logSyncError("sync.step.failed", error, { step: "exchange rates" });
    rateWarnings = [`exchange rates: ${formatSyncError(error)}`];
  }
  if (rateWarnings.length === 0) return result;
  return {
    ...result,
    warnings: [...(result.warnings ?? []), ...rateWarnings],
  };
}

/** The Tesouro Direto schedule's sync: bond quotes only. */
export async function syncBondQuotes(
  userId: string,
): Promise<Pick<SyncReport, "prices">> {
  const prices = await runStep(
    "prices",
    () => syncPrices(userId, "TESOURO"),
    priceProblems,
  );
  return { prices };
}

function priceProblems({ errors, warnings }: PriceSyncResult): StepProblems {
  return {
    errors: errors.length > 0 ? [`could not fetch ${errors.join(", ")}`] : [],
    warnings,
  };
}

function dividendProblems({
  errors,
  warnings = [],
}: AllDividendsImportResult): StepProblems {
  return {
    errors: errors.map(({ symbol, error }) => `${symbol}: ${error}`),
    warnings: warnings.map(({ symbol, warning }) => `${symbol}: ${warning}`),
  };
}

async function runStep<T>(
  name: string,
  step: () => Promise<T>,
  problemsOf: (data: T) => StepProblems,
): Promise<StepOutcome<T>> {
  try {
    const data = await step();
    const { errors = [], warnings = [] } = problemsOf(data);
    if (errors.length > 0) return { status: "partial", data, errors, warnings };
    return warnings.length > 0
      ? { status: "warning", data, warnings }
      : { status: "ok", data };
  } catch (error) {
    logSyncError("sync.step.failed", error, { step: name });
    return { status: "error", message: formatSyncError(error) };
  }
}
