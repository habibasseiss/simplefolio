import { isCronInternalOnly } from "./env";

export const INTERNAL_CRON_HOSTNAME = "cron.simplefolio.internal";
export const INTERNAL_CRON_ORIGIN = `https://${INTERNAL_CRON_HOSTNAME}`;
export const INTERNAL_CRON_PATH = "/api/cron/sync";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Headers added by Cloudflare's public edge, Cloudflare Access, reverse proxies,
 * or browsers that are ALWAYS disallowed on `/api/cron/*` in every runtime
 * (both Cloudflare Workers service bindings and local Node loopback).
 */
const ALWAYS_FORBIDDEN_INGRESS_HEADERS = [
  "cf-ray",
  "cf-connecting-ip",
  "cf-visitor",
  "cf-ipcountry",
  "cf-ew-via",
  "cf-access-jwt-assertion",
  "cf-access-authenticated-user-email",
  "cf-access-client-id",
  "cf-access-client-secret",
  "forwarded",
  "true-client-ip",
  "x-real-ip",
  "via",
  "origin",
  "referer",
  "sec-fetch-site",
  "sec-fetch-dest",
  "cookie",
] as const;

/**
 * Headers forbidden on Cloudflare Workers service-binding requests
 * (`cron.simplefolio.internal`), where OpenNext runs `src/proxy.ts` on the
 * unmodified incoming Request before Next.js `base-server.js` runs:
 * - `x-forwarded-*`: synthesized by Next.js `base-server.js` on local Node
 *   (`next start`) sockets, so loopback mode validates them strictly instead
 *   of blindly rejecting them.
 * - `sec-fetch-mode`: sent automatically by Node's built-in `fetch` (undici)
 *   on local scripts (browsers always send `origin`, `sec-fetch-site`, and
 *   `sec-fetch-dest`, which remain unconditionally forbidden).
 */
const INTERNAL_ONLY_FORBIDDEN_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "sec-fetch-mode",
] as const;

export type CronIngressValidationResult =
  | { ok: true; hostname: string }
  | { ok: false; reason: string };

export function isCronPath(pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return normalized === "/api/cron" || normalized.startsWith("/api/cron/");
}

/**
 * Parses a strict single `host[:port]` header value into its lowercase hostname
 * (brackets stripped for IPv6), or returns `null` if malformed/multi-valued.
 */
function parseStrictHostHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\s,/@?#\\]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return normalizeHostname(parsed.hostname);
  } catch {
    return null;
  }
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]")
    ? lower.slice(1, -1)
    : lower;
}

/**
 * Validates that an incoming request targeting `/api/cron/*` arrived over the
 * private Worker service binding (or direct local loopback when
 * `CRON_INTERNAL_ONLY` is not enabled), never from public edge ingress or a
 * spoofed host/header.
 *
 * Must be called at the outer `src/proxy.ts` boundary while the incoming request
 * authority is still intact, before OpenNext's edge converter rewrites it.
 */
export function validateInternalCronRequest(
  request: Pick<Request, "url" | "headers">,
): CronIngressValidationResult {
  for (const header of ALWAYS_FORBIDDEN_INGRESS_HEADERS) {
    if (request.headers.has(header)) {
      return { ok: false, reason: `disallowed ingress header: ${header}` };
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return { ok: false, reason: "invalid request URL" };
  }

  const urlHostname = normalizeHostname(parsedUrl.hostname);
  const internalOnly = isCronInternalOnly();
  let isLoopback = false;

  if (urlHostname === INTERNAL_CRON_HOSTNAME) {
    if (parsedUrl.protocol !== "https:") {
      return { ok: false, reason: "internal cron host requires https scheme" };
    }
  } else if (!internalOnly && LOOPBACK_HOSTNAMES.has(urlHostname)) {
    // Direct local loopback in Node dev / `next start` when CRON_INTERNAL_ONLY is off.
    isLoopback = true;
  } else {
    return {
      ok: false,
      reason: internalOnly
        ? "non-internal hostname rejected (CRON_INTERNAL_ONLY)"
        : "public hostname rejected for cron route",
    };
  }

  const hostHeader = request.headers.get("host");
  if (hostHeader !== null) {
    const parsedHost = parseStrictHostHeader(hostHeader);
    if (parsedHost === null) {
      return { ok: false, reason: "malformed host header" };
    }
    if (isLoopback) {
      if (!LOOPBACK_HOSTNAMES.has(parsedHost)) {
        return { ok: false, reason: "host header is not a loopback authority" };
      }
    } else if (parsedHost !== urlHostname) {
      return { ok: false, reason: "host header does not match internal authority" };
    }
  }

  if (!isLoopback) {
    // Service-binding requests in workerd never carry x-forwarded-* or sec-fetch-* headers at `src/proxy.ts`.
    for (const header of INTERNAL_ONLY_FORBIDDEN_HEADERS) {
      if (request.headers.has(header)) {
        return { ok: false, reason: `disallowed ingress header: ${header}` };
      }
    }
    return { ok: true, hostname: urlHostname };
  }

  // Local Node (`next start`) synthesizes `x-forwarded-*` from the local socket
  // before running `src/proxy.ts`. Validate each header strictly so only a
  // direct loopback socket (never a reverse proxy or public client) can pass.
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor !== null) {
    const normalizedIp = forwardedFor.trim().toLowerCase();
    if (!LOOPBACK_IPS.has(normalizedIp)) {
      return { ok: false, reason: "non-loopback x-forwarded-for rejected" };
    }
  }

  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost !== null) {
    const parsedForwardedHost = parseStrictHostHeader(forwardedHost);
    if (
      parsedForwardedHost === null ||
      !LOOPBACK_HOSTNAMES.has(parsedForwardedHost)
    ) {
      return { ok: false, reason: "non-loopback x-forwarded-host rejected" };
    }
  }

  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto !== null) {
    const expectedProto = parsedUrl.protocol.slice(0, -1).toLowerCase();
    if (forwardedProto.trim().toLowerCase() !== expectedProto) {
      return { ok: false, reason: "mismatched x-forwarded-proto rejected" };
    }
  }

  const forwardedPort = request.headers.get("x-forwarded-port");
  if (forwardedPort !== null) {
    if (!/^\d{1,5}$/.test(forwardedPort.trim())) {
      return { ok: false, reason: "malformed x-forwarded-port rejected" };
    }
  }

  return { ok: true, hostname: urlHostname };
}
