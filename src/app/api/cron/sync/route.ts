import { createHash, timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserId } from "@/data/user";
import { getCronSecret, isMaintenanceMode } from "@/lib/env";
import {
  applyPersonalizedSecurityHeaders,
  maintenanceErrorResponse,
} from "@/lib/maintenance";
import { analyzeSyncReport, syncAll } from "@/services/sync";

/**
 * Scheduled synchronization endpoint.
 *
 * Ingress validation (service-binding-only in Cloudflare Workers, direct
 * loopback in local Node) is enforced once on the original incoming request in
 * `src/proxy.ts` BEFORE OpenNext's edge converter and Next.js `base-server.js`
 * rewrite the host/URL and inject `x-forwarded-*` headers. This handler retains
 * the maintenance write-freeze check and constant-time Bearer secret check.
 */
export async function POST(request: NextRequest) {
  // 1. Respect temporary maintenance write-freeze window.
  if (isMaintenanceMode()) {
    return maintenanceErrorResponse();
  }

  // 2. Preserve constant-time Bearer secret check for internal callers.
  const secret = getCronSecret();
  if (!isAuthorized(request.headers.get("authorization"), secret)) {
    return applyPersonalizedSecurityHeaders(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
  }

  const startedAt = Date.now();
  const report = await syncAll(getCurrentUserId());
  revalidatePath("/", "layout");

  const durationMs = Math.max(0, Date.now() - startedAt);
  const summary = analyzeSyncReport(report, secret ? [secret] : []);
  const logPayload = JSON.stringify({
    event: "cron.sync.completed",
    status: summary.status,
    durationMs,
    counts: summary.counts,
    failedSteps: summary.failedSteps,
    partialSteps: summary.partialSteps,
    warningSteps: summary.warningSteps,
    failures: summary.failures,
    warnings: summary.warnings,
  });

  if (summary.status === "failed" || summary.status === "partial") {
    console.error("[cron-sync]", logPayload);
  } else if (summary.status === "warning") {
    console.warn("[cron-sync]", logPayload);
  } else {
    console.log("[cron-sync]", logPayload);
  }

  const response = NextResponse.json(report);
  applyPersonalizedSecurityHeaders(response);
  response.headers.set("X-Sync-Status", summary.status);
  return response;
}

/** Without a configured secret, nobody is authorized. */
function isAuthorized(header: string | null, secret: string | null): boolean {
  if (!secret || !header) return false;
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

/** `timingSafeEqual` needs inputs of equal length. */
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}
