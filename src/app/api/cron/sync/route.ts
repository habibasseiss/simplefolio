import { createHash, timingSafeEqual } from "node:crypto";
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserId } from "@/data/user";
import { getCronSecret } from "@/lib/env";
import { applyPersonalizedSecurityHeaders } from "@/lib/security-headers";
import { analyzeSyncReport, syncAll } from "@/services/sync";

/**
 * Scheduled synchronization endpoint.
 *
 * Ingress validation (service-binding-only in Cloudflare Workers, direct
 * loopback in local Node) is enforced once on the original incoming request in
 * `src/proxy.ts` BEFORE OpenNext's edge converter and Next.js `base-server.js`
 * rewrite the host/URL and inject `x-forwarded-*` headers. This handler checks
 * the Bearer secret in constant time.
 */
export async function POST(request: NextRequest) {
  // Internal callers still need the Bearer secret.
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
