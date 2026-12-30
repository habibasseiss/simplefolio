import { NextResponse } from "next/server";
import { isMaintenanceMode } from "@/lib/env";

export const MAINTENANCE_MODE_MESSAGE =
  "Simplefolio is temporarily in read-only maintenance mode. Please try again later.";

export const PERSONALIZED_NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  Pragma: "no-cache",
  Vary: "Cookie, CF-Access-Jwt-Assertion, CF-Access-Client-Id, Authorization",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const SAFE_READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class MaintenanceModeError extends Error {
  constructor(message: string = MAINTENANCE_MODE_MESSAGE) {
    super(message);
    this.name = "MaintenanceModeError";
  }
}

/** Any HTTP method outside GET/HEAD/OPTIONS is treated as mutating (including Server Action POSTs). */
export function isMutatingMethod(method: string): boolean {
  return !SAFE_READ_METHODS.has(method.toUpperCase());
}

/** Defense-in-depth guard for mutating Server Actions that throw on failure. */
export function assertWritable(): void {
  if (isMaintenanceMode()) {
    throw new MaintenanceModeError();
  }
}

/** Returns an `ActionResult` error object when maintenance mode is active, or `null` when writable. */
export function maintenanceActionError(): { error: string } | null {
  return isMaintenanceMode() ? { error: MAINTENANCE_MODE_MESSAGE } : null;
}

/** Applies no-shared-caching and security headers to a response in place. */
export function applyPersonalizedSecurityHeaders(response: NextResponse): NextResponse {
  for (const [key, value] of Object.entries(PERSONALIZED_NO_STORE_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}

/** Standard 503 response for denied mutating requests during maintenance mode. */
export function maintenanceErrorResponse(): NextResponse {
  const response = NextResponse.json(
    { error: MAINTENANCE_MODE_MESSAGE },
    {
      status: 503,
      headers: {
        ...PERSONALIZED_NO_STORE_HEADERS,
        "Retry-After": "300",
        "X-Maintenance-Mode": "active",
      },
    },
  );
  return response;
}
