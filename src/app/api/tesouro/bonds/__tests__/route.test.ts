import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTesouroBonds } from "@/integrations/tesouro/client";
import { GET } from "../route";

vi.mock("@/integrations/tesouro/client", () => ({
  fetchTesouroBonds: vi.fn(),
}));

const mockFetchTesouroBonds = vi.mocked(fetchTesouroBonds);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/tesouro/bonds", () => {
  it("returns bond list with current freshness headers", async () => {
    mockFetchTesouroBonds.mockResolvedValue({
      meta: {
        page: 1,
        limit: 50,
        total: 1,
        totalPages: 1,
        source: "compra",
        fileDate: "2025-12-02",
        status: "current",
        stale: false,
      },
      data: [
        {
          id: "abc123",
          type: "Tesouro IPCA+ 2035",
          maturityDate: "2035-05-15",
          baseDate: "2025-12-02",
          taxaCompra: 6.4,
          puCompra: 2425.9,
          puBase: 2413.2,
        },
      ],
    });

    const res = await GET(
      new Request("http://localhost/api/tesouro/bonds?q=IPCA%2B&type=compra"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("current");
    expect(res.headers.get("X-Tesouro-Latest-Date")).toBe("2025-12-02");
    expect(res.headers.get("X-Tesouro-Stale-Reason")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual([
      {
        id: "abc123",
        title: "Tesouro IPCA+ 2035",
        maturityDate: "2035-05-15",
        baseDate: "2025-12-02",
        puCompra: 2425.9,
        taxaCompra: 6.4,
      },
    ]);
  });

  it("surfaces explicit stale headers when active release is outdated", async () => {
    mockFetchTesouroBonds.mockResolvedValue({
      meta: {
        page: 1,
        limit: 50,
        total: 1,
        totalPages: 1,
        source: "compra",
        fileDate: "2025-11-28",
        status: "stale",
        stale: true,
        staleReason:
          "Tesouro Direto data is stale (latest quote date: 2025-11-28; expected at least 2025-12-02).",
      },
      data: [
        {
          id: "abc123",
          type: "Tesouro Selic 2029",
          maturityDate: "2029-03-01",
          baseDate: "2025-11-28",
          taxaCompra: 0.1,
          puCompra: 15000.5,
          puBase: 14950,
        },
      ],
    });

    const res = await GET(new Request("http://localhost/api/tesouro/bonds"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("stale");
    expect(res.headers.get("X-Tesouro-Latest-Date")).toBe("2025-11-28");
    expect(res.headers.get("X-Tesouro-Stale-Reason")).toContain("2025-11-28");
    expect(await res.json()).toHaveLength(1);
  });

  it("returns 200 empty array for genuine empty search results", async () => {
    mockFetchTesouroBonds.mockResolvedValue({
      meta: {
        page: 1,
        limit: 50,
        total: 0,
        totalPages: 0,
        source: "compra",
        fileDate: "2025-12-02",
        status: "current",
        stale: false,
      },
      data: [],
    });

    const res = await GET(
      new Request("http://localhost/api/tesouro/bonds?q=Nonexistent"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("current");
    expect(await res.json()).toEqual([]);
  });

  it("returns 502 with unavailable status when R2 storage throws", async () => {
    mockFetchTesouroBonds.mockRejectedValue(
      new Error("active.json is missing"),
    );

    const res = await GET(new Request("http://localhost/api/tesouro/bonds"));
    expect(res.status).toBe(502);
    expect(res.headers.get("X-Tesouro-Status")).toBe("unavailable");
    expect(await res.json()).toEqual({ error: "Failed to fetch bond quotes" });
  });

  it("surfaces partial status and ASCII-safe warning headers when unmatured bonds are missing latest quotes", async () => {
    mockFetchTesouroBonds.mockResolvedValue({
      meta: {
        page: 1,
        limit: 50,
        total: 1,
        totalPages: 1,
        source: "compra",
        fileDate: "2025-12-02",
        status: "partial",
        stale: false,
        incomplete: true,
        missingCurrentCount: 2,
        warning:
          "Tesouro Direto release for 2025-12-02 is missing latest quotes for 2 unmatured bonds (Tesouro Pré-fixado 2029, Tesouro IPCA+ 2035).",
      },
      data: [
        {
          id: "abc123",
          type: "Tesouro Selic 2029",
          maturityDate: "2029-03-01",
          baseDate: "2025-12-02",
          taxaCompra: 0.1,
          puCompra: 15000.5,
          puBase: 14950,
        },
      ],
    });

    const res = await GET(new Request("http://localhost/api/tesouro/bonds"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("partial");
    expect(res.headers.get("X-Tesouro-Latest-Date")).toBe("2025-12-02");
    expect(res.headers.get("X-Tesouro-Missing-Count")).toBe("2");
    expect(res.headers.get("X-Tesouro-Warning")).toContain("Pre-fixado 2029");
    expect(await res.json()).toHaveLength(1);
  });
});
