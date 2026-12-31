"use client";

import { RefreshCwIcon } from "lucide-react";
import { toast } from "sonner";
import { syncAllAction } from "@/actions/sync.actions";
import { SyncButton, toastError } from "@/components/sync-button";
import { summarizeSyncReport } from "@/services/sync/report";

async function run(toastId?: string | number) {
  const { status, briefIssues, counts } = summarizeSyncReport(
    await syncAllAction(),
  );
  const changes = [
    [counts.dividendsInserted, "new dividend(s)"],
    [counts.pricesSynced, "price point(s)"],
    [counts.ptaxSynced, "PTAX rate(s)"],
    [counts.snapshotsUpdated, "snapshot(s) backfilled"],
  ] as const;
  const changed = changes
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(", ");
  const issues = briefIssues.join(" · ").replace(/\.$/, "");
  const description = `${issues}. ${changed || "Everything else is already up to date"}.`;

  switch (status) {
    case "error":
      toastError("Sync completed with errors", description, toastId);
      break;
    case "warning":
      toast.warning("Sync completed with warnings", { id: toastId, description });
      break;
    case "ok":
      toast.success(changed || "Everything is already up to date", { id: toastId });
      break;
  }
}

export function SyncAllButton() {
  return (
    <SyncButton
      label="Sync All"
      pendingLabel="Syncing…"
      failureTitle="Sync failed"
      loadingMessage="Syncing data…"
      icon={(isPending) => (
        <RefreshCwIcon className={isPending ? "animate-spin" : ""} />
      )}
      run={run}
    />
  );
}
