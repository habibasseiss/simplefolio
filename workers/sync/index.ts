import {
  INTERNAL_CRON_ORIGIN,
  INTERNAL_CRON_PATH,
} from "../../src/lib/cron-ingress";
import type { SyncReport } from "../../src/services/sync";
import {
  analyzeSyncReport,
  sanitizeSyncMessage,
  syncReportSchema,
  type SyncReportSummary,
} from "../../src/services/sync/report";

export interface SyncWorkerEnv {
  /** Private Worker-to-Worker service binding to the `simplefolio` OpenNext app. */
  APP: Fetcher;
  /** Shared secret stored via `wrangler secret put CRON_SECRET` in both Workers. */
  CRON_SECRET?: string;
}

export interface ScheduledSyncErrorOptions {
  status: "partial" | "failed";
  httpStatus?: number;
  durationMs: number;
  report?: SyncReport;
  summary?: SyncReportSummary;
  cause?: unknown;
}

export class ScheduledSyncError extends Error {
  readonly status: "partial" | "failed";
  readonly httpStatus?: number;
  readonly durationMs: number;
  readonly report?: SyncReport;
  readonly summary?: SyncReportSummary;

  constructor(message: string, options: ScheduledSyncErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ScheduledSyncError";
    this.status = options.status;
    this.httpStatus = options.httpStatus;
    this.durationMs = options.durationMs;
    this.report = options.report;
    this.summary = options.summary;
  }
}

/**
 * Invokes `POST /api/cron/sync` through the private `APP` service binding with
 * Bearer authentication, validates the `SyncReport`, records structured counts
 * and duration, and throws `ScheduledSyncError` on HTTP, parse, partial, or
 * total failures so Cloudflare Cron Trigger observability & alerts fire.
 */
export async function runScheduledSync(
  app: Fetcher,
  secret: string,
): Promise<SyncReport> {
  const startedAt = Date.now();
  const normalizedSecret = secret?.trim() ?? "";
  if (normalizedSecret.length === 0) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    console.error(
      "[sync-worker]",
      JSON.stringify({
        event: "sync.failed",
        status: "failed",
        durationMs,
        failure: "CRON_SECRET is not configured",
      }),
    );
    throw new ScheduledSyncError("CRON_SECRET is not configured", {
      status: "failed",
      durationMs,
    });
  }

  const secretsToRedact = [secret, normalizedSecret];
  const request = new Request(`${INTERNAL_CRON_ORIGIN}${INTERNAL_CRON_PATH}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      accept: "application/json",
    },
  });

  let response: Response;
  try {
    response = await app.fetch(request);
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const reason = sanitizeSyncMessage(
      error instanceof Error ? error.message : String(error),
      secretsToRedact,
    );
    console.error(
      "[sync-worker]",
      JSON.stringify({
        event: "sync.failed",
        status: "failed",
        durationMs,
        failure: `Service binding request failed: ${reason}`,
      }),
    );
    throw new ScheduledSyncError(`Scheduled sync request failed: ${reason}`, {
      status: "failed",
      durationMs,
    });
  }

  const durationMs = Math.max(0, Date.now() - startedAt);

  if (!response.ok) {
    let bodySnippet = "";
    try {
      const rawText = await response.text();
      if (rawText.trim().length > 0) {
        bodySnippet = `: ${sanitizeSyncMessage(rawText, secretsToRedact)}`;
      }
    } catch {
      // Ignore secondary body read error; HTTP status already indicates failure.
    }
    const message = `Scheduled sync returned HTTP ${response.status}${bodySnippet}`;
    console.error(
      "[sync-worker]",
      JSON.stringify({
        event: "sync.failed",
        status: "failed",
        httpStatus: response.status,
        durationMs,
        failure: message,
      }),
    );
    throw new ScheduledSyncError(message, {
      status: "failed",
      httpStatus: response.status,
      durationMs,
    });
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch (error) {
    const reason = sanitizeSyncMessage(
      error instanceof Error ? error.message : String(error),
      secretsToRedact,
    );
    const message = `Scheduled sync returned invalid JSON (HTTP ${response.status}): ${reason}`;
    console.error(
      "[sync-worker]",
      JSON.stringify({
        event: "sync.failed",
        status: "failed",
        httpStatus: response.status,
        durationMs,
        failure: message,
      }),
    );
    throw new ScheduledSyncError(message, {
      status: "failed",
      httpStatus: response.status,
      durationMs,
    });
  }

  const parsed = syncReportSchema.safeParse(rawJson);
  if (!parsed.success) {
    const issue = sanitizeSyncMessage(
      parsed.error.issues[0]?.message ?? "unexpected payload shape",
      secretsToRedact,
    );
    const message = `Scheduled sync returned unexpected report shape (HTTP ${response.status}): ${issue}`;
    console.error(
      "[sync-worker]",
      JSON.stringify({
        event: "sync.failed",
        status: "failed",
        httpStatus: response.status,
        durationMs,
        failure: message,
      }),
    );
    throw new ScheduledSyncError(message, {
      status: "failed",
      httpStatus: response.status,
      durationMs,
    });
  }

  const report: SyncReport = parsed.data;
  const summary = analyzeSyncReport(report, secretsToRedact);
  const logPayload = JSON.stringify({
    event: summary.hasErrors ? "sync.failed" : "sync.completed",
    status: summary.status,
    httpStatus: response.status,
    durationMs,
    counts: summary.counts,
    failedSteps: summary.failedSteps,
    partialSteps: summary.partialSteps,
    warningSteps: summary.warningSteps,
    failures: summary.failures,
    warnings: summary.warnings,
  });

  if (summary.status === "failed" || summary.status === "partial") {
    console.error("[sync-worker]", logPayload);
    const details =
      summary.failures.length > 0
        ? summary.failures.join("; ")
        : "one or more sync steps reported errors";
    throw new ScheduledSyncError(
      `Scheduled sync ${summary.status}: ${details}`,
      {
        status: summary.status,
        httpStatus: response.status,
        durationMs,
        report,
        summary,
      },
    );
  }

  if (summary.status === "warning") {
    console.warn("[sync-worker]", logPayload);
  } else {
    console.log("[sync-worker]", logPayload);
  }

  return report;
}

/**
 * Private scheduled Cloudflare Worker that triggers Simplefolio's daily sync
 * over a Worker-to-Worker service binding (`APP`).
 *
 * Intentionally exposes NO public HTTP endpoint (`workers_dev: false`,
 * `preview_urls: false`, and no `fetch` handler).
 */
const worker: ExportedHandler<SyncWorkerEnv> = {
  async scheduled(_controller, env) {
    await runScheduledSync(env.APP, env.CRON_SECRET ?? "");
  },
};

export default worker;
