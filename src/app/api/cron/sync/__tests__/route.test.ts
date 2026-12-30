import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { syncAll, type SyncReport } from "@/services/sync";
import { runScheduledSync, ScheduledSyncError } from "../../../../../../workers/sync";
import { POST } from "../route";

vi.mock("@/services/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/sync")>();
  return { ...actual, syncAll: vi.fn() };
});

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

const okReport: SyncReport = {
  dividends: { inserted: 1, skipped: 0, errors: [] },
  prices: { synced: 2, errors: [] },
  ptaxSync: { synced: 1, skipped: 0, errors: [] },
  ptaxBackfill: { updated: 1, skipped: 0 },
};

const partialStepReport: SyncReport = {
  dividends: { inserted: 0, skipped: 0, errors: [] },
  prices: { synced: 0, errors: [] },
  ptaxSync: { synced: 0, skipped: 0, errors: [] },
  ptaxBackfill: { error: "Error: boom" },
};

function post(
  authorization?: string,
  options?: { url?: string; headers?: Record<string, string> },
) {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
  if (authorization !== undefined) {
    headers.authorization = authorization;
  }
  return POST(
    new NextRequest(options?.url ?? "http://localhost/api/cron/sync", {
      method: "POST",
      headers,
    }),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("CRON_INTERNAL_ONLY", "");
  vi.stubEnv("MAINTENANCE_MODE", "");
  vi.mocked(syncAll).mockResolvedValue(partialStepReport);
});

describe("POST /api/cron/sync", () => {
  it("returns the report, revalidates layout, and sets no-store + status header", async () => {
    const response = await post("Bearer s3cret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(partialStepReport);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("x-sync-status")).toBe("partial");
    expect(revalidatePath).toHaveBeenCalledWith("/", "layout");
  });

  it("accepts OpenNext-rewritten internal requests (undefined host + injected x-forwarded-proto) once ingress passed proxy", async () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "true");
    vi.mocked(syncAll).mockResolvedValue(okReport);

    // Exact shape Next.js route handlers receive after OpenNext's edge converter
    // copies missing `host` into `x-forwarded-host: undefined` and base-server.js
    // injects `x-forwarded-proto: http`.
    const response = await post("Bearer s3cret", {
      url: "https://undefined/api/cron/sync",
      headers: {
        host: "undefined",
        "x-forwarded-host": "undefined",
        "x-forwarded-proto": "http",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-sync-status")).toBe("ok");
  });

  it("accepts Next.js Node loopback requests after base-server.js injects x-forwarded-* headers", async () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "false");
    vi.mocked(syncAll).mockResolvedValue(okReport);

    const response = await post("Bearer s3cret", {
      url: "http://localhost:3005/api/cron/sync",
      headers: {
        host: "localhost:3005",
        "x-forwarded-host": "localhost:3005",
        "x-forwarded-port": "3005",
        "x-forwarded-proto": "http",
        "x-forwarded-for": "127.0.0.1",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-sync-status")).toBe("ok");
  });

  it("accepts internal service-binding host even when CRON_INTERNAL_ONLY=true", async () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "true");
    vi.mocked(syncAll).mockResolvedValue(okReport);

    const response = await post("Bearer s3cret", {
      url: "https://cron.simplefolio.internal/api/cron/sync",
      headers: {
        // OpenNext's internal middleware-to-server hop forwards host here.
        "x-forwarded-host": "cron.simplefolio.internal",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-sync-status")).toBe("ok");
  });

  it("rejects loopback host at proxy boundary when CRON_INTERNAL_ONLY=true even with valid bearer", async () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "true");
    const response = proxy(
      new NextRequest("http://localhost:8787/api/cron/sync", {
        method: "POST",
        headers: { authorization: "Bearer s3cret" },
      }),
    );
    expect(response.status).toBe(403);
    expect(syncAll).not.toHaveBeenCalled();
  });

  it.each([
    ["public hostname", { url: "https://portfolio.example.com/api/cron/sync" }],
    ["cf-ray edge header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "cf-ray": "abc123-GRU" } }],
    ["cf-connecting-ip edge header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "cf-connecting-ip": "203.0.113.10" } }],
    ["cf-access-jwt-assertion header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "cf-access-jwt-assertion": "eyJ.fake.jwt" } }],
    ["cf-access-client-id header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "cf-access-client-id": "agent-id" } }],
    ["x-forwarded-for proxy header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "x-forwarded-for": "203.0.113.10" } }],
    ["x-forwarded-host header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "x-forwarded-host": "cron.simplefolio.internal" } }],
    ["x-forwarded-proto header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "x-forwarded-proto": "https" } }],
    ["spoofed x-forwarded-host mismatch", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { "x-forwarded-host": "portfolio.example.com" } }],
    ["spoofed host mismatch", { url: "https://portfolio.example.com/api/cron/sync", headers: { host: "cron.simplefolio.internal" } }],
    ["spoofed internal marker on public host", { url: "https://portfolio.example.com/api/cron/sync", headers: { "x-internal-cron": "1" } }],
    ["browser origin header", { url: "https://cron.simplefolio.internal/api/cron/sync", headers: { origin: "https://portfolio.example.com" } }],
  ])(
    "denies public/spoofed ingress (%s) at proxy boundary even with valid bearer",
    async (_label, options: { url: string; headers?: Record<string, string> }) => {
      const response = proxy(
        new NextRequest(options.url, {
          method: "POST",
          headers: {
            ...(options.headers ?? {}),
            authorization: "Bearer s3cret",
          },
        }),
      );
      expect(response.status).toBe(403);
      expect(syncAll).not.toHaveBeenCalled();
    },
  );

  it("denies cron execution with 503 during maintenance mode", async () => {
    vi.stubEnv("MAINTENANCE_MODE", "true");
    const response = await post("Bearer s3cret", {
      url: "https://cron.simplefolio.internal/api/cron/sync",
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("x-maintenance-mode")).toBe("active");
    expect(syncAll).not.toHaveBeenCalled();
  });

  it.each([undefined, "Bearer wrong", "s3cret", "Bearer s3cret2"])(
    "rejects %s",
    async (header) => {
      expect((await post(header)).status).toBe(401);
      expect(syncAll).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "", "   "])(
    "rejects every request when CRON_SECRET is %j",
    async (secret) => {
      vi.stubEnv("CRON_SECRET", secret);
      for (const header of ["Bearer undefined", "Bearer null", "Bearer "]) {
        expect((await post(header)).status).toBe(401);
      }
      expect(syncAll).not.toHaveBeenCalled();
    },
  );

  it("never logs the CRON_SECRET value on success or failure", async () => {
    vi.stubEnv("CRON_SECRET", "ultra-secret-cron-token-9876");
    vi.mocked(syncAll).mockResolvedValue({
      ...okReport,
      ptaxSync: { error: "Error: Authorization Bearer ultra-secret-cron-token-9876 failed" },
    });

    const response = await post("Bearer ultra-secret-cron-token-9876");
    expect(response.status).toBe(200);

    const allLogs = [
      ...vi.mocked(console.log).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
      ...vi.mocked(console.error).mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
    expect(allLogs).not.toContain("ultra-secret-cron-token-9876");
  });
});

describe("runScheduledSync (workers/sync)", () => {
  function makeAppFetcher(handler: (request: Request) => Promise<Response> | Response): Fetcher {
    return {
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(handler(req));
      }),
    } as unknown as Fetcher;
  }

  it("succeeds on HTTP 200 with a clean SyncReport via internal service binding", async () => {
    vi.stubEnv("CRON_INTERNAL_ONLY", "true");
    vi.mocked(syncAll).mockResolvedValue(okReport);

    const app = makeAppFetcher((req) =>
      POST(new NextRequest(req.url, { method: req.method, headers: req.headers })),
    );

    const result = await runScheduledSync(app, "s3cret");
    expect(result).toEqual(okReport);
    expect(app.fetch).toHaveBeenCalledTimes(1);
    const sentReq = vi.mocked(app.fetch).mock.calls[0]?.[0] as Request;
    expect(sentReq.url).toBe("https://cron.simplefolio.internal/api/cron/sync");
    expect(sentReq.method).toBe("POST");
    expect(sentReq.headers.get("authorization")).toBe("Bearer s3cret");
  });

  it("succeeds and logs warning on HTTP 200 with non-fatal warnings only", async () => {
    const warningReport: SyncReport = {
      ...okReport,
      prices: { synced: 2, errors: [], warnings: ["Tesouro Direto release is stale"] },
    };
    const app = makeAppFetcher(() => Response.json(warningReport));

    const result = await runScheduledSync(app, "s3cret");
    expect(result).toEqual(warningReport);
    expect(console.warn).toHaveBeenCalled();
  });

  it.each(["", "   "])("rejects missing/empty secret %j without calling the binding", async (secret) => {
    const app = makeAppFetcher(() => Response.json(okReport));
    await expect(runScheduledSync(app, secret)).rejects.toThrow(ScheduledSyncError);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it("fails on wrong secret (HTTP 401) and never leaks the secret", async () => {
    const app = makeAppFetcher((req) =>
      POST(new NextRequest(req.url, { method: req.method, headers: req.headers })),
    );

    await expect(runScheduledSync(app, "wrong-secret-value-xyz")).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(ScheduledSyncError);
        const syncErr = err as ScheduledSyncError;
        expect(syncErr.status).toBe("failed");
        expect(syncErr.httpStatus).toBe(401);
        expect(syncErr.message).not.toContain("wrong-secret-value-xyz");
        return true;
      },
    );
  });

  it("fails on HTTP 500 or non-JSON 200 (e.g. unexpected HTML login page)", async () => {
    const app500 = makeAppFetcher(
      () => new Response("Internal Server Error", { status: 500 }),
    );
    await expect(runScheduledSync(app500, "s3cret")).rejects.toMatchObject({
      status: "failed",
      httpStatus: 500,
    });

    const appHtml = makeAppFetcher(
      () =>
        new Response("<html><body>Cloudflare Access Sign In</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    await expect(runScheduledSync(appHtml, "s3cret")).rejects.toMatchObject({
      status: "failed",
      httpStatus: 200,
    });
  });

  it("throws partial ScheduledSyncError on HTTP 200 with an individual step error", async () => {
    const app = makeAppFetcher(() => Response.json(partialStepReport));
    await expect(runScheduledSync(app, "s3cret")).rejects.toMatchObject({
      status: "partial",
      summary: {
        status: "partial",
        failedSteps: ["ptaxBackfill"],
      },
    });
  });

  it.each<[string, SyncReport]>([
    [
      "prices.errors",
      { ...okReport, prices: { synced: 1, errors: ["AAPL"] } },
    ],
    [
      "dividends.errors",
      {
        ...okReport,
        dividends: {
          inserted: 0,
          skipped: 0,
          errors: [{ symbol: "MSFT", error: "Failed to fetch dividends" }],
        },
      },
    ],
    [
      "ptaxSync.errors",
      { ...okReport, ptaxSync: { synced: 0, skipped: 0, errors: ["USD: timeout"] } },
    ],
  ])("throws partial ScheduledSyncError on HTTP 200 with non-empty %s", async (_label, badReport) => {
    const app = makeAppFetcher(() => Response.json(badReport));
    await expect(runScheduledSync(app, "s3cret")).rejects.toMatchObject({
      status: "partial",
    });
  });

  it("throws failed ScheduledSyncError when all four steps fail on HTTP 200", async () => {
    const allFailed: SyncReport = {
      prices: { error: "Error: prices" },
      dividends: { error: "Error: dividends" },
      ptaxSync: { error: "Error: ptaxSync" },
      ptaxBackfill: { error: "Error: ptaxBackfill" },
    };
    const app = makeAppFetcher(() => Response.json(allFailed));
    await expect(runScheduledSync(app, "s3cret")).rejects.toMatchObject({
      status: "failed",
      summary: {
        status: "failed",
        failedSteps: ["prices", "dividends", "ptaxSync", "ptaxBackfill"],
      },
    });
  });
});
