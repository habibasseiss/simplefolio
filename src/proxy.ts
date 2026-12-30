import { type NextRequest, NextResponse } from "next/server";
import { isCronPath, validateInternalCronRequest } from "@/lib/cron-ingress";
import { isMaintenanceMode } from "@/lib/env";
import {
  applyPersonalizedSecurityHeaders,
  isMutatingMethod,
  maintenanceErrorResponse,
} from "@/lib/maintenance";

/**
 * Next.js 16 Proxy boundary enforcing:
 * 1. Public-ingress denial for `/api/cron/*` (only private service-binding
 *    requests pass; public requests are denied with 403 even with a valid Bearer).
 * 2. Temporary read-only maintenance mode (`MAINTENANCE_MODE=true`), denying all
 *    mutating HTTP methods (including Server Action POSTs) with 503 while
 *    allowing authenticated reads.
 * 3. No-shared-caching and security headers on every personalized response.
 */
export function proxy(request: NextRequest): NextResponse {
  if (isCronPath(request.nextUrl.pathname)) {
    const ingress = validateInternalCronRequest(request);
    if (!ingress.ok) {
      return applyPersonalizedSecurityHeaders(
        NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      );
    }
  }

  if (isMaintenanceMode() && isMutatingMethod(request.method)) {
    return maintenanceErrorResponse();
  }

  return applyPersonalizedSecurityHeaders(NextResponse.next());
}

export const config = {
  matcher: [
    /*
     * Run on all application pages, Server Action POSTs, and API routes,
     * skipping only immutable Next.js static assets and public metadata files.
     */
    "/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml).*)",
  ],
};
