import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findStoredPriceStates, savePrices } from "@/data/prices";
import {
  findTesouroBondTitles,
  findTesouroLatestDate,
  replaceTesouroBonds,
} from "@/data/tesouro";
import { findTradedInstruments } from "@/data/transactions";
import { loadTesouroRelease } from "@/integrations/tesouro/client";
import { getTesouroFreshness } from "@/integrations/tesouro/freshness";
import { syncTesouroQuotes } from "../tesouro";

vi.mock("@/data/prices");
vi.mock("@/data/tesouro");
vi.mock("@/data/transactions");
vi.mock("@/integrations/tesouro/client");
vi.mock("@/integrations/tesouro/freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/integrations/tesouro/freshness")>()),
  getTesouroFreshness: vi.fn(),
}));

const bond = (symbol: string) => ({
  symbol,
  instrumentType: "BOND" as const,
  instrumentProvider: "TESOURO" as const,
  quantity: 1,
  firstTradeDate: new Date("2024-01-10"),
});
const point = { date: new Date("2024-06-10"), close: 10, currency: "BRL" };
const bonds = [{ id: "b", title: "Tesouro Selic 2029" }] as never;
const release = {
  latestBaseDate: "2024-06-11",
  latestBonds: bonds,
  heldPrices: new Map([["TESOURO_SELIC_2029", [point]], ["TESOURO_PREFIXADO_2030", [point]]]),
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(findTradedInstruments).mockResolvedValue([
    bond("TESOURO_SELIC_2029"),
    bond("TESOURO_PREFIXADO_2030"),
  ]);
  vi.mocked(findStoredPriceStates).mockResolvedValue(new Map());
  vi.useFakeTimers({ now: new Date("2024-06-12T18:00:00Z"), toFake: ["Date"] });
  vi.mocked(findTesouroLatestDate).mockResolvedValue("2024-06-10");
  vi.mocked(findTesouroBondTitles).mockResolvedValue([
    "Tesouro Selic 2029",
    "Tesouro Prefixado 2030",
  ]);
  vi.mocked(loadTesouroRelease).mockResolvedValue(release);
  vi.mocked(savePrices).mockImplementation(async (_s, _p, points) => points.length);
  // Stored quotes are behind unless a test says otherwise.
  vi.mocked(getTesouroFreshness).mockImplementation((latestDate) =>
    latestDate === "2024-06-10"
      ? { status: "stale", latestDate, reason: "behind" }
      : { status: "current", latestDate: latestDate ?? "" },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("syncTesouroQuotes", () => {
  it("downloads once for every held bond, then stores bonds and prices", async () => {
    expect(await syncTesouroQuotes("u")).toEqual({ synced: 2, errors: [] });
    expect(loadTesouroRelease).toHaveBeenCalledExactlyOnceWith(
      new Map([
        ["TESOURO_SELIC_2029", { bondName: "Tesouro Selic 2029", from: new Date("2024-01-10") }],
        ["TESOURO_PREFIXADO_2030", { bondName: "Tesouro Prefixado 2030", from: new Date("2024-01-10") }],
      ]),
    );
    expect(replaceTesouroBonds).toHaveBeenCalledExactlyOnceWith(bonds);
    expect(savePrices).toHaveBeenCalledWith("TESOURO_SELIC_2029", "TESOURO", [point], {
      replaceAll: false,
    });
  });

  it("warns when the stored quotes are stale", async () => {
    vi.mocked(getTesouroFreshness).mockReturnValue({
      status: "stale",
      latestDate: "2024-06-11",
      reason: "old",
    });
    expect(await syncTesouroQuotes("u")).toMatchObject({ synced: 2, warnings: ["old"] });
  });

  it("fails every held bond, with the reason, when the download fails", async () => {
    vi.mocked(loadTesouroRelease).mockRejectedValue(new Error("Tesouro CSV is truncated"));
    expect(await syncTesouroQuotes("u")).toEqual({
      synced: 0,
      errors: ["TESOURO_SELIC_2029", "TESOURO_PREFIXADO_2030"],
      warnings: ["Tesouro Direto quotes could not be refreshed: Tesouro CSV is truncated"],
    });
    expect(replaceTesouroBonds).not.toHaveBeenCalled();
    expect(savePrices).not.toHaveBeenCalled();
  });

  it("only warns about a failed download when no bond is held", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([]);
    vi.mocked(loadTesouroRelease).mockRejectedValue(new Error("down"));
    expect(await syncTesouroQuotes("u")).toMatchObject({ errors: [], warnings: [expect.any(String)] });
  });

  it("keeps the stored quotes when the download is older", async () => {
    vi.mocked(findTesouroLatestDate).mockResolvedValue("2024-06-12");
    const result = await syncTesouroQuotes("u");
    expect(result.warnings?.[0]).toContain("before the stored quotes");
    expect(replaceTesouroBonds).not.toHaveBeenCalled();
  });

  it("carries on when one bond's prices cannot be saved", async () => {
    vi.mocked(savePrices).mockRejectedValueOnce(new Error("busy"));
    expect(await syncTesouroQuotes("u")).toEqual({ synced: 1, errors: ["TESOURO_SELIC_2029"] });
  });

  it("replaces stored quotes dated in the future", async () => {
    vi.mocked(findTesouroLatestDate).mockResolvedValue("2030-01-01");
    expect(await syncTesouroQuotes("u")).toEqual({ synced: 2, errors: [] });
    expect(replaceTesouroBonds).toHaveBeenCalledExactlyOnceWith(bonds);
  });

  it("warns about a held, unmatured bond without any quote", async () => {
    vi.mocked(loadTesouroRelease).mockResolvedValue({
      ...release,
      heldPrices: new Map([["TESOURO_SELIC_2029", [point]]]),
    });
    const result = await syncTesouroQuotes("u");
    expect(result.warnings).toEqual([expect.stringContaining("Tesouro Prefixado 2030")]);
  });
});

describe("skipping the download", () => {
  const state = (latest: string, earliest = "2024-01-08", needsReload = false) => ({
    earliestDate: new Date(earliest),
    latestDate: new Date(latest),
    needsReload,
  });
  /** 2024-06-11 is stored; its week starts on 2024-06-10. */
  const stored = (selic = state("2024-06-10")) => {
    vi.mocked(findTesouroLatestDate).mockResolvedValue("2024-06-11");
    vi.mocked(findStoredPriceStates).mockResolvedValue(
      new Map([
        ["TESOURO_SELIC_2029", selic],
        ["TESOURO_PREFIXADO_2030", state("2024-06-10")],
      ]),
    );
  };

  it("skips when quotes and prices are up to date", async () => {
    stored();
    expect(await syncTesouroQuotes("u")).toEqual({ synced: 0, errors: [] });
    expect(loadTesouroRelease).not.toHaveBeenCalled();
    expect(replaceTesouroBonds).not.toHaveBeenCalled();
  });

  it("ignores a matured bond's old prices", async () => {
    vi.mocked(findTradedInstruments).mockResolvedValue([bond("TESOURO_SELIC_2023")]);
    vi.mocked(findTesouroLatestDate).mockResolvedValue("2024-06-11");
    await syncTesouroQuotes("u");
    expect(loadTesouroRelease).not.toHaveBeenCalled();
  });

  it("downloads when forced", async () => {
    stored();
    await syncTesouroQuotes("u", { force: true });
    expect(loadTesouroRelease).toHaveBeenCalledOnce();
  });

  it.each<[string, () => void]>([
    ["nothing is stored", () => vi.mocked(findTesouroLatestDate).mockResolvedValue(null)],
    ["the quotes are stale", () => vi.mocked(findTesouroLatestDate).mockResolvedValue("2024-06-10")],
    ["the stored date is in the future", () => vi.mocked(findTesouroLatestDate).mockResolvedValue("2030-01-01")],
    ["a bond has no prices", () => vi.mocked(findStoredPriceStates).mockResolvedValue(new Map())],
    ["a bond's prices miss the latest week", () => stored(state("2024-06-03"))],
    ["a bond's prices start after its first trade", () => stored(state("2024-06-10", "2024-03-04"))],
    ["a bond needs a reload", () => stored(state("2024-06-10", "2024-01-08", true))],
  ])("downloads when %s", async (_name, change) => {
    stored();
    change();
    await syncTesouroQuotes("u");
    expect(loadTesouroRelease).toHaveBeenCalledOnce();
  });
});
