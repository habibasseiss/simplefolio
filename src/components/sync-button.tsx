"use client";

import { type ReactNode, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

const ERROR_TOAST_MS = 12_000;

interface SyncButtonProps {
  label: string;
  pendingLabel: string;
  /** Title of the toast shown when `run` throws. */
  failureTitle: string;
  /** Shows a loading toast, which the toasts of `run` replace through its id. */
  loadingMessage?: string;
  icon?: (isPending: boolean) => ReactNode;
  /** Calls the server action and reports its result. */
  run: (toastId: string | number | undefined) => Promise<void>;
}

/** Shared behaviour of the buttons that import or refresh data. */
export function SyncButton({
  label,
  pendingLabel,
  failureTitle,
  loadingMessage,
  icon,
  run,
}: SyncButtonProps) {
  const [isPending, startTransition] = useTransition();

  function handleClick() {
    startTransition(async () => {
      const toastId = loadingMessage && toast.loading(loadingMessage);
      try {
        await run(toastId);
      } catch (error) {
        toastError(
          failureTitle,
          error instanceof Error ? error.message : String(error),
          toastId,
        );
      }
    });
  }

  return (
    <Button variant="outline" onClick={handleClick} disabled={isPending}>
      {icon?.(isPending)}
      {isPending ? pendingLabel : label}
    </Button>
  );
}

/** Error details need more reading time than the default toast allows. */
export function toastError(
  title: string,
  description: string,
  id?: string | number,
) {
  toast.error(title, { id, description, duration: ERROR_TOAST_MS });
}

export function toastImportedDividends(inserted: number, skipped: number) {
  if (inserted === 0) {
    toast.info("No new dividends found");
    return;
  }
  toast.success(
    `Imported ${inserted} dividend transaction${inserted !== 1 ? "s" : ""}` +
      (skipped > 0 ? ` (${skipped} skipped)` : ""),
  );
}
