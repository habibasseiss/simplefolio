import { runWithD1 } from "@/data/db";
import { getCurrentUserId } from "@/data/user";
import { syncAll, syncBondQuotes } from "./index";
import { summarizeSyncReport } from "./report";

const LOG = { ok: "log", warning: "warn", error: "error" } as const;

/** The schedule that only syncs bond quotes; any other runs the full sync. */
export const TESOURO_CRON = "15 12,14,16,18,20,22 * * MON-FRI";

/**
 * The Cron Triggers' sync. It runs outside an HTTP request, where OpenNext has
 * no Cloudflare context, so the D1 binding is passed down from `env`.
 *
 * Throws if anything failed, so Cloudflare records the invocation as an error.
 */
export async function runScheduledSync(
  env: CloudflareEnv,
  cron?: string,
): Promise<void> {
  const startedAt = Date.now();
  const sync = cron === TESOURO_CRON ? syncBondQuotes : syncAll;
  const report = await runWithD1(env.DB, () => sync(getCurrentUserId()));
  const { status, counts, issues } = summarizeSyncReport(report);
  console[LOG[status]](
    "[cron-sync]",
    JSON.stringify({
      event: "cron.sync.completed",
      status,
      durationMs: Date.now() - startedAt,
      counts,
      issues,
    }),
  );
  if (status === "error") {
    throw new Error(`Scheduled sync failed: ${issues.join("; ")}`);
  }
}
