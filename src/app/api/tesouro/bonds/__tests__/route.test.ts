import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findTesouroBonds, findTesouroLatestDate } from "@/data/tesouro";
import { GET } from "../route";

vi.mock("@/data/tesouro", () => ({
  findTesouroBonds: vi.fn(),
  findTesouroLatestDate: vi.fn(),
}));

const stored = {
  id: "abc123",
  title: "Tesouro IPCA+ 2035",
  maturityDate: "2035-05-15",
  baseDate: "2025-12-02",
  taxaCompra: 6.4,
  puCompra: 2425.9,
  puBase: 2413.2,
  taxaVenda: null,
  puVenda: null,
  updatedAt: new Date(),
};

const get = (query = "") =>
  GET(new Request(`http://localhost/api/tesouro/bonds${query}`));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: new Date("2025-12-02T18:00:00Z"), toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(findTesouroBonds).mockResolvedValue([stored]);
  vi.mocked(findTesouroLatestDate).mockResolvedValue("2025-12-02");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/tesouro/bonds", () => {
  it("returns the bond list with current freshness headers", async () => {
    const res = await get("?q=IPCA%2B&type=compra");

    expect(findTesouroBonds).toHaveBeenCalledWith({ title: "IPCA+" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("current");
    expect(res.headers.get("X-Tesouro-Latest-Date")).toBe("2025-12-02");
    expect(res.headers.get("X-Tesouro-Stale-Reason")).toBeNull();
    expect(res.headers.get("X-Tesouro-Warning")).toBeNull();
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

  it("says when the stored quotes are stale", async () => {
    vi.mocked(findTesouroLatestDate).mockResolvedValue("2025-11-28");
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("stale");
    expect(res.headers.get("X-Tesouro-Latest-Date")).toBe("2025-11-28");
    expect(res.headers.get("X-Tesouro-Stale-Reason")).toContain("2025-11-28");
    expect(res.headers.get("X-Tesouro-Warning")).toContain("2025-11-28");
    expect(await res.json()).toHaveLength(1);
  });

  it("returns an empty list when nothing matches", async () => {
    vi.mocked(findTesouroBonds).mockResolvedValue([]);
    const res = await get("?q=Nonexistent");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Tesouro-Status")).toBe("current");
    expect(await res.json()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["before the first sync", () => vi.mocked(findTesouroLatestDate).mockResolvedValue(null)],
    ["when the database fails", () => vi.mocked(findTesouroBonds).mockRejectedValue(new Error("down"))],
  ])("answers 502 unavailable %s", async (_name, breakIt) => {
    breakIt();
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.headers.get("X-Tesouro-Status")).toBe("unavailable");
    expect(await res.json()).toEqual({ error: "Failed to fetch bond quotes" });
  });
});
