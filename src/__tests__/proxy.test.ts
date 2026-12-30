import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../../next.config";
import { config as proxyConfig, proxy } from "../proxy";
import syncWorker from "../../workers/sync";

function stripJsoncComments(source: string): string {
  // Remove single-line `//` comments outside string literals.
  return source
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("//") ? "" : line))
    .join("\n");
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("MAINTENANCE_MODE", "false");
  vi.stubEnv("CRON_INTERNAL_ONLY", "true");
});

describe("src/proxy.ts", () => {
  it("sets no-shared-caching and security headers on personalized reads", () => {
    const response = proxy(new NextRequest("https://portfolio.example.com/dashboard"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, no-cache, must-revalidate",
    );
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
    expect(response.headers.get("vary")).toContain("CF-Access-Jwt-Assertion");
    expect(response.headers.get("vary")).toContain("CF-Access-Client-Id");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("denies public and spoofed /api/cron/* requests for any method even with Bearer", () => {
    const cases: Array<[string, NextRequest]> = [
      [
        "public host POST with Bearer",
        new NextRequest("https://portfolio.example.com/api/cron/sync", {
          method: "POST",
          headers: { authorization: "Bearer valid-secret" },
        }),
      ],
      [
        "public host GET",
        new NextRequest("https://portfolio.example.com/api/cron/sync", {
          method: "GET",
        }),
      ],
      [
        "internal host with cf-ray",
        new NextRequest("https://cron.simplefolio.internal/api/cron/sync", {
          method: "POST",
          headers: {
            authorization: "Bearer valid-secret",
            "cf-ray": "99999-GRU",
          },
        }),
      ],
      [
        "internal host with x-forwarded-host at outer proxy boundary",
        new NextRequest("https://cron.simplefolio.internal/api/cron/sync", {
          method: "POST",
          headers: {
            authorization: "Bearer valid-secret",
            "x-forwarded-host": "cron.simplefolio.internal",
          },
        }),
      ],
      [
        "loopback when CRON_INTERNAL_ONLY=true",
        new NextRequest("http://localhost:8787/api/cron/sync", {
          method: "POST",
          headers: { authorization: "Bearer valid-secret" },
        }),
      ],
    ];

    for (const [, req] of cases) {
      const response = proxy(req);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });

  it("allows loopback requests with matching or equivalent loopback Host when CRON_INTERNAL_ONLY=false", () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "false");
    const cases = [
      new NextRequest("http://localhost:3005/api/cron/sync", {
        method: "POST",
        headers: { host: "localhost:3005", authorization: "Bearer valid-secret" },
      }),
      new NextRequest("http://localhost:3005/api/cron/sync", {
        method: "POST",
        headers: { host: "127.0.0.1:3005", authorization: "Bearer valid-secret" },
      }),
      new NextRequest("http://localhost:3005/api/cron/sync", {
        method: "POST",
        headers: { host: "[::1]:3005", authorization: "Bearer valid-secret" },
      }),
      new NextRequest("http://127.0.0.1:3005/api/cron/sync", {
        method: "POST",
        headers: {
          host: "localhost:3005",
          "x-forwarded-host": "127.0.0.1:3005",
          "x-forwarded-port": "3005",
          "x-forwarded-proto": "http",
          "x-forwarded-for": "127.0.0.1",
          "sec-fetch-mode": "cors",
          authorization: "Bearer valid-secret",
        },
      }),
    ];

    for (const req of cases) {
      const response = proxy(req);
      expect(response.status).toBe(200);
    }

    // Public Host header or non-loopback proxy headers on loopback URL must still be rejected.
    expect(
      proxy(
        new NextRequest("http://localhost:3005/api/cron/sync", {
          method: "POST",
          headers: { host: "portfolio.example.com", authorization: "Bearer valid-secret" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        new NextRequest("http://localhost:3005/api/cron/sync", {
          method: "POST",
          headers: { "x-forwarded-for": "203.0.113.10", authorization: "Bearer valid-secret" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        new NextRequest("http://localhost:3005/api/cron/sync", {
          method: "POST",
          headers: { "x-forwarded-host": "portfolio.example.com", authorization: "Bearer valid-secret" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        new NextRequest("http://localhost:3005/api/cron/sync", {
          method: "POST",
          headers: { "x-forwarded-for": "203.0.113.10, 127.0.0.1", authorization: "Bearer valid-secret" },
        }),
      ).status,
    ).toBe(403);
  });

  it("allows internal service-binding POST to /api/cron/sync when not in maintenance mode", () => {
    const response = proxy(
      new NextRequest("https://cron.simplefolio.internal/api/cron/sync", {
        method: "POST",
        headers: { authorization: "Bearer valid-secret" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("denies all mutating methods (including Server Action POSTs and internal cron) with 503 during maintenance mode while allowing reads", () => {
    vi.stubEnv("MAINTENANCE_MODE", "true");

    const mutatingRequests = [
      new NextRequest("https://portfolio.example.com/accounts/new", {
        method: "POST",
        headers: { "next-action": "abc123" },
      }),
      new NextRequest("https://portfolio.example.com/transactions/tx-1", {
        method: "POST",
        headers: { "next-action": "def456" },
      }),
      new NextRequest("https://portfolio.example.com/api/agent/portfolio", {
        method: "PUT",
      }),
      new NextRequest("https://portfolio.example.com/api/agent/portfolio", {
        method: "PATCH",
      }),
      new NextRequest("https://portfolio.example.com/api/agent/portfolio", {
        method: "DELETE",
      }),
      new NextRequest("https://cron.simplefolio.internal/api/cron/sync", {
        method: "POST",
        headers: { authorization: "Bearer valid-secret" },
      }),
    ];

    for (const req of mutatingRequests) {
      const response = proxy(req);
      expect(response.status).toBe(503);
      expect(response.headers.get("x-maintenance-mode")).toBe("active");
      expect(response.headers.get("retry-after")).toBe("300");
      expect(response.headers.get("cache-control")).toContain("no-store");
    }

    const readRequests = [
      new NextRequest("https://portfolio.example.com/dashboard", { method: "GET" }),
      new NextRequest("https://portfolio.example.com/accounts", { method: "HEAD" }),
      new NextRequest("https://portfolio.example.com/api/agent/portfolio", {
        method: "GET",
      }),
      new NextRequest("https://portfolio.example.com/api/export/transactions", {
        method: "GET",
      }),
    ];

    for (const req of readRequests) {
      const response = proxy(req);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("private");
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });

  it("matches all personalized routes including pages, Server Actions, and API routes", () => {
    expect(proxyConfig.matcher).toHaveLength(1);
    expect(proxyConfig.matcher[0]).toContain("_next/static");
    expect(proxyConfig.matcher[0]).not.toContain("(?!api");
  });
});

describe("hardening invariants across next.config.ts, workers/sync, and Wrangler configs", () => {
  it("configures belt-and-suspenders no-shared-caching headers in next.config.ts", async () => {
    const rules = await nextConfig.headers?.();
    expect(rules).toBeDefined();
    expect(rules!.length).toBeGreaterThan(0);
    const headerMap = new Map(
      rules![0].headers.map(({ key, value }) => [key.toLowerCase(), value]),
    );
    expect(headerMap.get("cache-control")).toContain("private");
    expect(headerMap.get("cache-control")).toContain("no-store");
    expect(headerMap.get("cdn-cache-control")).toBe("no-store");
    expect(headerMap.get("cloudflare-cdn-cache-control")).toBe("no-store");
  });

  it("exposes no public fetch handler on workers/sync", () => {
    expect(typeof syncWorker.scheduled).toBe("function");
    expect(syncWorker.fetch).toBeUndefined();
  });

  it("keeps schedules disabled, alternate URLs disabled, and no CRON_SECRET in Wrangler configs", async () => {
    const repoRoot = resolve(__dirname, "../..");
    const [appCfgRaw, syncCfgRaw, tesouroCfgRaw] = await Promise.all([
      readFile(resolve(repoRoot, "wrangler.jsonc"), "utf8"),
      readFile(resolve(repoRoot, "workers/sync/wrangler.jsonc"), "utf8"),
      readFile(resolve(repoRoot, "workers/tesouro/wrangler.jsonc"), "utf8"),
    ]);

    const appCfg = JSON.parse(stripJsoncComments(appCfgRaw)) as Record<string, unknown>;
    const syncCfg = JSON.parse(stripJsoncComments(syncCfgRaw)) as Record<string, unknown>;
    const tesouroCfg = JSON.parse(stripJsoncComments(tesouroCfgRaw)) as Record<string, unknown>;

    for (const cfg of [appCfg, syncCfg, tesouroCfg]) {
      expect(cfg.workers_dev).toBe(false);
      expect(cfg.preview_urls).toBe(false);
      expect(cfg.routes).toBeUndefined();
      expect((cfg.vars as Record<string, unknown> | undefined)?.CRON_SECRET).toBeUndefined();
      expect((cfg.vars as Record<string, unknown> | undefined)?.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
    }

    expect((appCfg.vars as Record<string, unknown>)?.CURRENCIES).toBe("USD,BRL");
    expect((appCfg.vars as Record<string, unknown>)?.NRA_TAX).toBe("0.30");
    expect((appCfg.vars as Record<string, unknown>)?.MAINTENANCE_MODE).toBe("false");
    expect((appCfg.vars as Record<string, unknown>)?.CRON_INTERNAL_ONLY).toBe("true");

    expect((syncCfg.triggers as { crons: string[] }).crons).toEqual([]);
    expect((tesouroCfg.triggers as { crons: string[] }).crons).toEqual([]);
    expect(syncCfg.d1_databases).toBeUndefined();
    expect(syncCfg.r2_buckets).toBeUndefined();
    expect(syncCfg.services).toEqual([{ binding: "APP", service: "simplefolio" }]);
  });
});
