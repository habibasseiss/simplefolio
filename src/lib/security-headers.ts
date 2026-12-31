import type { NextResponse } from "next/server";

const PERSONALIZED_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  Pragma: "no-cache",
  Vary: "Cookie, CF-Access-Jwt-Assertion, CF-Access-Client-Id, Authorization",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

/** Applies no-shared-caching and security headers to a response in place. */
export function applyPersonalizedSecurityHeaders(response: NextResponse): NextResponse {
  for (const [key, value] of Object.entries(PERSONALIZED_NO_STORE_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}
