import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import type { SyncReport } from "@/services/sync";
import {
  redactSmokeText,
  runAccessSmoke,
  validateSmokeBaseUrl,
} from "./access";

const execFileAsync = promisify(execFile);

const SYNTHETIC_AGENT_ID = "synthetic-agent-client-id-0001.access";
const SYNTHETIC_AGENT_SECRET = "synthetic-agent-secret-token-9999";
const SYNTHETIC_OWNER_JWT = "synthetic-owner-jwt-payload-7777";
const SYNTHETIC_CRON_SECRET = "synthetic-cron-secret-value-8888";

interface SyntheticServerState {
  maintenanceMode: boolean;
  leakAnonymousDashboard: boolean;
  allowAgentDashboard: boolean;
  allowPublicCron: boolean;
  omitNoStoreHeader: boolean;
  redirectAllWithTrap: boolean;
  trapTargetUrl: string;
  trapReceivedHeaders: Record<string, string | string[] | undefined>[];
  lastAgentQuery: string;
  lastAgentHeaders: Record<string, string | string[] | undefined>;
}

const state: SyntheticServerState = {
  maintenanceMode: false,
  leakAnonymousDashboard: false,
  allowAgentDashboard: false,
  allowPublicCron: false,
  omitNoStoreHeader: false,
  redirectAllWithTrap: false,
  trapTargetUrl: "",
  trapReceivedHeaders: [],
  lastAgentQuery: "",
  lastAgentHeaders: {},
};

const samplePortfolio = {
  asOf: "2026-12-30",
  currency: "USD",
  warnings: [],
  totals: {
    value: 1000,
    cost: 800,
    unrealizedProfit: 200,
    netDividends: 25,
    annualizedReturnPct: 12.5,
    timeWeightedReturnPct: 25.0,
  },
  accounts: [{ id: "acc-syn-1", name: "Synthetic Brokerage", currency: "USD" }],
  holdings: [{ symbol: "SYN", shares: 10, value: 1000 }],
  dividendsByYear: [{ year: "2026", amount: 25 }],
};

const sampleTaxReport = {
  asOf: "2026-12-30",
  baseYear: 2025,
  currency: "BRL",
  isComplete: true,
  warnings: [],
  totals: { resultBrl: 0, taxableBrl: 0, taxOwedBrl: 0, lossCarriedForwardBrl: 0 },
  assets: [],
  sales: [],
  dividends: [],
  assetResults: [],
  conversions: [],
  missingRates: [],
  uncoveredSales: [],
  yearEndTransactions: [],
};

function sendAccessRedirect(res: ServerResponse, target: string) {
  res.writeHead(302, {
    Location: target,
    "Content-Type": "text/html; charset=utf-8",
  });
  res.end("<html><body>Redirecting to Cloudflare Access</body></html>");
}

function handleAppRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  if (state.redirectAllWithTrap) {
    res.writeHead(302, { Location: state.trapTargetUrl });
    res.end("redirecting");
    return;
  }

  const cookie = req.headers.cookie ?? "";
  const isOwner = cookie.includes(`CF_Authorization=${SYNTHETIC_OWNER_JWT}`);
  const isAgent =
    req.headers["cf-access-client-id"] === SYNTHETIC_AGENT_ID &&
    req.headers["cf-access-client-secret"] === SYNTHETIC_AGENT_SECRET;

  // Simulate Cloudflare Edge + Access policies:
  // 1. WAF rule blocks `/api/cron/*` on public ingress unless deliberately disabled for negative test.
  if (pathname.startsWith("/api/cron/")) {
    if (state.allowPublicCron) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    // Exercise the real `src/proxy.ts` with a simulated Cloudflare edge `cf-ray` header.
    const nextReq = new NextRequest(`https://staging.example.com${pathname}`, {
      method,
      headers: {
        ...Object.fromEntries(
          Object.entries(req.headers)
            .filter(([, v]) => typeof v === "string")
            .map(([k, v]) => [k, v as string]),
        ),
        "cf-ray": "synthetic-edge-ray",
      },
    });
    const proxyRes = proxy(nextReq);
    res.writeHead(proxyRes.status, Object.fromEntries(proxyRes.headers.entries()));
    res.end(JSON.stringify({ error: "Forbidden" }));
    return;
  }

  // 2. `/api/agent/*` Access policy: Service Auth (agent) + Allow (owner).
  if (pathname.startsWith("/api/agent/")) {
    state.lastAgentQuery = url.search;
    state.lastAgentHeaders = { ...req.headers };
    if (!isAgent && !isOwner) {
      sendAccessRedirect(
        res,
        "https://synthetic-team.cloudflareaccess.com/cdn-cgi/access/login/staging",
      );
      return;
    }
  } else {
    // 3. Root app `/*` Access policy: Allow (owner only; agent is denied).
    const allowedOnRoot =
      isOwner ||
      (state.leakAnonymousDashboard && !isAgent && pathname === "/dashboard") ||
      (state.allowAgentDashboard && isAgent && pathname === "/dashboard");
    if (!allowedOnRoot) {
      if (isAgent) {
        res.writeHead(403, {
          "Content-Type": "text/plain",
          Server: "cloudflare",
          "CF-Ray": "synthetic-access-ray",
        });
        res.end("Cloudflare Access: access denied for service token");
        return;
      }
      sendAccessRedirect(
        res,
        "https://synthetic-team.cloudflareaccess.com/cdn-cgi/access/login/staging",
      );
      return;
    }
  }

  // 4. Exercise real `src/proxy.ts` for maintenance guard & personalized security headers.
  vi.stubEnv("MAINTENANCE_MODE", state.maintenanceMode ? "true" : "false");
  const proxyRes = proxy(
    new NextRequest(`https://staging.example.com${pathname}${url.search}`, {
      method,
      headers: Object.fromEntries(
        Object.entries(req.headers)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => [k, v as string]),
      ),
    }),
  );

  if (proxyRes.status !== 200) {
    res.writeHead(proxyRes.status, Object.fromEntries(proxyRes.headers.entries()));
    res.end(JSON.stringify({ error: "Maintenance mode" }));
    return;
  }

  const headers: Record<string, string> = {};
  proxyRes.headers.forEach((value, key) => {
    if (key.startsWith("x-middleware-")) return;
    headers[key] = value;
  });
  if (state.omitNoStoreHeader) {
    delete headers["cache-control"];
    delete headers["cdn-cache-control"];
    delete headers["cloudflare-cdn-cache-control"];
  }

  if (pathname === "/dashboard") {
    res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><body><h1>Simplefolio</h1><div>Unrealized Profit</div></body></html>");
    return;
  }
  if (pathname === "/api/agent/portfolio") {
    res.writeHead(200, { ...headers, "Content-Type": "application/json" });
    res.end(JSON.stringify(samplePortfolio));
    return;
  }
  if (pathname === "/api/agent/transactions") {
    res.writeHead(200, { ...headers, "Content-Type": "application/json" });
    res.end(JSON.stringify({ transactions: [], query: url.search }));
    return;
  }
  if (pathname === "/api/agent/tax-report") {
    res.writeHead(200, { ...headers, "Content-Type": "application/json" });
    res.end(JSON.stringify(sampleTaxReport));
    return;
  }
  if (pathname === "/api/export/transactions") {
    res.writeHead(200, {
      ...headers,
      "Content-Type": "text/csv; charset=utf-8",
    });
    res.end("type,symbol,instrument_type,instrument_provider,purchase_rate,date,quantity,currency,unitprice,fee,account,nra_tax,reinvest_dividends,is_drip\n");
    return;
  }

  res.writeHead(404, headers);
  res.end("Not found");
}

function makeSyntheticInternalFetcher(report: SyncReport): Fetcher {
  return {
    fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (
        req.url === "https://cron.simplefolio.internal/api/cron/sync" &&
        req.method === "POST" &&
        req.headers.get("authorization") === `Bearer ${SYNTHETIC_CRON_SECRET}`
      ) {
        return Promise.resolve(Response.json(report));
      }
      return Promise.resolve(Response.json({ error: "Unauthorized" }, { status: 401 }));
    }),
  } as unknown as Fetcher;
}

const cleanSyncReport: SyncReport = {
  prices: { synced: 2, errors: [] },
  dividends: { inserted: 0, skipped: 1, errors: [] },
  ptaxSync: { synced: 1, skipped: 0, errors: [] },
  ptaxBackfill: { updated: 0, skipped: 0 },
};

describe("Access smoke harness (tests/smoke/access.ts) & SKILL.md curl safety", () => {
  let appServer: ReturnType<typeof createServer>;
  let trapServer: ReturnType<typeof createServer>;
  let disabledAltServer: ReturnType<typeof createServer>;
  let appBaseUrl: string;
  let disabledAltUrl: string;

  beforeAll(async () => {
    appServer = createServer(handleAppRequest);
    trapServer = createServer((req, res) => {
      state.trapReceivedHeaders.push({ ...req.headers });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("trap");
    });
    disabledAltServer = createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain", Server: "cloudflare" });
      res.end("error code: 1042");
    });

    await Promise.all([
      new Promise<void>((r) => appServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => trapServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => disabledAltServer.listen(0, "127.0.0.1", r)),
    ]);

    appBaseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
    state.trapTargetUrl = `http://127.0.0.1:${(trapServer.address() as AddressInfo).port}/steal`;
    disabledAltUrl = `http://127.0.0.1:${(disabledAltServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((r) => appServer.close(() => r())),
      new Promise<void>((r) => trapServer.close(() => r())),
      new Promise<void>((r) => disabledAltServer.close(() => r())),
    ]);
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.maintenanceMode = false;
    state.leakAnonymousDashboard = false;
    state.allowAgentDashboard = false;
    state.allowPublicCron = false;
    state.omitNoStoreHeader = false;
    state.redirectAllWithTrap = false;
    state.trapReceivedHeaders = [];
    state.lastAgentQuery = "";
    state.lastAgentHeaders = {};
  });

  it("passes every check across anonymous, public-cron, agent, owner, alternate-domain, and internal-cron identities", async () => {
    const report = await runAccessSmoke({
      baseUrl: appBaseUrl,
      allowInsecureLocal: true,
      agentClientId: SYNTHETIC_AGENT_ID,
      agentClientSecret: SYNTHETIC_AGENT_SECRET,
      ownerCookie: `CF_Authorization=${SYNTHETIC_OWNER_JWT}`,
      cronSecret: SYNTHETIC_CRON_SECRET,
      alternateUrls: [disabledAltUrl],
      internalAppFetcher: makeSyntheticInternalFetcher(cleanSyncReport),
      requireAllIdentities: true,
      requireInternalCheck: true,
    });

    expect(report.ok).toBe(true);
    expect(report.counts.fail).toBe(0);
    expect(report.counts.skip).toBe(0);
    expect(report.counts.pass).toBeGreaterThanOrEqual(19);

    // Ensure no synthetic credential ever appears in the serialized report.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SYNTHETIC_AGENT_ID);
    expect(serialized).not.toContain(SYNTHETIC_AGENT_SECRET);
    expect(serialized).not.toContain(SYNTHETIC_OWNER_JWT);
    expect(serialized).not.toContain(SYNTHETIC_CRON_SECRET);
  });

  it("verifies maintenance mode allows owner reads and denies Server Action POST with 503", async () => {
    state.maintenanceMode = true;
    const report = await runAccessSmoke({
      baseUrl: appBaseUrl,
      allowInsecureLocal: true,
      agentClientId: SYNTHETIC_AGENT_ID,
      agentClientSecret: SYNTHETIC_AGENT_SECRET,
      ownerCookie: `CF_Authorization=${SYNTHETIC_OWNER_JWT}`,
      cronSecret: SYNTHETIC_CRON_SECRET,
      expectMaintenance: true,
      requireAllIdentities: true,
    });

    expect(report.ok).toBe(true);
    expect(
      report.checks.find((c) => c.name.includes("maintenance mode"))?.status,
    ).toBe("pass");
  });

  it("fails when anonymous receives portfolio HTML, agent reaches UI, public cron succeeds, or no-store is missing", async () => {
    state.leakAnonymousDashboard = true;
    state.allowAgentDashboard = true;
    state.allowPublicCron = true;
    state.omitNoStoreHeader = true;

    const report = await runAccessSmoke({
      baseUrl: appBaseUrl,
      allowInsecureLocal: true,
      agentClientId: SYNTHETIC_AGENT_ID,
      agentClientSecret: SYNTHETIC_AGENT_SECRET,
      ownerCookie: `CF_Authorization=${SYNTHETIC_OWNER_JWT}`,
      cronSecret: SYNTHETIC_CRON_SECRET,
      internalAppFetcher: makeSyntheticInternalFetcher({
        ...cleanSyncReport,
        prices: { synced: 0, errors: ["AAPL"] },
      }),
      requireAllIdentities: true,
      requireInternalCheck: true,
    });

    expect(report.ok).toBe(false);
    const failedNames = report.checks
      .filter((c) => c.status === "fail")
      .map((c) => c.name);
    expect(failedNames).toEqual(
      expect.arrayContaining([
        expect.stringContaining("anonymous GET /dashboard"),
        expect.stringContaining("public POST /api/cron/sync denied even with valid Bearer"),
        expect.stringContaining("agent GET /dashboard denied"),
        expect.stringContaining("agent GET /api/agent/portfolio"),
        expect.stringContaining("internal service-binding POST /api/cron/sync"),
      ]),
    );
  });

  it("never follows redirects and never forwards Access/Bearer/Cookie credentials to redirect targets", async () => {
    state.redirectAllWithTrap = true;
    await runAccessSmoke({
      baseUrl: appBaseUrl,
      allowInsecureLocal: true,
      agentClientId: SYNTHETIC_AGENT_ID,
      agentClientSecret: SYNTHETIC_AGENT_SECRET,
      ownerCookie: `CF_Authorization=${SYNTHETIC_OWNER_JWT}`,
      cronSecret: SYNTHETIC_CRON_SECRET,
    });

    expect(state.trapReceivedHeaders).toHaveLength(0);
  });

  it("enforces HTTPS for remote targets and redacts secrets in error output", () => {
    expect(() => validateSmokeBaseUrl("https://portfolio.example.com")).not.toThrow();
    expect(() =>
      validateSmokeBaseUrl("http://portfolio.example.com", true),
    ).toThrow(/non-HTTPS/i);
    expect(() =>
      validateSmokeBaseUrl("http://127.0.0.1:3005", false),
    ).toThrow(/non-HTTPS/i);
    expect(() =>
      validateSmokeBaseUrl("https://user:pass@portfolio.example.com"),
    ).toThrow(/embed credentials/i);

    const redacted = redactSmokeText(
      `Failed with ${SYNTHETIC_AGENT_SECRET} and Bearer ${SYNTHETIC_CRON_SECRET}`,
      [SYNTHETIC_AGENT_SECRET, SYNTHETIC_CRON_SECRET],
    );
    expect(redacted).not.toContain(SYNTHETIC_AGENT_SECRET);
    expect(redacted).not.toContain(SYNTHETIC_CRON_SECRET);
  });

  it("fails anonymous and agent-denial checks against a fake app returning 404, 405, 503 (maintenance), or plain non-Access 403", async () => {
    const fake404Server = createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });
    const fakeMaintServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/accounts/new" && req.method === "POST") {
        // App maintenance 503 proves the agent got PAST Cloudflare Access!
        res.writeHead(503, {
          "Content-Type": "application/json",
          "X-Maintenance-Mode": "active",
        });
        res.end(JSON.stringify({ error: "Service unavailable" }));
        return;
      }
      // Plain non-Access 403 without Cloudflare Access headers/body
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Plain app 403");
    });

    await Promise.all([
      new Promise<void>((r) => fake404Server.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => fakeMaintServer.listen(0, "127.0.0.1", r)),
    ]);

    try {
      const fake404Url = `http://127.0.0.1:${(fake404Server.address() as AddressInfo).port}`;
      const report404 = await runAccessSmoke({
        baseUrl: fake404Url,
        allowInsecureLocal: true,
        agentClientId: SYNTHETIC_AGENT_ID,
        agentClientSecret: SYNTHETIC_AGENT_SECRET,
        cronSecret: SYNTHETIC_CRON_SECRET,
      });

      expect(report404.ok).toBe(false);
      const anonChecks = report404.checks.filter((c) => c.identity === "anonymous");
      expect(anonChecks.length).toBeGreaterThanOrEqual(6);
      for (const check of anonChecks) {
        expect(check.status).toBe("fail");
      }
      const agentDenialChecks = report404.checks.filter(
        (c) => c.identity === "agent" && c.name.includes("denied"),
      );
      expect(agentDenialChecks.length).toBeGreaterThanOrEqual(3);
      for (const check of agentDenialChecks) {
        expect(check.status).toBe("fail");
      }

      // Also verify omitted alternateUrls reports an explicit skip check.
      const altCheck = report404.checks.find((c) => c.identity === "alternate-domain");
      expect(altCheck).toBeDefined();
      expect(altCheck?.status).toBe("skip");

      // During maintenance mode, app's 503 on agent POST /accounts/new MUST FAIL!
      const fakeMaintUrl = `http://127.0.0.1:${(fakeMaintServer.address() as AddressInfo).port}`;
      const reportMaint = await runAccessSmoke({
        baseUrl: fakeMaintUrl,
        allowInsecureLocal: true,
        agentClientId: SYNTHETIC_AGENT_ID,
        agentClientSecret: SYNTHETIC_AGENT_SECRET,
      });
      const agentActionCheck = reportMaint.checks.find((c) =>
        c.name.includes("agent POST Server Action"),
      );
      expect(agentActionCheck?.status).toBe("fail");
      const anonDashCheck = reportMaint.checks.find((c) =>
        c.name.includes("anonymous GET /dashboard"),
      );
      expect(anonDashCheck?.status).toBe("fail");
    } finally {
      await Promise.all([
        new Promise<void>((r) => fake404Server.close(() => r())),
        new Promise<void>((r) => fakeMaintServer.close(() => r())),
      ]);
    }
  });

  it("verifies SKILL.md sf_curl helper never sends Access headers to localhost, non-HTTPS, untrusted hosts, or redirects", async () => {
    const skillText = await readFile(
      resolve(__dirname, "../../skills/simplefolio/SKILL.md"),
      "utf8",
    );
    const match = skillText.match(/```bash\n([\s\S]*?sf_curl\(\)[\s\S]*?)\n```/);
    expect(match).not.toBeNull();
    const helperScript = match![1];

    // 1. Local dev (`http://127.0.0.1:<port>`): succeeds without sending Access headers
    //    even when CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET are exported.
    state.lastAgentHeaders = {};
    // Local dev server without Access gate for this sub-check:
    const localDevServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      state.lastAgentQuery = reqUrl.search;
      state.lastAgentHeaders = { ...req.headers };
      if (reqUrl.pathname === "/redirect") {
        res.writeHead(302, { Location: state.trapTargetUrl });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, query: reqUrl.search }));
    });
    await new Promise<void>((r) => localDevServer.listen(0, "127.0.0.1", r));
    const localUrl = `http://127.0.0.1:${(localDevServer.address() as AddressInfo).port}`;

    const bashEnv = (vars: Record<string, string | undefined>): NodeJS.ProcessEnv =>
      ({ PATH: process.env.PATH, ...vars }) as unknown as NodeJS.ProcessEnv;

    try {
      const { stdout } = await execFileAsync(
        "bash",
        [
          "-c",
          `${helperScript}\nsf_curl "/api/agent/transactions" -G --data-urlencode "symbol=TESOURO_IPCA+_2029"`,
        ],
        {
          env: bashEnv({
            SIMPLEFOLIO_URL: localUrl,
            CF_ACCESS_CLIENT_ID: SYNTHETIC_AGENT_ID,
            CF_ACCESS_CLIENT_SECRET: SYNTHETIC_AGENT_SECRET,
          }),
        },
      );
      const parsed = JSON.parse(stdout) as { ok: boolean; query: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.query.toLowerCase()).toBe("?symbol=tesouro_ipca%2b_2029");
      expect(new URLSearchParams(parsed.query).get("symbol")).toBe(
        "TESOURO_IPCA+_2029",
      );
      expect(state.lastAgentHeaders["cf-access-client-id"]).toBeUndefined();
      expect(state.lastAgentHeaders["cf-access-client-secret"]).toBeUndefined();

      // 2. Redirect on local server: refuses to follow redirect (never hits trap).
      state.trapReceivedHeaders = [];
      await expect(
        execFileAsync("bash", ["-c", `${helperScript}\nsf_curl "/redirect"`], {
          env: bashEnv({
            SIMPLEFOLIO_URL: localUrl,
            CF_ACCESS_CLIENT_ID: SYNTHETIC_AGENT_ID,
            CF_ACCESS_CLIENT_SECRET: SYNTHETIC_AGENT_SECRET,
          }),
        }),
      ).rejects.toThrow(/Blocked by redirect/i);
      expect(state.trapReceivedHeaders).toHaveLength(0);

      // 3. Remote HTTP URL with Access credentials: refuses before calling curl.
      await expect(
        execFileAsync(
          "bash",
          ["-c", `${helperScript}\nsf_curl "/api/agent/portfolio"`],
          {
            env: bashEnv({
              SIMPLEFOLIO_URL: "http://portfolio.example.com",
              CF_ACCESS_CLIENT_ID: SYNTHETIC_AGENT_ID,
              CF_ACCESS_CLIENT_SECRET: SYNTHETIC_AGENT_SECRET,
            }),
          },
        ),
      ).rejects.toThrow(/non-HTTPS/i);

      // 4. Untrusted HTTPS hostname when SIMPLEFOLIO_ACCESS_HOST is set: refuses before calling curl.
      await expect(
        execFileAsync(
          "bash",
          ["-c", `${helperScript}\nsf_curl "/api/agent/portfolio"`],
          {
            env: bashEnv({
              SIMPLEFOLIO_URL: "https://untrusted.example.com",
              SIMPLEFOLIO_ACCESS_HOST: "portfolio.example.com",
              CF_ACCESS_CLIENT_ID: SYNTHETIC_AGENT_ID,
              CF_ACCESS_CLIENT_SECRET: SYNTHETIC_AGENT_SECRET,
            }),
          },
        ),
      ).rejects.toThrow(/untrusted host/i);

      // 5. Userinfo authority-confusion URL (`https://trusted@evil.example.com`): refuses.
      await expect(
        execFileAsync(
          "bash",
          ["-c", `${helperScript}\nsf_curl "/api/agent/portfolio"`],
          {
            env: bashEnv({
              SIMPLEFOLIO_URL: "https://portfolio.example.com@evil.example.com",
              SIMPLEFOLIO_ACCESS_HOST: "portfolio.example.com",
              CF_ACCESS_CLIENT_ID: SYNTHETIC_AGENT_ID,
              CF_ACCESS_CLIENT_SECRET: SYNTHETIC_AGENT_SECRET,
            }),
          },
        ),
      ).rejects.toThrow(/embedded userinfo/i);

      // 6. Connection refused MUST propagate non-zero curl exit code (not exit 0).
      const unusedServer = createServer();
      await new Promise<void>((r) => unusedServer.listen(0, "127.0.0.1", r));
      const closedPort = (unusedServer.address() as AddressInfo).port;
      await new Promise<void>((r) => unusedServer.close(() => r()));

      await expect(
        execFileAsync(
          "bash",
          ["-c", `${helperScript}\nsf_curl "/api/agent/portfolio"`],
          {
            env: bashEnv({
              SIMPLEFOLIO_URL: `http://127.0.0.1:${closedPort}`,
            }),
          },
        ),
      ).rejects.toSatisfy((error: unknown) => {
        const code = (error as { code?: number }).code;
        expect(typeof code).toBe("number");
        expect(code).not.toBe(0);
        return true;
      });

      // 7. zsh safety: must not declare `local path` (overwrites PATH) or `local status` (read-only in zsh).
      expect(helperScript).not.toMatch(/\blocal\b[^\n]*\bpath\b/);
      expect(helperScript).not.toMatch(/\blocal\b[^\n]*\bstatus\b/);
    } finally {
      await new Promise<void>((r) => localDevServer.close(() => r()));
    }
  });
});

describe("Access smoke strictness: alternate URLs and 403 evidence", () => {
  const BASE = "https://staging.example.com";
  const ALT = "https://simplefolio.synthetic.workers.dev";
  const credentials = {
    agentClientId: SYNTHETIC_AGENT_ID,
    agentClientSecret: SYNTHETIC_AGENT_SECRET,
    ownerCookie: SYNTHETIC_OWNER_JWT,
    cronSecret: SYNTHETIC_CRON_SECRET,
  };
  const accessRedirect = () =>
    new Response(null, {
      status: 302,
      headers: {
        location: "https://synthetic-team.cloudflareaccess.com/cdn-cgi/access/login",
      },
    });

  /** Synthetic network: the base host answers with `base`, every other host with `alt`. */
  function fakeNetwork(
    alt: () => Response | Promise<Response>,
    base: () => Response = accessRedirect,
  ) {
    return vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).origin === BASE ? base() : alt(),
    );
  }

  const alternateCheck = (report: Awaited<ReturnType<typeof runAccessSmoke>>) =>
    report.checks.find((c) => c.identity === "alternate-domain");

  it.each([
    "simplefolio.synthetic.workers.dev",
    "localhost:8787",
    "not a url",
    "http://simplefolio.synthetic.workers.dev",
    "https://user:synthetic-pass@simplefolio.synthetic.workers.dev",
  ])("fails an invalid alternate URL (%s) without fetching it", async (alternate) => {
    const fetchImpl = fakeNetwork(accessRedirect);
    const report = await runAccessSmoke({
      baseUrl: BASE,
      alternateUrls: [alternate],
      fetchImpl,
    });

    expect(report.ok).toBe(false);
    expect(alternateCheck(report)?.status).toBe("fail");
    for (const [input] of fetchImpl.mock.calls) {
      expect(new URL(String(input)).origin).toBe(BASE);
    }
    expect(JSON.stringify(report)).not.toContain("synthetic-pass");
  });

  const edge = { server: "cloudflare", "cf-ray": "synthetic-ray" };

  it.each<[string, number, Record<string, string>, string]>([
    ["application 500", 500, edge, "Internal Server Error"],
    ["application 404", 404, edge, "Not found"],
    ["application 403", 403, edge, '{"error":"Forbidden"}'],
    ["WAF 403", 403, { ...edge, "cf-mitigated": "challenge" }, "Just a moment"],
    ["redirect elsewhere", 302, { location: "https://elsewhere.example.com/" }, ""],
    ["200", 200, edge, "<html></html>"],
    ["1042 without edge evidence", 404, {}, "error code: 1042"],
    ["1042 from the app", 404, { ...edge, "x-powered-by": "Next.js" }, "error code: 1042"],
  ])("fails an alternate URL answering with %s", async (_label, status, headers, body) => {
    const report = await runAccessSmoke({
      baseUrl: BASE,
      alternateUrls: [ALT],
      fetchImpl: fakeNetwork(
        () => new Response(status === 302 ? null : body, { status, headers }),
      ),
    });

    expect(report.ok).toBe(false);
    expect(alternateCheck(report)?.status).toBe("fail");
  });

  it.each<[string, () => Response]>([
    ["Access redirect", accessRedirect],
    ["Access 403", () => new Response("", { status: 403, headers: { "cf-access-domain": "x" } })],
    ["Access default deny", () => new Response("error code: 1050", { status: 403, headers: edge })],
    ["disabled workers.dev", () => new Response("error code: 1042", { status: 404, headers: edge })],
  ])("passes an alternate URL answering with %s", async (_label, alt) => {
    const report = await runAccessSmoke({
      baseUrl: BASE,
      alternateUrls: [ALT],
      fetchImpl: fakeNetwork(alt),
    });

    expect(alternateCheck(report)?.status).toBe("pass");
    expect(report.ok).toBe(true);
  });

  const networkError = (...codes: string[]) => {
    const errors = codes.map((code) => Object.assign(new Error(code), { code }));
    const cause = errors.length === 1 ? errors[0] : new AggregateError(errors);
    return () => Promise.reject(new TypeError("fetch failed", { cause }));
  };

  it.each<[string, "pass" | "fail", () => Promise<Response>]>([
    ["DNS failure", "pass", networkError("ENOTFOUND")],
    ["refused on every address", "pass", networkError("ECONNREFUSED", "ECONNREFUSED")],
    ["temporary DNS failure", "fail", networkError("EAI_AGAIN")],
    ["connection reset", "fail", networkError("ECONNRESET")],
    ["connect timeout", "fail", networkError("UND_ERR_CONNECT_TIMEOUT")],
    ["mixed address errors", "fail", networkError("ECONNREFUSED", "ETIMEDOUT")],
    ["unexpected error", "fail", () => Promise.reject(new Error("boom"))],
  ])("classifies an alternate %s as %s", async (_label, status, alt) => {
    const report = await runAccessSmoke({
      baseUrl: BASE,
      alternateUrls: [ALT],
      fetchImpl: fakeNetwork(alt),
    });

    expect(alternateCheck(report)?.status).toBe(status);
  });

  it("never sends credentials to an alternate URL", async () => {
    const fetchImpl = fakeNetwork(accessRedirect);
    await runAccessSmoke({ baseUrl: BASE, alternateUrls: [ALT], fetchImpl, ...credentials });

    const alternateCalls = fetchImpl.mock.calls.filter(
      ([input]) => new URL(String(input)).origin === ALT,
    );
    expect(alternateCalls).toHaveLength(1);
    expect(alternateCalls[0][1]?.headers).toBeUndefined();
    expect(alternateCalls[0][1]?.redirect).toBe("manual");
  });

  it("fails an alternate URL that times out, and passes a refused one", async () => {
    const hanging = createServer(() => {});
    await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
    const hangingUrl = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`;
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const closedUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((r) => closed.close(() => r()));

    try {
      const report = await runAccessSmoke({
        baseUrl: BASE,
        allowInsecureLocal: true,
        alternateUrls: [hangingUrl, closedUrl],
        alternateTimeoutMs: 100,
        fetchImpl: (input, init) =>
          new URL(String(input)).origin === BASE
            ? Promise.resolve(accessRedirect())
            : fetch(input, init),
      });

      expect(
        report.checks.filter((c) => c.identity === "alternate-domain").map((c) => c.status),
      ).toEqual(["fail", "pass"]);
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((r) => hanging.close(() => r()));
    }
  }, 2000);

  const denialChecks = (report: Awaited<ReturnType<typeof runAccessSmoke>>) =>
    report.checks.filter(
      (c) =>
        !c.name.includes("/api/cron/") &&
        (c.identity === "anonymous" || (c.identity === "agent" && c.name.includes("denied"))),
    );

  it.each<[string, Record<string, string>, string]>([
    ["a WAF challenge", { ...edge, "cf-mitigated": "challenge" }, "Cloudflare Access"],
    ["an app 403 with cf-ray", { "cf-ray": "synthetic-ray" }, '{"error":"Forbidden"}'],
    ["an app 403 via server: cloudflare", { server: "cloudflare" }, '{"error":"Forbidden"}'],
  ])("does not count %s as an Access denial, but cron accepts it", async (_label, headers, body) => {
    const report = await runAccessSmoke({
      baseUrl: BASE,
      ...credentials,
      fetchImpl: fakeNetwork(accessRedirect, () => new Response(body, { status: 403, headers })),
    });

    expect(denialChecks(report).length).toBeGreaterThanOrEqual(8);
    expect(denialChecks(report).filter((c) => c.status !== "fail")).toEqual([]);
    const cron = report.checks.filter((c) => c.name.includes("/api/cron/sync denied") || c.name.includes("/api/cron/sync blocked"));
    expect(cron.length).toBeGreaterThanOrEqual(4);
    expect(cron.filter((c) => c.status !== "pass")).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    ["the cf-access-domain header", { "cf-access-domain": "staging.example.com" }, ""],
    ["Access page content", edge, '<a href="/cdn-cgi/access/logout">Sign out</a>'],
  ])("counts a 403 with %s as an Access denial", async (_label, headers, body) => {
    const report = await runAccessSmoke({
      baseUrl: BASE,
      ...credentials,
      fetchImpl: fakeNetwork(accessRedirect, () => new Response(body, { status: 403, headers })),
    });

    expect(denialChecks(report).filter((c) => c.status !== "pass")).toEqual([]);
  });
});
