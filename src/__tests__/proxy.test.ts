import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { config as proxyConfig, proxy } from "../proxy";
import { defined } from "@/domain/required";

function stripJsoncComments(source: string): string {
  // Remove single-line `//` comments outside string literals.
  return source
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("//") ? "" : line))
    .join("\n");
}

describe("src/proxy.ts", () => {
  it("sets no-shared-caching and security headers on every response it handles", () => {
    const { status, headers } = proxy();
    expect(status).toBe(200);
    expect(headers.get("cache-control")).toBe(
      "private, no-store, no-cache, must-revalidate",
    );
    expect(headers.get("cdn-cache-control")).toBe("no-store");
    expect(headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
    expect(headers.get("pragma")).toBe("no-cache");
    expect(headers.get("vary")).toContain("CF-Access-Jwt-Assertion");
    expect(headers.get("vary")).toContain("CF-Access-Client-Id");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
  });

  it("matches all personalized routes including pages, Server Actions, and API routes", () => {
    expect(proxyConfig.matcher).toHaveLength(1);
    expect(proxyConfig.matcher[0]).toContain("_next/static");
    expect(proxyConfig.matcher[0]).not.toContain("(?!api");
  });
});

describe("hardening invariants across next.config.ts and Wrangler configs", () => {
  it("configures belt-and-suspenders no-shared-caching headers in next.config.ts", async () => {
    const rules = await nextConfig.headers?.();
    expect(rules).toBeDefined();
    expect(defined(rules).length).toBeGreaterThan(0);
    const headerMap = new Map(
      defined(rules)[0]?.headers.map(({ key, value }) => [key.toLowerCase(), value]),
    );
    expect(headerMap.get("cache-control")).toContain("private");
    expect(headerMap.get("cache-control")).toContain("no-store");
    expect(headerMap.get("cdn-cache-control")).toBe("no-store");
    expect(headerMap.get("cloudflare-cdn-cache-control")).toBe("no-store");
  });

  it("keeps alternate URLs disabled, with production crons and no staging env or secrets in Wrangler configs", async () => {
    const read = async (path: string) =>
      JSON.parse(
        stripJsoncComments(await readFile(resolve(__dirname, "../..", path), "utf8")),
      ) as Record<string, unknown> & {
        vars?: Record<string, unknown>;
        triggers?: { crons: string[] };
        env?: Record<string, { triggers?: { crons: string[] } }>;
      };
    const appCfg = await read("wrangler.jsonc");
    const expectedCrons = ["0 0 * * *", "15 12,14,16,18,20,22 * * MON-FRI"];

    expect(appCfg.workers_dev).toBe(false);
    expect(appCfg.preview_urls).toBe(false);
    expect(appCfg.routes).toBeUndefined();
    expect(appCfg.vars?.CF_ACCESS_CLIENT_SECRET).toBeUndefined();

    expect(appCfg.vars).toEqual({ CURRENCIES: "USD,BRL", NRA_TAX: "0.30" });
    expect(appCfg.triggers?.crons).toEqual(expectedCrons);
    expect(appCfg.env?.staging).toBeUndefined();
    expect(appCfg.env?.production?.triggers?.crons).toEqual(expectedCrons);
  });
});
