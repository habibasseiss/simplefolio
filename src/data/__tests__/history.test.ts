import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db";
import { findAllFxRates } from "../fx-rates";
import { findAllPriceHistory } from "../prices";

vi.mock("../db", () => ({
  getDb: vi.fn(),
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
    const orderBy = vi.fn().mockResolvedValue(sample);
    const from = vi.fn(() => ({ orderBy }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getDb).mockReturnValue({ select } as never);

    const rows = await findAllPriceHistory();

    expect(rows).toEqual(sample);
    expect(select).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);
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
    const orderBy = vi.fn().mockResolvedValue(sample);
    const from = vi.fn(() => ({ orderBy }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getDb).mockReturnValue({ select } as never);

    const rows = await findAllFxRates();

    expect(rows).toEqual(sample);
    expect(select).toHaveBeenCalledTimes(1);
    expect(orderBy).toHaveBeenCalledTimes(1);
  });
});
