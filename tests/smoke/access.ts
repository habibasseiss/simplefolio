import { pathToFileURL } from "node:url";
import { sanitizeSyncMessage } from "../../src/services/sync/report";
import { runScheduledSync, ScheduledSyncError } from "../../workers/sync";

export type SmokeIdentity =
  | "anonymous"
  | "public-cron"
  | "agent"
  | "owner"
  | "alternate-domain"
  | "internal-cron";

export type SmokeCheckStatus = "pass" | "fail" | "skip";

export interface AccessSmokeCheckResult {
  name: string;
  identity: SmokeIdentity;
  status: SmokeCheckStatus;
  httpStatus?: number;
  detail: string;
}

export interface AccessSmokeReport {
  ok: boolean;
  baseUrl: string;
  checkedAt: string;
  counts: {
    pass: number;
    fail: number;
    skip: number;
  };
  checks: AccessSmokeCheckResult[];
}

export interface AccessSmokeOptions {
  /** Base origin of the Access-protected deployment (HTTPS required unless loopback + allowInsecureLocal). */
  baseUrl: string;
  /** Permits `http://localhost` / `http://127.0.0.1` / `http://[::1]` for local synthetic tests ONLY. */
  allowInsecureLocal?: boolean;
  agentClientId?: string;
  agentClientSecret?: string;
  /** Full Cookie header value for owner session, e.g. `CF_Authorization=<jwt>`. */
  ownerCookie?: string;
  /** Additional owner headers (for isolated local synthetic harnesses). */
  ownerHeaders?: Record<string, string>;
  /** Shared `CRON_SECRET` used to verify public cron is denied even with Bearer, and internal binding succeeds. */
  cronSecret?: string;
  /** Optional `workers.dev` or preview URLs to verify disabled. */
  alternateUrls?: readonly string[];
  /** How long an alternate URL may take before its check fails (default 10s). */
  alternateTimeoutMs?: number;
  /** When true, also verifies that mutating Server Action POSTs return 503 during maintenance mode. */
  expectMaintenance?: boolean;
  /** When true, fails if agent/owner/cron credentials are omitted instead of skipping. */
  requireAllIdentities?: boolean;
  /** Optional Worker `Fetcher` for in-process / Miniflare verification of `runScheduledSync`. */
  internalAppFetcher?: Fetcher;
  /** When true, fails if `internalAppFetcher` is not provided. */
  requireInternalCheck?: boolean;
  fetchImpl?: typeof fetch;
}

/** Errors that show nothing is listening. Timeouts and resets prove nothing. */
const UNREACHABLE_ERROR_CODES = new Set(["ENOTFOUND", "ECONNREFUSED"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const PORTFOLIO_JSON_LEAK_PATTERNS = [
  /"holdings"\s*:/,
  /"totals"\s*:/,
  /"unrealizedProfit"\s*:/,
  /"dividendsByYear"\s*:/,
  /"assetResults"\s*:/,
];

const PORTFOLIO_HTML_LEAK_PATTERNS = [
  /data-testid="portfolio/i,
  /Unrealized Profit/i,
  /Net Dividends/i,
  /Time-weighted return/i,
  /Sync All/i,
];

export function redactSmokeText(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  const nonEmpty = secrets.filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  return sanitizeSyncMessage(text, nonEmpty);
}

/**
 * Validates the target URL before sending any credentials:
 * - Remote hosts MUST use `https:`.
 * - Plaintext `http:` is only allowed for loopback hosts when `allowInsecureLocal` is true.
 * - Rejects embedded credentials in URLs.
 */
export function validateSmokeBaseUrl(
  rawUrl: string,
  allowInsecureLocal = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid smoke target URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Smoke target URL must not embed credentials");
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (
    parsed.protocol === "http:" &&
    allowInsecureLocal &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return parsed;
  }
  throw new Error(
    `Refusing to send Access credentials to non-HTTPS target (${parsed.origin}); pass --allow-local-http only for loopback synthetic tests`,
  );
}

function isAccessLoginLocation(location: string | null): boolean {
  if (!location) return false;
  const trimmed = location.trim();
  if (trimmed.startsWith("/cdn-cgi/access/")) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname.endsWith(".cloudflareaccess.com") ||
        parsed.pathname.startsWith("/cdn-cgi/access/"))
    );
  } catch {
    return false;
  }
}

function isAppGeneratedResponse(response: Response): boolean {
  return (
    response.headers.has("x-maintenance-mode") ||
    response.headers.has("x-powered-by") ||
    response.headers.has("x-nextjs-cache") ||
    response.headers.has("x-nextjs-prerender") ||
    response.headers.has("x-middleware-next")
  );
}

/**
 * Verifies positive evidence that Cloudflare Access blocked the request:
 * - An Access redirect (302/303/307/308) to `https://*.cloudflareaccess.com/...`
 *   or `/cdn-cgi/access/...`, OR
 * - An HTTP 403 with `cf-access-domain` or Access page content. `server` and
 *   `cf-ray` only show that Cloudflare carried the response, and `cf-mitigated`
 *   marks a WAF challenge.
 */
function isAccessBlockedResponse(response: Response, body: string): boolean {
  if (response.status >= 300 && response.status < 400) {
    return isAccessLoginLocation(response.headers.get("location"));
  }
  if (
    response.status !== 403 ||
    response.headers.has("cf-mitigated") ||
    isAppGeneratedResponse(response)
  ) {
    return false;
  }
  return (
    response.headers.has("cf-access-domain") ||
    /cloudflare\s*access|cloudflareaccess\.com|\/cdn-cgi\/access\//i.test(body)
  );
}

/**
 * Cloudflare's own answers for a hostname that serves nothing: error 1042 (no
 * Worker on this `workers.dev` URL) or 1050 (Access default deny).
 */
function isCloudflareDisabledResponse(response: Response, body: string): boolean {
  const fromEdge =
    response.headers.has("cf-ray") ||
    (response.headers.get("server") ?? "").toLowerCase() === "cloudflare";
  if (
    !fromEdge ||
    response.headers.has("cf-mitigated") ||
    isAppGeneratedResponse(response)
  ) {
    return false;
  }
  const code = { 404: "1042", 403: "1050" }[response.status];
  return code !== undefined && new RegExp(`error code:\\s*${code}\\b`, "i").test(body);
}

function isUnreachableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Node's fetch wraps one error, or an AggregateError with one per address.
  const cause: unknown = error.cause;
  const causes: unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
  return (
    causes.length > 0 &&
    causes.every((item) =>
      UNREACHABLE_ERROR_CODES.has((item as { code?: string } | undefined)?.code ?? ""),
    )
  );
}

/**
 * Verifies that public `/api/cron/*` was denied at the edge (Access redirect or
 * WAF/Access 403) or at the Worker proxy boundary (`403 Forbidden`). Never
 * accepts 401 (which would mean ingress passed), 404, 405, or 503.
 */
function isPublicCronDeniedResponse(response: Response, body: string): boolean {
  if (isAccessBlockedResponse(response, body)) {
    return true;
  }
  return response.status === 403;
}

function hasNoSharedCaching(response: Response): { ok: boolean; detail: string } {
  const cc = (response.headers.get("cache-control") ?? "").toLowerCase();
  const cdnCc = (
    response.headers.get("cdn-cache-control") ??
    response.headers.get("cloudflare-cdn-cache-control") ??
    ""
  ).toLowerCase();

  const missing: string[] = [];
  if (!cc.includes("no-store")) missing.push("Cache-Control missing no-store");
  if (!cc.includes("private")) missing.push("Cache-Control missing private");
  if (!cdnCc.includes("no-store")) {
    missing.push("CDN-Cache-Control / Cloudflare-CDN-Cache-Control missing no-store");
  }

  return missing.length === 0
    ? { ok: true, detail: "no-shared-caching headers verified" }
    : { ok: false, detail: missing.join("; ") };
}

function containsLeak(body: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(body));
}

function normalizeOwnerCookie(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.includes("=") ? trimmed : `CF_Authorization=${trimmed}`;
}

export async function runAccessSmoke(
  options: AccessSmokeOptions,
): Promise<AccessSmokeReport> {
  const base = validateSmokeBaseUrl(options.baseUrl, options.allowInsecureLocal);
  const origin = base.origin;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const checks: AccessSmokeCheckResult[] = [];
  const requireAll = options.requireAllIdentities ?? false;

  const secrets: (string | undefined)[] = [
    options.agentClientId,
    options.agentClientSecret,
    options.ownerCookie,
    options.cronSecret,
    ...Object.values(options.ownerHeaders ?? {}),
  ];

  async function requestPath(
    path: string,
    init: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<{ response: Response; body: string }> {
    const target = new URL(path, `${origin}/`);
    // Guard against path-relative host confusion so credentials only ever hit `origin`.
    if (target.origin !== origin) {
      throw new Error(`Refusing cross-origin request to ${target.origin}`);
    }
    const response = await fetchFn(target.toString(), {
      method: init.method ?? "GET",
      headers: init.headers,
      // CRITICAL: Never follow redirects automatically so Access/Bearer/Cookie
      // headers are never forwarded to a redirect target.
      redirect: "manual",
    });
    const body = await response.text();
    return { response, body };
  }

  async function record(
    name: string,
    identity: SmokeIdentity,
    fn: () => Promise<{ ok: boolean; httpStatus?: number; detail: string }>,
  ) {
    try {
      const outcome = await fn();
      checks.push({
        name,
        identity,
        status: outcome.ok ? "pass" : "fail",
        httpStatus: outcome.httpStatus,
        detail: redactSmokeText(outcome.detail, secrets),
      });
    } catch (error) {
      checks.push({
        name,
        identity,
        status: "fail",
        detail: redactSmokeText(
          error instanceof Error ? error.message : String(error),
          secrets,
        ),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Anonymous identity — must receive NO portfolio HTML, JSON, or CSV payload
  // ---------------------------------------------------------------------------
  await record("anonymous GET /dashboard blocked with no portfolio payload", "anonymous", async () => {
    const { response, body } = await requestPath("/dashboard");
    const blocked = isAccessBlockedResponse(response, body);
    const leaked = containsLeak(body, PORTFOLIO_HTML_LEAK_PATTERNS) || containsLeak(body, PORTFOLIO_JSON_LEAK_PATTERNS);
    return {
      ok: blocked && !leaked,
      httpStatus: response.status,
      detail: blocked && !leaked
        ? `blocked by Access (HTTP ${response.status})`
        : `expected Access redirect or Access 403 without portfolio payload, got HTTP ${response.status} (leaked=${leaked})`,
    };
  });

  for (const agentPath of [
    "/api/agent/portfolio",
    "/api/agent/transactions",
    "/api/agent/tax-report",
  ]) {
    await record(`anonymous GET ${agentPath} blocked`, "anonymous", async () => {
      const { response, body } = await requestPath(agentPath);
      const blocked = isAccessBlockedResponse(response, body);
      const leaked = containsLeak(body, PORTFOLIO_JSON_LEAK_PATTERNS) || /"transactions"\s*:/.test(body);
      return {
        ok: blocked && !leaked,
        httpStatus: response.status,
        detail: blocked && !leaked
          ? `blocked by Access (HTTP ${response.status})`
          : `expected Access redirect or Access 403 without JSON payload, got HTTP ${response.status} (leaked=${leaked})`,
      };
    });
  }

  await record("anonymous GET /api/export/transactions blocked", "anonymous", async () => {
    const { response, body } = await requestPath("/api/export/transactions");
    const blocked = isAccessBlockedResponse(response, body);
    const leaked = body.trimStart().startsWith("type,symbol,");
    return {
      ok: blocked && !leaked,
      httpStatus: response.status,
      detail: blocked && !leaked
        ? `blocked by Access (HTTP ${response.status})`
        : `expected Access redirect or Access 403 without CSV payload, got HTTP ${response.status} (leaked=${leaked})`,
    };
  });

  await record("anonymous POST /api/cron/sync blocked", "anonymous", async () => {
    const { response, body } = await requestPath("/api/cron/sync", { method: "POST" });
    const blocked = isPublicCronDeniedResponse(response, body);
    return {
      ok: blocked,
      httpStatus: response.status,
      detail: blocked
        ? `denied (HTTP ${response.status})`
        : `expected Access redirect or 403 denial, got HTTP ${response.status}`,
    };
  });

  // ---------------------------------------------------------------------------
  // 2. Public cron with valid Bearer + spoofed internal headers — MUST be denied
  // ---------------------------------------------------------------------------
  if (options.cronSecret && options.cronSecret.trim().length > 0) {
    await record("public POST /api/cron/sync denied even with valid Bearer", "public-cron", async () => {
      const { response, body } = await requestPath("/api/cron/sync", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.cronSecret}`,
          accept: "application/json",
        },
      });
      const denied = isPublicCronDeniedResponse(response, body);
      return {
        ok: denied,
        httpStatus: response.status,
        detail: denied
          ? `denied on public ingress (HTTP ${response.status})`
          : `SECURITY FAILURE: public cron accepted or returned unexpected HTTP ${response.status}`,
      };
    });

    await record("public POST /api/cron/sync denied with Bearer + spoofed internal headers", "public-cron", async () => {
      const { response, body } = await requestPath("/api/cron/sync", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.cronSecret}`,
          "x-internal-cron": "1",
          "x-service-binding": "simplefolio-sync",
          "x-forwarded-host": "cron.simplefolio.internal",
        },
      });
      const denied = isPublicCronDeniedResponse(response, body);
      return {
        ok: denied,
        httpStatus: response.status,
        detail: denied
          ? `denied spoofed internal request (HTTP ${response.status})`
          : `SECURITY FAILURE: spoofed internal cron returned HTTP ${response.status}`,
      };
    });
  } else {
    checks.push({
      name: "public POST /api/cron/sync denied even with valid Bearer",
      identity: "public-cron",
      status: requireAll ? "fail" : "skip",
      detail: requireAll
        ? "CRON_SECRET is required to verify public cron denial with valid Bearer"
        : "Skipped: CRON_SECRET not provided",
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Agent service token — allowed ONLY on `/api/agent/*`, denied elsewhere
  // ---------------------------------------------------------------------------
  if (options.agentClientId && options.agentClientSecret) {
    const agentHeaders: Record<string, string> = {
      "CF-Access-Client-Id": options.agentClientId,
      "CF-Access-Client-Secret": options.agentClientSecret,
      accept: "application/json",
    };

    await record("agent GET /api/agent/portfolio allowed with no-shared-caching", "agent", async () => {
      const { response, body } = await requestPath("/api/agent/portfolio", {
        headers: agentHeaders,
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const data = JSON.parse(body) as Record<string, unknown>;
      const validShape =
        typeof data.asOf === "string" &&
        typeof data.currency === "string" &&
        typeof data.totals === "object" &&
        Array.isArray(data.accounts) &&
        Array.isArray(data.holdings);
      return {
        ok: validShape && cache.ok,
        httpStatus: response.status,
        detail: validShape && cache.ok
          ? `200 JSON portfolio; ${cache.detail}`
          : `validShape=${validShape}; ${cache.detail}`,
      };
    });

    await record("agent GET /api/agent/transactions allowed with no-shared-caching", "agent", async () => {
      const { response, body } = await requestPath("/api/agent/transactions", {
        headers: agentHeaders,
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const data = JSON.parse(body) as Record<string, unknown>;
      const validShape = Array.isArray(data.transactions);
      return {
        ok: validShape && cache.ok,
        httpStatus: response.status,
        detail: validShape && cache.ok
          ? `200 JSON transactions; ${cache.detail}`
          : `validShape=${validShape}; ${cache.detail}`,
      };
    });

    await record("agent GET /api/agent/tax-report allowed with no-shared-caching", "agent", async () => {
      const { response, body } = await requestPath("/api/agent/tax-report", {
        headers: agentHeaders,
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const data = JSON.parse(body) as Record<string, unknown>;
      const validShape =
        typeof data.baseYear === "number" &&
        typeof data.isComplete === "boolean" &&
        typeof data.totals === "object";
      return {
        ok: validShape && cache.ok,
        httpStatus: response.status,
        detail: validShape && cache.ok
          ? `200 JSON tax report; ${cache.detail}`
          : `validShape=${validShape}; ${cache.detail}`,
      };
    });

    await record("agent GET /dashboard denied (owner-only UI)", "agent", async () => {
      const { response, body } = await requestPath("/dashboard", {
        headers: agentHeaders,
      });
      const blocked = isAccessBlockedResponse(response, body);
      const leaked = containsLeak(body, PORTFOLIO_HTML_LEAK_PATTERNS);
      return {
        ok: blocked && !leaked,
        httpStatus: response.status,
        detail: blocked && !leaked
          ? `denied by Access (HTTP ${response.status})`
          : `SECURITY FAILURE: agent GET /dashboard returned HTTP ${response.status} without Access block evidence (leaked=${leaked})`,
      };
    });

    await record("agent GET /api/export/transactions denied", "agent", async () => {
      const { response, body } = await requestPath("/api/export/transactions", {
        headers: agentHeaders,
      });
      const blocked = isAccessBlockedResponse(response, body);
      const leaked = body.trimStart().startsWith("type,symbol,");
      return {
        ok: blocked && !leaked,
        httpStatus: response.status,
        detail: blocked && !leaked
          ? `denied by Access (HTTP ${response.status})`
          : `SECURITY FAILURE: agent GET /api/export/transactions returned HTTP ${response.status} without Access block evidence (leaked=${leaked})`,
      };
    });

    await record("agent POST Server Action (/accounts/new) denied", "agent", async () => {
      const { response, body } = await requestPath("/accounts/new", {
        method: "POST",
        headers: {
          ...agentHeaders,
          "next-action": "smoke-probe-action",
          "content-type": "text/plain;charset=UTF-8",
        },
      });
      const denied = isAccessBlockedResponse(response, body);
      return {
        ok: denied,
        httpStatus: response.status,
        detail: denied
          ? `denied by Access (HTTP ${response.status})`
          : `SECURITY FAILURE: agent POST to Server Action bypassed Access and returned HTTP ${response.status}`,
      };
    });

    if (options.cronSecret && options.cronSecret.trim().length > 0) {
      await record("agent POST /api/cron/sync denied even with Bearer", "agent", async () => {
        const { response, body } = await requestPath("/api/cron/sync", {
          method: "POST",
          headers: {
            ...agentHeaders,
            authorization: `Bearer ${options.cronSecret}`,
          },
        });
        const denied = isPublicCronDeniedResponse(response, body);
        return {
          ok: denied,
          httpStatus: response.status,
          detail: denied
            ? `denied (HTTP ${response.status})`
            : `SECURITY FAILURE: agent + Bearer reached cron (HTTP ${response.status})`,
        };
      });
    }
  } else {
    checks.push({
      name: "agent identity checks (/api/agent/* allowed, UI/actions/export/cron denied)",
      identity: "agent",
      status: requireAll ? "fail" : "skip",
      detail: requireAll
        ? "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are required"
        : "Skipped: agent service token credentials not provided",
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Owner identity — allowed on UI, export, and `/api/agent/*`
  // ---------------------------------------------------------------------------
  const hasOwnerAuth =
    Boolean(options.ownerCookie?.trim()) ||
    Boolean(options.ownerHeaders && Object.keys(options.ownerHeaders).length > 0);

  if (hasOwnerAuth) {
    const ownerHeaders: Record<string, string> = {
      ...(options.ownerHeaders ?? {}),
      ...(options.ownerCookie?.trim()
        ? { cookie: normalizeOwnerCookie(options.ownerCookie) }
        : {}),
    };

    await record("owner GET /dashboard allowed with no-shared-caching", "owner", async () => {
      const { response, body } = await requestPath("/dashboard", {
        headers: ownerHeaders,
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const isHtml = (response.headers.get("content-type") ?? "").includes("text/html") || body.includes("<html");
      return {
        ok: isHtml && cache.ok,
        httpStatus: response.status,
        detail: isHtml && cache.ok
          ? `200 owner HTML; ${cache.detail}`
          : `isHtml=${isHtml}; ${cache.detail}`,
      };
    });

    await record("owner GET /api/agent/portfolio allowed (owner included in /api/agent/*)", "owner", async () => {
      const { response, body } = await requestPath("/api/agent/portfolio", {
        headers: { ...ownerHeaders, accept: "application/json" },
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const data = JSON.parse(body) as Record<string, unknown>;
      const validShape = typeof data.asOf === "string" && Array.isArray(data.holdings);
      return {
        ok: validShape && cache.ok,
        httpStatus: response.status,
        detail: validShape && cache.ok
          ? `200 owner agent JSON; ${cache.detail}`
          : `validShape=${validShape}; ${cache.detail}`,
      };
    });

    await record("owner GET /api/export/transactions allowed with no-shared-caching", "owner", async () => {
      const { response, body } = await requestPath("/api/export/transactions", {
        headers: ownerHeaders,
      });
      if (response.status !== 200) {
        return { ok: false, httpStatus: response.status, detail: `expected 200, got HTTP ${response.status}` };
      }
      const cache = hasNoSharedCaching(response);
      const isCsv =
        (response.headers.get("content-type") ?? "").includes("text/csv") &&
        body.trimStart().startsWith("type,symbol,");
      return {
        ok: isCsv && cache.ok,
        httpStatus: response.status,
        detail: isCsv && cache.ok
          ? `200 owner CSV export; ${cache.detail}`
          : `isCsv=${isCsv}; ${cache.detail}`,
      };
    });

    if (options.expectMaintenance) {
      await record("owner mutating Server Action POST denied with 503 during maintenance mode", "owner", async () => {
        const { response } = await requestPath("/accounts/new", {
          method: "POST",
          headers: {
            ...ownerHeaders,
            "next-action": "smoke-maintenance-probe",
          },
        });
        const ok =
          response.status === 503 &&
          response.headers.get("x-maintenance-mode") === "active";
        return {
          ok,
          httpStatus: response.status,
          detail: ok
            ? "503 maintenance mode active (reads still allowed)"
            : `expected 503 with X-Maintenance-Mode: active, got HTTP ${response.status}`,
        };
      });
    }
  } else {
    checks.push({
      name: "owner identity checks (/dashboard, /api/agent/portfolio, /api/export/transactions)",
      identity: "owner",
      status: requireAll ? "fail" : "skip",
      detail: requireAll
        ? "OWNER_ACCESS_COOKIE is required"
        : "Skipped: owner Access session cookie not provided",
    });
  }

  // ---------------------------------------------------------------------------
  // 5. Alternate domains (`workers.dev`, preview URLs) — must be disabled
  // ---------------------------------------------------------------------------
  const alternateUrls = (options.alternateUrls ?? [])
    .map((u) => u.trim())
    .filter(Boolean);

  if (alternateUrls.length === 0) {
    checks.push({
      name: "alternate domains disabled (workers.dev / preview URLs)",
      identity: "alternate-domain",
      status: "skip",
      detail:
        "Skipped: no alternate URLs provided (pass --alternate-url or SMOKE_ALTERNATE_URLS to verify workers.dev / preview URLs are disabled)",
    });
  } else {
    // Validate every URL before the first alternate request. Invalid input is
    // not echoed, because it can carry credentials.
    const targets = alternateUrls.map((altUrl) => {
      try {
        return validateSmokeBaseUrl(altUrl, options.allowInsecureLocal);
      } catch {
        return null;
      }
    });

    for (const [index, target] of targets.entries()) {
      if (!target) {
        checks.push({
          name: `alternate URL #${index + 1} is valid`,
          identity: "alternate-domain",
          status: "fail",
          detail: "invalid alternate URL: use a full https:// URL without credentials",
        });
        continue;
      }
      await record(`alternate domain disabled (${target.origin})`, "alternate-domain", async () => {
        let response: Response;
        try {
          // No headers: credentials must never reach an alternate host.
          response = await fetchFn(new URL("/dashboard", target).toString(), {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(options.alternateTimeoutMs ?? 10_000),
          });
        } catch (error) {
          if (isUnreachableError(error)) {
            return { ok: true, detail: "unreachable (disabled)" };
          }
          throw error;
        }
        const body = await response.text();
        const leaked =
          containsLeak(body, PORTFOLIO_HTML_LEAK_PATTERNS) ||
          containsLeak(body, PORTFOLIO_JSON_LEAK_PATTERNS);
        const ok =
          !leaked &&
          (isAccessBlockedResponse(response, body) ||
            isCloudflareDisabledResponse(response, body));
        return {
          ok,
          httpStatus: response.status,
          detail: ok
            ? `blocked or disabled by Cloudflare (HTTP ${response.status})`
            : `SECURITY FAILURE: no proof that the alternate URL is disabled (HTTP ${response.status}, leaked=${leaked})`,
        };
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 6. Internal scheduled service binding call
  // ---------------------------------------------------------------------------
  if (options.internalAppFetcher) {
    await record("internal service-binding POST /api/cron/sync succeeds", "internal-cron", async () => {
      if (!options.cronSecret?.trim()) {
        return { ok: false, detail: "CRON_SECRET is required for internal service-binding check" };
      }
      try {
        await runScheduledSync(options.internalAppFetcher!, options.cronSecret);
        return { ok: true, httpStatus: 200, detail: "internal scheduled sync completed cleanly" };
      } catch (error) {
        if (error instanceof ScheduledSyncError) {
          return {
            ok: false,
            httpStatus: error.httpStatus,
            detail: `scheduled sync ${error.status}: ${error.message}`,
          };
        }
        throw error;
      }
    });
  } else {
    checks.push({
      name: "internal service-binding POST /api/cron/sync succeeds",
      identity: "internal-cron",
      status: options.requireInternalCheck ? "fail" : "skip",
      detail: options.requireInternalCheck
        ? "internalAppFetcher is required when requireInternalCheck=true"
        : "Skipped: Worker-to-Worker service binding cannot be invoked over public HTTPS; verify via private staging cron trigger",
    });
  }

  const counts = {
    pass: checks.filter((c) => c.status === "pass").length,
    fail: checks.filter((c) => c.status === "fail").length,
    skip: checks.filter((c) => c.status === "skip").length,
  };

  return {
    ok: counts.fail === 0,
    baseUrl: origin,
    checkedAt: new Date().toISOString(),
    counts,
    checks,
  };
}

function parseCliArgs(argv: readonly string[]) {
  let url = process.env.SMOKE_ACCESS_URL ?? process.env.SIMPLEFOLIO_URL ?? "";
  let allowInsecureLocal = false;
  let expectMaintenance = false;
  let allowPartialIdentities = false;
  let jsonOutput = false;
  const alternateUrls: string[] = (process.env.SMOKE_ALTERNATE_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (arg === "--alternate-url" && argv[i + 1]) {
      alternateUrls.push(argv[++i]);
    } else if (arg === "--allow-local-http") {
      allowInsecureLocal = true;
    } else if (arg === "--expect-maintenance") {
      expectMaintenance = true;
    } else if (arg === "--allow-partial-identities") {
      allowPartialIdentities = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    }
  }

  return {
    url,
    allowInsecureLocal,
    expectMaintenance,
    allowPartialIdentities,
    jsonOutput,
    alternateUrls,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.url) {
    console.error(
      "Usage: SMOKE_ACCESS_URL=https://<host> npm run smoke:access [-- --alternate-url https://<worker>.workers.dev] [--expect-maintenance] [--allow-local-http] [--allow-partial-identities] [--json]",
    );
    process.exit(1);
  }

  const report = await runAccessSmoke({
    baseUrl: args.url,
    allowInsecureLocal: args.allowInsecureLocal,
    agentClientId: process.env.CF_ACCESS_CLIENT_ID,
    agentClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
    ownerCookie: process.env.OWNER_ACCESS_COOKIE,
    cronSecret: process.env.CRON_SECRET,
    alternateUrls: args.alternateUrls,
    expectMaintenance: args.expectMaintenance,
    requireAllIdentities: !args.allowPartialIdentities,
  });

  if (args.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Access smoke (${report.baseUrl}): ${report.counts.pass} pass, ${report.counts.fail} fail, ${report.counts.skip} skip`,
    );
    for (const check of report.checks) {
      const tag =
        check.status === "pass"
          ? "PASS"
          : check.status === "fail"
            ? "FAIL"
            : "SKIP";
      console.log(`  [${tag}] (${check.identity}) ${check.name} — ${check.detail}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

const isDirectEntry =
  typeof process !== "undefined" &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  main().catch((error) => {
    console.error(
      "Access smoke failed:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  });
}
