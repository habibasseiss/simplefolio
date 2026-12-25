import type { LedgerEntry } from "@/domain/portfolio/types";
import { describe, expect, it } from "vitest";
import { buildTaxReport, type PtaxQuote } from "../tax-report";

type Entry = LedgerEntry & { rate: PtaxQuote | null };

function entry(overrides: Partial<Entry> & Pick<Entry, "type">): Entry {
  return {
    symbol: "MSFT",
    date: new Date("2025-05-10"),
    quantity: 10,
    unitPrice: 100,
    fee: 0,
    account: { currency: "USD" },
    rate: { buy: 5, sell: 5 },
    ...overrides,
  };
}

const report = (...entries: Entry[]) =>
  buildTaxReport(2025, entries, (tx) => tx.rate);

describe("buildTaxReport", () => {
  it("includes the purchase fee in the cost of an asset", () => {
    const { assets } = report(entry({ type: "BUY", unitPrice: 150, fee: 5 }));

    expect(assets).toEqual([
      {
        symbol: "MSFT",
        quantity: 10,
        totalCostBrl: 7525,
        avgCostBrl: 752.5,
        prevYearTotalCostBrl: 0,
        variationBrl: 7525,
      },
    ]);
  });

  it("uses the PTAX sell rate for purchases and the buy rate for sales", () => {
    const { capitalGains, assets } = report(
      entry({
        type: "BUY",
        date: new Date("2024-05-10"),
        quantity: 20,
        rate: { buy: 5, sell: 5.1 },
      }),
      entry({ type: "SELL", unitPrice: 150, rate: { buy: 5.2, sell: 5.3 } }),
    );

    expect(capitalGains).toHaveLength(1);
    expect(capitalGains[0]).toMatchObject({
      quantity: 10,
      costBrl: 5100,
      saleValueBrl: 7800,
      gainLossBrl: 2700,
      tax15Brl: 2700 * 0.15,
    });
    expect(assets[0]).toMatchObject({
      totalCostBrl: 5100,
      prevYearTotalCostBrl: 10200,
      variationBrl: -5100,
    });
  });

  it("subtracts the sale fee from the proceeds and never taxes a loss", () => {
    const { capitalGains, ptaxHistory } = report(
      entry({ type: "BUY" }),
      entry({ type: "SELL", unitPrice: 90, fee: 10 }),
    );

    expect(capitalGains[0]).toMatchObject({
      saleValueBrl: 4450,
      gainLossBrl: -550,
      tax15Brl: 0,
    });
    expect(ptaxHistory.map(({ type, usdValue }) => [type, usdValue])).toEqual([
      ["BUY", 1000],
      ["SELL", 890],
    ]);
  });

  it("adds up dividends and withheld tax at the PTAX buy rate", () => {
    const dividend = {
      type: "DIVIDEND",
      unitPrice: 2,
      nraTax: 0.3,
      rate: { buy: 5, sell: 5.1 },
    } as const;
    const { dividends, assets } = report(entry(dividend), entry(dividend));

    expect(dividends).toEqual([
      {
        symbol: "MSFT",
        grossUsd: 40,
        grossBrl: 200,
        taxWithheldUsd: 12,
        taxWithheldBrl: 60,
      },
    ]);
    expect(assets).toEqual([]);
  });

  it("lists only sales and conversions of the base year", () => {
    const { assets, capitalGains, dividends, ptaxHistory } = report(
      entry({ type: "BUY", date: new Date("2024-05-10") }),
      entry({ type: "SELL", date: new Date("2024-06-10") }),
      entry({ type: "DIVIDEND", date: new Date("2024-06-01") }),
    );

    expect([assets, capitalGains, dividends, ptaxHistory]).toEqual([
      [], [], [], [],
    ]);
  });

  it("keeps an asset sold during the base year for its previous balance", () => {
    const { assets } = report(
      entry({ type: "BUY", date: new Date("2024-05-10") }),
      entry({ type: "SELL" }),
    );

    expect(assets[0]).toMatchObject({
      quantity: 0,
      totalCostBrl: 0,
      prevYearTotalCostBrl: 5000,
    });
  });

  it("does not carry a negative position after selling too much", () => {
    const { assets } = report(
      entry({ type: "BUY", quantity: 5, date: new Date("2025-01-10") }),
      entry({ type: "SELL", quantity: 8, date: new Date("2025-02-10") }),
      entry({ type: "BUY", quantity: 10, date: new Date("2025-03-10") }),
    );

    expect(assets[0]).toMatchObject({ quantity: 10, totalCostBrl: 5000 });
  });

  it("leaves out every trace of a symbol with a missing rate", () => {
    const date = new Date("2025-08-01");
    const result = report(
      entry({ type: "BUY" }),
      entry({ type: "SELL", quantity: 5 }),
      entry({ type: "DIVIDEND", date, rate: null }),
      entry({ type: "BUY", symbol: "VOO" }),
    );

    expect(result.missingRates).toEqual([
      { symbol: "MSFT", date, type: "DIVIDEND", currency: "USD" },
    ]);
    expect(result.assets.map(({ symbol }) => symbol)).toEqual(["VOO"]);
    expect(result.capitalGains).toEqual([]);
    expect(result.dividends).toEqual([]);
    expect(result.ptaxHistory).toHaveLength(1);
  });

  it("ignores missing rates on past sales and dividends, which are not converted", () => {
    const { missingRates, assets } = report(
      entry({ type: "BUY", date: new Date("2024-01-10") }),
      entry({ type: "DIVIDEND", date: new Date("2024-02-10"), rate: null }),
      entry({
        type: "SELL",
        quantity: 4,
        date: new Date("2024-03-10"),
        rate: null,
      }),
    );

    expect(missingRates).toEqual([]);
    expect(assets[0]).toMatchObject({ quantity: 6, totalCostBrl: 3000 });
  });
});
