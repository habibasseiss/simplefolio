"use client";

import { toast } from "sonner";
import { syncBondPricesAction } from "@/actions/sync.actions";
import { SyncButton, toastError } from "@/components/sync-button";

async function run(toastId?: string | number) {
  const { synced, errors } = await syncBondPricesAction();
  if (errors.length > 0) {
    toastError("Could not sync some bond prices", errors.join(", "), toastId);
    return;
  }
  toast.success(
    synced > 0
      ? `Synced ${synced} bond price point${synced !== 1 ? "s" : ""}`
      : "Bond prices are already up to date",
    { id: toastId },
  );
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
