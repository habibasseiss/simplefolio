"use client";

import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import { importDividendsAction } from "@/actions/sync.actions";
import { SyncButton, toastImportedDividends } from "@/components/sync-button";

export function ImportDividendsButton({ symbol }: { symbol: string }) {
  async function run() {
    const { inserted, skipped, error } = await importDividendsAction(symbol);
    if (error) toast.error(error);
    else toastImportedDividends(inserted, skipped);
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
