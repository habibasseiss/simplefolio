"use client";

import { RefreshCwIcon } from "lucide-react";
import { toast } from "sonner";
import { syncAllAction } from "@/actions/sync.actions";
import { SyncButton, toastError } from "@/components/sync-button";
import type { SyncReport } from "@/services/sync";

async function run(toastId?: string | number) {
  const report = await syncAllAction();
  const problems = describeProblems(report);
  const warnings = describeWarnings(report);
  const changes = describeChanges(report);

  if (problems.length > 0) {
    const summary = changes || "Everything else is already up to date";
    toastError(
      "Sync completed with errors",
      `${problems.join(" · ")}. ${summary}.`,
      toastId,
    );
    if (warnings.length > 0) {
      toast.warning("Sync warnings", {
        description: warnings.join(" · "),
      });
    }
  } else if (warnings.length > 0) {
    const summary = changes || "Everything else is already up to date";
    toast.warning("Sync completed with warnings", {
      id: toastId,
      description: `${warnings.join(" · ")}. ${summary}.`,
    });
  } else {
    toast.success(changes || "Everything is already up to date", {
      id: toastId,
    });
  }
}

function describeWarnings(report: SyncReport): string[] {
  const warnings: string[] = [];
  const { dividends, prices } = report;
  if (!("error" in dividends) && dividends.warnings?.length) {
    const symbols = dividends.warnings.map(({ symbol }) => symbol).join(", ");
    warnings.push(`Dividends: skipped unverified historical payouts for ${symbols}`);
  }
  if (!("error" in prices) && prices.warnings?.length) {
    warnings.push(...prices.warnings);
  }
  return warnings;
}

function describeProblems(report: SyncReport): string[] {
  const { dividends, prices, ptaxSync, ptaxBackfill } = report;
  const problems: string[] = [];

  if ("error" in dividends) {
    problems.push(`Dividends: ${dividends.error}`);
  } else if (dividends.errors.length > 0) {
    const symbols = dividends.errors.map(({ symbol }) => symbol).join(", ");
    problems.push(`Dividends: could not import ${symbols}`);
  }
  if ("error" in prices) {
    problems.push(`Prices: ${prices.error}`);
  } else if (prices.errors.length > 0) {
    problems.push(`Prices: could not fetch ${prices.errors.join(", ")}`);
  }
  if ("error" in ptaxSync) {
    problems.push(`PTAX: ${ptaxSync.error}`);
  } else if (ptaxSync.errors.length > 0) {
    problems.push(`PTAX: ${ptaxSync.errors.join(", ")}`);
  }
  if ("error" in ptaxBackfill) {
    problems.push(`PTAX snapshots: ${ptaxBackfill.error}`);
  }
  return problems;
}

function describeChanges(report: SyncReport): string {
  const { dividends, prices, ptaxSync, ptaxBackfill } = report;
  const changes: [count: number, label: string][] = [
    ["error" in dividends ? 0 : dividends.inserted, "new dividend(s)"],
    ["error" in prices ? 0 : prices.synced, "price point(s)"],
    ["error" in ptaxSync ? 0 : ptaxSync.synced, "PTAX rate(s)"],
    [
      "error" in ptaxBackfill ? 0 : ptaxBackfill.updated,
      "snapshot(s) backfilled",
    ],
  ];
  return changes
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(", ");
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
