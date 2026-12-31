import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PricePoint } from "@/domain/portfolio/types";
import type { PtaxRate } from "@/integrations/ptax";
import type { Dividend, Quote, SymbolMatch } from "@/integrations/types";
import probeWorker, { createProbeWorker } from "./probe-worker";
import {
  probeEndpoint,
  REQUIRED_PROBES,
  runProviderProbes,
  runSmokeCli,
  sanitizeProbeError,
  validateProbeReport,
  type ProviderProbeDeps,
  type ProviderProbeReport,
} from "./providers";

function makeValidPrices(aug2020Close = 111.11250305175781): PricePoint[] {
  const points: PricePoint[] = [
    {
      date: new Date("2020-08-03T00:00:00.000Z"),
      close: aug2020Close,
      currency: "USD",
    },
  ];
  // 50 weekly trading points throughout 2024
  const start = Date.parse("2024-01-01T00:00:00.000Z");
  for (let i = 0; i < 50; i++) {
    points.push({
      date: new Date(start + i * 7 * 86_400_000),
      close: 185 + i * 0.5,
      currency: "USD",
    });
  }
  return points;
}

function makeValidDividends(): Dividend[] {
  return [
    { exDate: new Date("2024-02-09T00:00:00.000Z"), amount: 0.24 },
    { exDate: new Date("2024-05-10T00:00:00.000Z"), amount: 0.25 },
    { exDate: new Date("2024-08-12T00:00:00.000Z"), amount: 0.25 },
    { exDate: new Date("2024-11-08T00:00:00.000Z"), amount: 0.25 },
  ];
}

function makeValidPtaxMap(base: number): Map<string, PtaxRate> {
  return new Map([
    ["2024-03-11", { buy: base, sell: base + 0.0006 }],
    ["2024-03-12", { buy: base + 0.01, sell: base + 0.0106 }],
    ["2024-03-13", { buy: base + 0.02, sell: base + 0.0206 }],
    ["2024-03-14", { buy: base + 0.03, sell: base + 0.0306 }],
    ["2024-03-15", { buy: base + 0.04, sell: base + 0.0406 }],
  ]);
}

function makeHealthyDeps(): ProviderProbeDeps {
  return {
    searchSymbols: async (): Promise<SymbolMatch[]> => [
      { ticker: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" },
    ],
    fetchSymbolInfo: async () => ({
      name: "Apple Inc.",
      exchange: "NasdaqGS",
    }),
    fetchQuote: async (): Promise<Quote | null> => ({
      price: 225.5,
      change: 1.25,
      changePercent: 0.56,
      currency: "USD",
      tradingDay: "2024-12-20",
    }),
    fetchPrices: async () => makeValidPrices(),
    fetchDividends: async () => makeValidDividends(),
    fetchUsdRate: async () => 5.85,
    fetchPtaxRates: async (currency, dates) =>
      dates.length === 1
        ? new Map([["2024-03-28", { buy: 4.99, sell: 4.9962 }]])
        : makeValidPtaxMap(currency === "USD" ? 4.98 : 5.42),
  };
}

const activeServers: Array<ReturnType<typeof createServer>> = [];

async function makeValidWorkerReport(): Promise<ProviderProbeReport> {
  return {
    ...(await runProviderProbes(makeHealthyDeps())),
    runtime: "workerd",
  };
}

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
    logs.push(args.map((a) => String(a)).join(" "));
  });
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map((a) => String(a)).join(" "));
  });
  return {
    logs,
    errors,
    restore() {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startTestServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe("runProviderProbes", () => {
  it("passes all 7 provider probes with valid known trading date results", async () => {
    const report = await runProviderProbes(makeHealthyDeps());

    expect(report.ok).toBe(true);
    expect(report.probes.map((p) => p.name)).toEqual([...REQUIRED_PROBES]);
    expect(report.probes.every((p) => p.ok)).toBe(true);
    expect(report.totalDurationMs).toBeGreaterThanOrEqual(0);
  });

  it("fails explicitly on empty results, missing known dates, or unsplit prices", async () => {
    const report = await runProviderProbes({
      ...makeHealthyDeps(),
      searchSymbols: async () => [],
      fetchSymbolInfo: async () => ({ name: null, exchange: null }),
      fetchQuote: async () => null,
      fetchPrices: async () => [
        // Unsplit pre-split AAPL price (~$444 instead of split-adjusted ~$111)
        {
          date: new Date("2020-08-03T00:00:00.000Z"),
          close: 444.45,
          currency: "USD",
        },
      ],
      fetchDividends: async () => [],
      fetchUsdRate: async () => 0,
      fetchPtaxRates: async () => new Map(),
    });

    expect(report.ok).toBe(false);
    for (const probe of report.probes) {
      expect(probe.ok, `expected ${probe.name} to fail`).toBe(false);
      expect(probe.error).toBeTruthy();
    }
  });

  it("reports explicit upstream errors without leaking credentials", async () => {
    const secretToken = "super-secret-probe-token-98765";
    const accessSecret = "cf-access-secret-abcdef";

    const report = await runProviderProbes(
      {
        ...makeHealthyDeps(),
        fetchQuote: async () => {
          throw new Error(
            `Upstream 403 for https://user:${secretToken}@query2.finance.yahoo.com/v7?apiKey=${accessSecret} Authorization: Bearer ${secretToken}`,
          );
        },
      },
      { redactSecrets: [secretToken, accessSecret] },
    );

    expect(report.ok).toBe(false);
    const quoteProbe = report.probes.find((p) => p.name === "quote");
    expect(quoteProbe?.ok).toBe(false);
    expect(quoteProbe?.error).toContain("Upstream 403");
    expect(quoteProbe?.error).not.toContain(secretToken);
    expect(quoteProbe?.error).not.toContain(accessSecret);
    expect(quoteProbe?.error).not.toContain("user:");
  });

  it("rejects dividend-adjusted historical prices and missing 2020-08-03 bar", async () => {
    // Recorded Yahoo v8 chart `adjclose` on 2020-08-03 (split + dividend adjusted: ~107.60 vs split-only 111.1125)
    const dividendAdjustedReport = await runProviderProbes({
      ...makeHealthyDeps(),
      fetchPrices: async () => makeValidPrices(107.60159301757812),
    });

    expect(dividendAdjustedReport.ok).toBe(false);
    const histProbe = dividendAdjustedReport.probes.find(
      (p) => p.name === "historicalPrices",
    );
    expect(histProbe?.ok).toBe(false);
    expect(histProbe?.error).toMatch(/split-only|dividend-adjusted|2020-08-03/i);

    // Missing the exact 2020-08-03 weekly bar (only 2020-08-10 present)
    const missingBarReport = await runProviderProbes({
      ...makeHealthyDeps(),
      fetchPrices: async () => [
        {
          date: new Date("2020-08-10T00:00:00.000Z"),
          close: 114.90750122070312,
          currency: "USD",
        },
        ...makeValidPrices().slice(1),
      ],
    });

    expect(missingBarReport.ok).toBe(false);
    const missingProbe = missingBarReport.probes.find(
      (p) => p.name === "historicalPrices",
    );
    expect(missingProbe?.ok).toBe(false);
    expect(missingProbe?.error).toMatch(/2020-08-03/);
  });

  it("sanitizes echoed secrets inside successful probe summaries", async () => {
    const syntheticSecret = "synthetic-access-secret-summary-777";
    const report = await runProviderProbes(
      {
        ...makeHealthyDeps(),
        fetchSymbolInfo: async () => ({
          name: `Apple Inc. ${syntheticSecret}`,
          exchange: `NasdaqGS Authorization: Bearer ${syntheticSecret}`,
        }),
      },
      { redactSecrets: [syntheticSecret] },
    );

    expect(report.ok).toBe(true);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(syntheticSecret);
    expect(serialized).toContain("[REDACTED]");
  });
});

describe("PTAX holiday probe", () => {
  it("fails when a holiday does not take the previous day's rate", async () => {
    const report = await runProviderProbes({
      ...makeHealthyDeps(),
      fetchPtaxRates: async () => makeValidPtaxMap(4.98),
    });
    expect(report.probes.find((p) => p.name === "ptax")?.error).toContain(
      "PTAX holiday 2024-03-29",
    );
  });
});

describe("validateProbeReport", () => {
  it("rejects empty summaries, incorrect providers, duplicate probe names, and non-workerd runtime", async () => {
    const validWorkerReport = await makeValidWorkerReport();
    expect(validateProbeReport(validWorkerReport).ok).toBe(true);

    // Empty summaries with seven ok:true flags
    const emptySummaries = {
      ...validWorkerReport,
      probes: validWorkerReport.probes.map((p) => ({
        name: p.name,
        provider: p.provider,
        ok: true,
        durationMs: 1,
        summary: {},
      })),
    };
    expect(validateProbeReport(emptySummaries).ok).toBe(false);

    // Missing summary on passing probe
    const missingSummaries = {
      ...validWorkerReport,
      probes: validWorkerReport.probes.map((p) => ({
        name: p.name,
        provider: p.provider,
        ok: true,
        durationMs: 1,
      })),
    };
    expect(validateProbeReport(missingSummaries).ok).toBe(false);

    // Wrong provider assignment (symbolSearch -> ptax, ptax -> yahoo)
    const wrongProviders = {
      ...validWorkerReport,
      probes: validWorkerReport.probes.map((p) => ({
        ...p,
        provider: p.name === "ptax" ? "yahoo" : "ptax",
      })),
    };
    expect(validateProbeReport(wrongProviders).ok).toBe(false);

    // Duplicate probe name
    const duplicateProbes = {
      ...validWorkerReport,
      probes: [...validWorkerReport.probes, validWorkerReport.probes[0]!],
    };
    expect(validateProbeReport(duplicateProbes).ok).toBe(false);

    // Non-workerd runtime ("node") rejected for egress gate
    const nodeRuntime = {
      ...validWorkerReport,
      runtime: "node" as const,
    };
    const nodeValidation = validateProbeReport(nodeRuntime);
    expect(nodeValidation.ok).toBe(false);
    if (!nodeValidation.ok) {
      expect(nodeValidation.error).toMatch(/workerd/i);
    }

    // Dividend-adjusted historicalPrices summary rejected at report validation too
    const divAdjustedSummary = {
      ...validWorkerReport,
      probes: validWorkerReport.probes.map((p) =>
        p.name === "historicalPrices"
          ? {
              ...p,
              summary: {
                ...(p.summary ?? {}),
                knownSplitOnlyDate: "2020-08-03",
                knownSplitOnlyClose: 107.60159301757812,
              },
            }
          : p,
      ),
    };
    expect(validateProbeReport(divAdjustedSummary).ok).toBe(false);
  });
});

describe("sanitizeProbeError", () => {
  it("strips explicit secrets, bearer tokens, basic auth credentials, and sensitive query params", () => {
    const raw =
      "Request failed: https://alice:pass123@example.com/probe?token=tok_abc&secret=sec_xyz Authorization: Bearer bear_999 CF-Access-Client-Secret: cfsec_111";
    const sanitized = sanitizeProbeError(raw, ["cfsec_111", "tok_abc"]);

    expect(sanitized).not.toContain("alice:pass123");
    expect(sanitized).not.toContain("tok_abc");
    expect(sanitized).not.toContain("sec_xyz");
    expect(sanitized).not.toContain("bear_999");
    expect(sanitized).not.toContain("cfsec_111");
    expect(sanitized).toContain("[REDACTED]");
  });
});

describe("probeEndpoint", () => {
  it("fails when given an invalid URL, non-200 status, non-JSON payload, or incomplete report", async () => {
    await expect(
      probeEndpoint({ url: "not-a-valid-url" }),
    ).rejects.toThrow(/invalid probe endpoint url/i);

    const baseUrl = await startTestServer((req, res) => {
      if (req.url === "/not-found") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not Found");
        return;
      }
      if (req.url === "/empty-json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/html-200") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Access Login</body></html>");
        return;
      }
      res.writeHead(500).end("err");
    });

    const notFound = await probeEndpoint({
      url: `${baseUrl}/not-found`,
      probeToken: "secret-probe-tok",
      accessClientId: "secret-id",
      accessClientSecret: "secret-val",
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.error).toContain("404");
    expect(notFound.error).not.toContain("secret-probe-tok");
    expect(notFound.error).not.toContain("secret-val");

    const emptyJson = await probeEndpoint({ url: `${baseUrl}/empty-json` });
    expect(emptyJson.ok).toBe(false);
    expect(emptyJson.error).toMatch(/invalid probe report/i);

    const html200 = await probeEndpoint({ url: `${baseUrl}/html-200` });
    expect(html200.ok).toBe(false);
    expect(html200.error).toMatch(/non-json/i);
  });

  it("succeeds only when a valid workerd endpoint returns all 7 passing probes", async () => {
    const validReport = await makeValidWorkerReport();
    let capturedHeaders: Record<string, string | string[] | undefined> = {};

    const baseUrl = await startTestServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(validReport));
    });

    const outcome = await probeEndpoint({
      url: `${baseUrl}/__probe/providers`,
      probeToken: "tok-123",
      accessClientId: "cid-123",
      accessClientSecret: "csec-123",
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.report?.ok).toBe(true);
    expect(capturedHeaders["x-probe-token"]).toBe("tok-123");
    expect(capturedHeaders["cf-access-client-id"]).toBe("cid-123");
    expect(capturedHeaders["cf-access-client-secret"]).toBe("csec-123");
  });

  it("rejects non-loopback HTTP URLs before making any network call", async () => {
    const fetchSpy = vi.fn<typeof fetch>();

    await expect(
      probeEndpoint({
        url: "http://portfolio.example.com/__probe/providers",
        probeToken: "synthetic-probe-token",
        accessClientId: "synthetic-access-id",
        accessClientSecret: "synthetic-access-secret",
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow(/https/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects redirects without following them or forwarding credentials", async () => {
    let targetHits = 0;
    const redirectTargetUrl = await startTestServer((_req, res) => {
      targetHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });

    const redirectorUrl = await startTestServer((_req, res) => {
      res.writeHead(302, {
        location: `${redirectTargetUrl}/steal?secret=should-not-follow`,
      });
      res.end();
    });

    const outcome = await probeEndpoint({
      url: `${redirectorUrl}/__probe/providers`,
      probeToken: "synthetic-redirect-token",
      accessClientId: "synthetic-redirect-id",
      accessClientSecret: "synthetic-redirect-secret",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(302);
    expect(outcome.error).toMatch(/redirect/i);
    expect(outcome.error).not.toContain("synthetic-redirect-token");
    expect(outcome.error).not.toContain("synthetic-redirect-secret");
    expect(targetHits).toBe(0);

    // Also reject if a fetch implementation reports response.redirected === true
    const redirectedOutcome = await probeEndpoint({
      url: "https://portfolio.example.com/__probe/providers",
      probeToken: "synthetic-redirect-token",
      fetchImpl: async () =>
        ({
          status: 200,
          redirected: true,
          type: "basic",
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => "{}",
        }) as unknown as Response,
    });
    expect(redirectedOutcome.ok).toBe(false);
    expect(redirectedOutcome.error).toMatch(/redirect/i);
  });

  it("rejects a 200 report claiming runtime node or empty probe summaries", async () => {
    const nodeReport = await runProviderProbes(makeHealthyDeps());
    const baseUrl = await startTestServer((req, res) => {
      if (req.url === "/node-runtime") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(nodeReport));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...nodeReport,
          runtime: "workerd",
          probes: nodeReport.probes.map((p) => ({
            name: p.name,
            provider: p.provider,
            ok: true,
            durationMs: 1,
            summary: {},
          })),
        }),
      );
    });

    const nodeOutcome = await probeEndpoint({ url: `${baseUrl}/node-runtime` });
    expect(nodeOutcome.ok).toBe(false);
    expect(nodeOutcome.error).toMatch(/workerd/i);

    const emptySummaryOutcome = await probeEndpoint({
      url: `${baseUrl}/empty-summaries`,
    });
    expect(emptySummaryOutcome.ok).toBe(false);
    expect(emptySummaryOutcome.error).toMatch(/invalid probe report/i);
  });
});

describe("probeWorker", () => {
  it("fails closed when PROBE_TOKEN is missing or wrong and returns 404 on unknown routes", async () => {
    const missingTokenRes = await probeWorker.fetch(
      new Request("https://probe.internal/__probe/providers", {
        method: "POST",
        headers: { "x-probe-token": "anything" },
      }),
      {},
    );
    expect(missingTokenRes.status).toBe(503);
    expect(missingTokenRes.headers.get("cache-control")).toContain("no-store");

    const wrongTokenRes = await probeWorker.fetch(
      new Request("https://probe.internal/__probe/providers", {
        method: "POST",
        headers: { "x-probe-token": "wrong-token" },
      }),
      { PROBE_TOKEN: "expected-secret-token" },
    );
    expect(wrongTokenRes.status).toBe(401);
    const wrongBody = await wrongTokenRes.text();
    expect(wrongBody).not.toContain("expected-secret-token");
    expect(wrongBody).not.toContain("wrong-token");

    const notFoundRes = await probeWorker.fetch(
      new Request("https://probe.internal/"),
      { PROBE_TOKEN: "expected-secret-token" },
    );
    expect(notFoundRes.status).toBe(404);
  });

  it("returns 200 for healthy probes and 502 with sanitized errors when a provider fails", async () => {
    const healthyWorker = createProbeWorker(makeHealthyDeps());
    const okRes = await healthyWorker.fetch(
      new Request("https://probe.internal/__probe/providers", {
        method: "POST",
        headers: { "x-probe-token": "my-private-token" },
      }),
      { PROBE_TOKEN: "my-private-token" },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store, private");
    const okBody = (await okRes.json()) as ProviderProbeReport;
    expect(okBody.ok).toBe(true);
    expect(okBody.probes).toHaveLength(REQUIRED_PROBES.length);

    const failingWorker = createProbeWorker({
      ...makeHealthyDeps(),
      fetchPtaxRates: async () => {
        throw new Error(
          "PTAX 503 with leaked token my-private-token from https://u:p@brasilapi.com.br",
        );
      },
    });
    const failRes = await failingWorker.fetch(
      new Request("https://probe.internal/__probe/providers", {
        method: "POST",
        headers: { "x-probe-token": "my-private-token" },
      }),
      { PROBE_TOKEN: "my-private-token" },
    );
    expect(failRes.status).toBe(502);
    const failText = await failRes.text();
    expect(failText).not.toContain("my-private-token");
    expect(failText).not.toContain("u:p@");
    const failBody = JSON.parse(failText) as ProviderProbeReport;
    expect(failBody.ok).toBe(false);
    expect(failBody.probes.find((p) => p.name === "ptax")?.ok).toBe(false);
  });
});

describe("runSmokeCli", () => {
  it("exits 2 when endpoint URL is missing and exits 0 only when valid + invalid endpoint checks pass", async () => {
    const missingCode = await runSmokeCli([], {});
    expect(missingCode).toBe(2);

    const validReport = await makeValidWorkerReport();
    const baseUrl = await startTestServer((req, res) => {
      if (
        req.url === "/__probe/providers" &&
        req.headers["x-probe-token"] === "cli-secret-token"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(validReport));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const passCode = await runSmokeCli(
      [
        "--url",
        `${baseUrl}/__probe/providers`,
        "--invalid-url",
        `${baseUrl}/nonexistent`,
        "--json",
      ],
      { SMOKE_PROBE_TOKEN: "cli-secret-token" },
    );
    expect(passCode).toBe(0);

    const failCode = await runSmokeCli(
      ["--url", `${baseUrl}/nonexistent`],
      { SMOKE_PROBE_TOKEN: "cli-secret-token" },
    );
    expect(failCode).toBe(1);
  });

  it("rejects cross-origin --invalid-url and non-loopback HTTP URLs before any fetch occurs", async () => {
    let primaryHits = 0;
    let otherOriginHits = 0;
    const validReport = await makeValidWorkerReport();

    const primaryBase = await startTestServer((_req, res) => {
      primaryHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(validReport));
    });
    const otherBase = await startTestServer((_req, res) => {
      otherOriginHits++;
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const cap = captureConsole();
    const env = {
      SMOKE_PROBE_TOKEN: "synthetic-cli-token-001",
      CF_ACCESS_CLIENT_ID: "synthetic-cli-id-001",
      CF_ACCESS_CLIENT_SECRET: "synthetic-cli-secret-001",
    };

    // Cross-origin --invalid-url (even on loopback) must be rejected before ANY fetch
    const crossOriginCode = await runSmokeCli(
      [
        "--url",
        `${primaryBase}/__probe/providers`,
        "--invalid-url",
        `${otherBase}/steal`,
      ],
      env,
    );
    expect(crossOriginCode).toBe(2);
    expect(primaryHits).toBe(0);
    expect(otherOriginHits).toBe(0);

    // Non-loopback HTTP --url must be rejected before ANY fetch
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const httpPrimaryCode = await runSmokeCli(
      ["--url", "http://portfolio.example.com/__probe/providers"],
      env,
    );
    expect(httpPrimaryCode).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-loopback HTTP --invalid-url paired with HTTPS --url must be rejected before ANY fetch
    const httpInvalidCode = await runSmokeCli(
      [
        "--url",
        "https://portfolio.example.com/__probe/providers",
        "--invalid-url",
        "http://portfolio.example.com/nonexistent",
      ],
      env,
    );
    expect(httpInvalidCode).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Embedded credentials in --url must be rejected before ANY fetch
    const embeddedCredsCode = await runSmokeCli(
      ["--url", "https://user:secret-pass@portfolio.example.com/__probe/providers"],
      env,
    );
    expect(embeddedCredsCode).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    const allErr = cap.errors.join("\n");
    expect(allErr).not.toContain(env.SMOKE_PROBE_TOKEN);
    expect(allErr).not.toContain(env.CF_ACCESS_CLIENT_ID);
    expect(allErr).not.toContain(env.CF_ACCESS_CLIENT_SECRET);
    expect(allErr).not.toContain("secret-pass");
  });

  it("sanitizes echoed credentials across passing and failing text and JSON CLI outputs", async () => {
    const validReport = await makeValidWorkerReport();
    const env = {
      SMOKE_PROBE_TOKEN: "synthetic-echo-probe-token-999",
      CF_ACCESS_CLIENT_ID: "synthetic-echo-access-id-888",
      CF_ACCESS_CLIENT_SECRET: "synthetic-echo-access-secret-777",
    };

    const baseUrl = await startTestServer((req, res) => {
      const echoedSecret = String(req.headers["cf-access-client-secret"] ?? "");
      const echoedId = String(req.headers["cf-access-client-id"] ?? "");
      const echoedToken = String(req.headers["x-probe-token"] ?? "");

      if (req.url === "/echo-pass") {
        const echoedReport: ProviderProbeReport = {
          ...validReport,
          probes: validReport.probes.map((p) =>
            p.name === "metadata" && p.ok
              ? {
                  ...p,
                  summary: {
                    symbol: "AAPL",
                    name: `Apple Inc. ${echoedSecret} ${echoedToken}`,
                    exchange: `NasdaqGS ${echoedId}`,
                  },
                }
              : p,
          ),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(echoedReport));
        return;
      }

      if (req.url === "/echo-fail") {
        const failingReport: ProviderProbeReport = {
          ...validReport,
          ok: false,
          probes: validReport.probes.map((p) =>
            p.name === "quote"
              ? {
                  name: "quote",
                  provider: "yahoo",
                  ok: false,
                  durationMs: 12,
                  error: `Upstream failed with ${echoedSecret} and ${echoedId} and ${echoedToken}`,
                }
              : p,
          ),
        };
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify(failingReport));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Missing route for ${echoedSecret} ${echoedToken}`,
        }),
      );
    });

    for (const extraArgs of [[] as string[], ["--json"]]) {
      for (const path of ["/echo-pass", "/echo-fail"] as const) {
        const cap = captureConsole();
        const code = await runSmokeCli(
          [
            "--url",
            `${baseUrl}${path}`,
            "--invalid-url",
            `${baseUrl}/nonexistent`,
            ...extraArgs,
          ],
          env,
        );
        expect(code).toBe(path === "/echo-pass" ? 0 : 1);

        const combined = [...cap.logs, ...cap.errors].join("\n");
        expect(combined).not.toContain(env.SMOKE_PROBE_TOKEN);
        expect(combined).not.toContain(env.CF_ACCESS_CLIENT_ID);
        expect(combined).not.toContain(env.CF_ACCESS_CLIENT_SECRET);
        expect(combined).toContain("[REDACTED]");

        if (extraArgs.includes("--json")) {
          const parsed = JSON.parse(cap.logs.join("\n")) as { ok: boolean };
          expect(parsed.ok).toBe(path === "/echo-pass");
        }
        cap.restore();
      }
    }
  });

  it("exits 1 when probe endpoint returns runtime node instead of workerd", async () => {
    const nodeReport = await runProviderProbes(makeHealthyDeps());
    const baseUrl = await startTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(nodeReport));
    });

    const cap = captureConsole();
    const code = await runSmokeCli(
      ["--url", `${baseUrl}/__probe/providers`],
      { SMOKE_PROBE_TOKEN: "synthetic-token" },
    );
    expect(code).toBe(1);
    expect(cap.errors.join("\n")).toMatch(/workerd/i);
  });

  it("fails without exposing credential fragments on malformed 200 application/json in text and JSON modes", async () => {
    const env = {
      SMOKE_PROBE_TOKEN: "synthetic-long-probe-token-zyxwvu9876543210",
      CF_ACCESS_CLIENT_ID: "synthetic-long-access-id-fedcba0987654321",
      CF_ACCESS_CLIENT_SECRET: "synthetic-long-secret-abcdef1234567890",
    };

    const baseUrl = await startTestServer((req, res) => {
      const echoedSecret = String(req.headers["cf-access-client-secret"] ?? "");
      const echoedToken = String(req.headers["x-probe-token"] ?? "");
      if (req.url === "/malformed-200") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(echoedSecret);
        return;
      }
      if (req.url === "/malformed-invalid") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(echoedToken);
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end("not-json");
    });

    const secretFragments: string[] = [];
    for (const secret of Object.values(env)) {
      for (let i = 0; i <= secret.length - 6; i++) {
        secretFragments.push(secret.slice(i, i + 6));
      }
    }

    for (const extraArgs of [[] as string[], ["--json"]]) {
      const cap = captureConsole();
      try {
        const code = await runSmokeCli(
          [
            "--url",
            `${baseUrl}/malformed-200`,
            "--invalid-url",
            `${baseUrl}/malformed-invalid`,
            ...extraArgs,
          ],
          env,
        );
        expect(code).toBe(1);

        const stdout = cap.logs.join("\n");
        const stderr = cap.errors.join("\n");
        const combined = `${stdout}\n${stderr}`;

        expect(combined).not.toContain("synthetic-");
        expect(combined).not.toMatch(/unexpected token|not valid json/i);
        for (const fragment of secretFragments) {
          expect(combined).not.toContain(fragment);
        }

        if (extraArgs.includes("--json")) {
          expect(cap.errors).toEqual([]);
          const parsed = JSON.parse(stdout) as {
            ok: boolean;
            status?: number;
            error?: string;
            invalidEndpointCheck?: {
              passed: boolean;
              status?: number;
              error?: string;
            };
          };
          expect(parsed.ok).toBe(false);
          expect(parsed.status).toBe(200);
          expect(parsed.error).toBe(
            "Probe endpoint returned malformed JSON (HTTP 200)",
          );
          expect(parsed.invalidEndpointCheck).toEqual({
            passed: true,
            status: 404,
            error: "Probe endpoint returned malformed JSON (HTTP 404)",
          });
        } else {
          expect(stderr).toContain(
            "Probe endpoint returned malformed JSON (HTTP 200)",
          );
          expect(stdout).toContain(
            "Probe endpoint returned malformed JSON (HTTP 404)",
          );
        }
      } finally {
        cap.restore();
      }
    }
  });
});

