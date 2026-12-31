import { NextResponse } from "next/server";
import { applyPersonalizedSecurityHeaders } from "@/lib/security-headers";

/**
 * Next.js 16 Proxy: no shared caching, and security headers, on every
 * personalized response.
 */
export function proxy(): NextResponse {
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
