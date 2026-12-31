"use client";

import { toast } from "sonner";
import { syncBondPricesAction } from "@/actions/sync.actions";
import { SyncButton, toastError } from "@/components/sync-button";

async function run(toastId?: string | number) {
  const { synced, errors, warnings } = await syncBondPricesAction();
  const syncedSummary =
    synced > 0
      ? `Synced ${synced} bond price point${synced !== 1 ? "s" : ""}`
      : "Bond prices are already up to date";

  if (errors.length > 0) {
    toastError("Could not sync some bond prices", errors.join(", "), toastId);
    if (warnings && warnings.length > 0) {
      toast.warning("Tesouro data freshness warning", {
        description: warnings.join(" · "),
      });
    }
    return;
  }

  if (warnings && warnings.length > 0) {
    // A failed download also syncs nothing, so don't call that up to date.
    if (synced === 0) {
      toast.warning("Bond prices were not updated", {
        id: toastId,
        description: warnings.join(" · "),
      });
      return;
    }
    const hasStaleWarning = warnings.some((warning) => /\bstale\b/i.test(warning));
    toast.warning(
      hasStaleWarning
        ? "Bond prices synced from stale data"
        : "Bond prices synced with warnings",
      {
        id: toastId,
        description: `${warnings.join(" · ")} ${syncedSummary}.`,
      },
    );
    return;
  }

  toast.success(syncedSummary, { id: toastId });
}

/** Triggers a manual sync of Tesouro Direto prices. */
export function SyncTesouroButton() {
  return (
    <SyncButton
      label="Sync Bond Prices"
      pendingLabel="Syncing…"
      failureTitle="Bond price sync failed"
      loadingMessage="Syncing bond prices…"
      run={run}
    />
  );
}
