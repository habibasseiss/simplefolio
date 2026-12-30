"use client";

import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import { importDividendsAction } from "@/actions/sync.actions";
import { SyncButton, toastImportedDividends } from "@/components/sync-button";

export function ImportDividendsButton({ symbol }: { symbol: string }) {
  async function run() {
    const { inserted, skipped, warning, error } =
      await importDividendsAction(symbol);
    if (error) {
      toast.error(error);
    } else if (inserted > 0 || !warning) {
      toastImportedDividends(inserted, skipped);
    }
    if (warning) toast.warning(warning);
  }

  return (
    <SyncButton
      label="Get Dividends"
      pendingLabel="Importing…"
      failureTitle="Dividend import failed"
      icon={() => <DownloadIcon />}
      run={run}
    />
  );
}
