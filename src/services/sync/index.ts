import { type AllDividendsImportResult, importAllDividends } from "./dividends";
import { type PriceSyncResult, syncPrices } from "./prices";
import {
  backfillFxSnapshots,
  type FxBackfillResult,
  type PtaxSyncResult,
  syncPtaxRates,
} from "./ptax";

import {
  buildSafeSyncErrorLog,
  sanitizeStepError,
} from "./report";

export type StepResult<T> = T | { error: string };

export interface SyncReport {
  dividends: StepResult<AllDividendsImportResult>;
  prices: StepResult<PriceSyncResult>;
  ptaxSync: StepResult<PtaxSyncResult>;
  ptaxBackfill: StepResult<FxBackfillResult>;
}

export {
  analyzeSyncReport,
  buildSafeSyncErrorLog,
  sanitizeErrorDetail,
  sanitizeStepError,
  sanitizeSyncMessage,
  SYNC_STEP_NAMES,
  syncReportSchema,
  type SafeSyncErrorCategory,
  type SafeSyncErrorLog,
  type SafeSyncLogContext,
  type SyncReportCounts,
  type SyncReportStatus,
  type SyncReportSummary,
  type SyncStepName,
} from "./report";

/**
 * Runs every sync step in turn; a failed step does not stop the later ones.
 * The order matters: reinvested dividends are priced from the synced prices,
 * and PTAX rates must cover the dividends that were just added.
 */
export async function syncAll(userId: string): Promise<SyncReport> {
  const prices = await runStep("prices", () => syncPrices(userId));
  const dividends = await runStep("dividends", () => importAllDividends(userId));
  const ptaxSync = await runStep("PTAX rates", () => syncPtaxRates(userId));
  const ptaxBackfill = await runStep("FX snapshots", () =>
    backfillFxSnapshots(userId),
  );
  return { dividends, prices, ptaxSync, ptaxBackfill };
}

async function runStep<T>(
  name: string,
  step: () => Promise<T>,
): Promise<StepResult<T>> {
  try {
    return await step();
  } catch (error) {
    console.error(
      "[sync]",
      JSON.stringify(buildSafeSyncErrorLog("sync.step.failed", error, { step: name })),
    );
    return { error: sanitizeStepError(error) };
  }
}
