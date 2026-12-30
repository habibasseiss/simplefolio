"use client";

import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import { importAllDividendsAction } from "@/actions/sync.actions";
import { SyncButton, toastImportedDividends } from "@/components/sync-button";

async function run() {
  const {
    inserted,
    skipped,
    errors,
    warnings = [],
  } = await importAllDividendsAction();
  if (inserted > 0 || (errors.length === 0 && warnings.length === 0)) {
    toastImportedDividends(inserted, skipped);
  }
  if (warnings.length > 0) {
    const affected = warnings.map(({ symbol }) => symbol).join(", ");
    toast.warning(`Skipped unverified historical dividends for: ${affected}`, {
      description: [...new Set(warnings.map(({ warning }) => warning))].join(
        " ",
      ),
    });
  }
  if (errors.length > 0) {
    const failed = errors.map(({ symbol }) => symbol).join(", ");
    toast.warning(`Could not import dividends for: ${failed}`, {
      description: [...new Set(errors.map(({ error }) => error))].join(" "),
    });
  }
}

export function ImportAllDividendsButton() {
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
