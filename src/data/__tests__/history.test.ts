import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAllFxRates } from "../fx-rates";
import { findAllPriceHistory } from "../prices";
import { prisma } from "../prisma";

vi.mock("../prisma", () => ({
  prisma: {
    priceHistory: { findMany: vi.fn() },
    fxRateHistory: { findMany: vi.fn() },
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe("deterministic full history data reads", () => {
  it("findAllPriceHistory queries all rows ordered by symbol, instrumentProvider, date", async () => {
    const sample = [
      {
        symbol: "ACME",
        instrumentProvider: "YAHOO",
        date: new Date("2025-01-06T00:00:00.000Z"),
        close: 100.5,
        currency: "USD",
        dividendAdjusted: false,
      },
    ];
    vi.mocked(prisma.priceHistory.findMany).mockResolvedValue(sample as never);

    const rows = await findAllPriceHistory();

    expect(rows).toEqual(sample);
    expect(prisma.priceHistory.findMany).toHaveBeenCalledWith({
      orderBy: [
        { symbol: "asc" },
        { instrumentProvider: "asc" },
        { date: "asc" },
      ],
      select: {
        symbol: true,
        instrumentProvider: true,
        date: true,
        close: true,
        currency: true,
        dividendAdjusted: true,
      },
    });
  });

  it("findAllFxRates queries all rows ordered by source, currency, date", async () => {
    const sample = [
      {
        date: new Date("2025-01-06T00:00:00.000Z"),
        currency: "USD",
        source: "PTAX",
        buyRate: 6.1,
        sellRate: 6.11,
      },
    ];
    vi.mocked(prisma.fxRateHistory.findMany).mockResolvedValue(sample as never);

    const rows = await findAllFxRates();

    expect(rows).toEqual(sample);
    expect(prisma.fxRateHistory.findMany).toHaveBeenCalledWith({
      orderBy: [{ source: "asc" }, { currency: "asc" }, { date: "asc" }],
      select: {
        date: true,
        currency: true,
        source: true,
        buyRate: true,
        sellRate: true,
      },
    });
  });
});
