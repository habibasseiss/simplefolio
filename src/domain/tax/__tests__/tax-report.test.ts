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
    });
    expect(assets[0]).toMatchObject({
      totalCostBrl: 5100,
      prevYearTotalCostBrl: 10200,
      variationBrl: -5100,
    });
  });

  it("subtracts the sale fee from the proceeds and never taxes a loss", () => {
    const { capitalGains, ptaxHistory, totals } = report(
      entry({ type: "BUY" }),
      entry({ type: "SELL", unitPrice: 90, fee: 10 }),
    );

    expect(capitalGains[0]).toMatchObject({
      saleValueBrl: 4450,
      gainLossBrl: -550,
    });
    expect(totals).toMatchObject({ salesNetGainBrl: -550, salesTaxBrl: 0 });
    expect(ptaxHistory.map(({ type, amount }) => [type, amount])).toEqual([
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
        currency: "USD",
        gross: 40,
        grossBrl: 200,
        taxWithheld: 12,
        taxWithheldBrl: 60,
        taxBrl: 30,
        foreignTaxCreditBrl: 30,
        taxOwedBrl: 0,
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

  it("offsets losses against gains before taxing the year's sales", () => {
    const { totals } = report(
      entry({ type: "BUY", date: new Date("2025-01-10") }),
      entry({ type: "BUY", symbol: "VOO", date: new Date("2025-01-10") }),
      entry({ type: "SELL", unitPrice: 120 }),
      entry({ type: "SELL", symbol: "VOO", unitPrice: 92 }),
    );

    // R$1,000 gained and R$400 lost
    expect(totals.salesNetGainBrl).toBeCloseTo(600);
    expect(totals.salesTaxBrl).toBeCloseTo(90);
    expect(totals.taxOwedBrl).toBeCloseTo(90);
  });

  it("charges the 15% on dividends that foreign withholding does not cover", () => {
    const { dividends, totals } = report(
      entry({ type: "DIVIDEND", unitPrice: 2, nraTax: null }),
      entry({ type: "DIVIDEND", unitPrice: 2, nraTax: 0.1, symbol: "VOO" }),
    );

    expect(dividends[0]).toMatchObject({ taxBrl: 15, taxOwedBrl: 15 });
    expect(dividends[1].taxOwedBrl).toBeCloseTo(5);
    expect(totals).toMatchObject({
      dividendsGrossBrl: 200,
      taxWithheldBrl: 10,
      dividendsTaxBrl: 30,
      foreignTaxCreditBrl: 10,
    });
    expect(totals.taxOwedBrl).toBeCloseTo(20);
  });

  it("caps the foreign tax credit per dividend, so an excess covers nothing else", () => {
    const { dividends } = report(
      entry({ type: "DIVIDEND", unitPrice: 2, nraTax: 0.3 }),
      entry({ type: "DIVIDEND", unitPrice: 2, nraTax: null }),
    );

    expect(dividends[0]).toMatchObject({
      taxWithheldBrl: 30,
      foreignTaxCreditBrl: 15,
      taxOwedBrl: 15,
    });
  });

  it("keeps dividends of one symbol in different currencies apart", () => {
    const { dividends } = report(
      entry({ type: "DIVIDEND", unitPrice: 2 }),
      entry({
        type: "DIVIDEND",
        unitPrice: 2,
        account: { currency: "EUR" },
        rate: { buy: 6, sell: 6 },
      }),
    );

    expect(
      dividends.map(({ currency, gross, grossBrl }) => [
        currency,
        gross,
        grossBrl,
      ]),
    ).toEqual([
      ["EUR", 20, 120],
      ["USD", 20, 100],
    ]);
  });

  it("does not invent a cost for shares sold without a recorded purchase", () => {
    const date = new Date("2025-02-10");
    const { capitalGains, totals, uncoveredSales } = report(
      entry({ type: "BUY", quantity: 5, date: new Date("2025-01-10") }),
      entry({ type: "SELL", quantity: 8, date }),
      entry({ type: "BUY", symbol: "VOO", date: new Date("2025-01-10") }),
      entry({ type: "SELL", symbol: "VOO", unitPrice: 120 }),
    );

    expect(uncoveredSales).toEqual([
      { symbol: "MSFT", date, quantity: 8, heldQuantity: 5 },
    ]);
    expect(capitalGains[0]).toMatchObject({
      saleValueBrl: 4000,
      costBrl: null,
      gainLossBrl: null,
    });
    expect(totals.salesNetGainBrl).toBeCloseTo(1000);
  });

  it("reports an uncovered sale of an earlier year, which affects balances", () => {
    const { uncoveredSales, capitalGains } = report(
      entry({ type: "SELL", date: new Date("2024-02-10") }),
    );

    expect(uncoveredSales).toHaveLength(1);
    expect(capitalGains).toEqual([]);
  });

  it("does not calculate tax for years before Lei 14.754/2023", () => {
    const old = { date: new Date("2023-05-10") };
    const { dividends, totals } = buildTaxReport(
      2023,
      [
        entry({ type: "BUY", ...old }),
        entry({ type: "SELL", unitPrice: 120, ...old }),
        entry({ type: "DIVIDEND", nraTax: 0.3, ...old }),
      ],
      (tx) => tx.rate,
    );

    expect(dividends[0]).toMatchObject({
      taxBrl: null,
      foreignTaxCreditBrl: null,
      taxOwedBrl: null,
    });
    expect(totals).toMatchObject({
      salesNetGainBrl: 1000,
      salesTaxBrl: null,
      dividendsTaxBrl: null,
      foreignTaxCreditBrl: null,
      dividendsTaxOwedBrl: null,
      taxOwedBrl: null,
    });
  });

  it("adds up the cost of the assets for both years", () => {
    const { totals } = report(
      entry({ type: "BUY", date: new Date("2024-12-31") }),
      entry({ type: "BUY", symbol: "VOO", date: new Date("2025-01-01") }),
    );

    expect(totals).toMatchObject({ costBrl: 10000, prevYearCostBrl: 5000 });
  });

  it("uses one average cost for a symbol held in several accounts", () => {
    const { capitalGains, assets } = report(
      entry({ type: "BUY", date: new Date("2025-01-10") }),
      entry({
        type: "BUY",
        unitPrice: 200,
        date: new Date("2025-01-11"),
        account: { currency: "EUR" },
      }),
      entry({ type: "SELL", quantity: 4, unitPrice: 200 }),
    );

    expect(capitalGains[0]).toMatchObject({ costBrl: 3000, gainLossBrl: 1000 });
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ quantity: 16, totalCostBrl: 12000 });
  });
});
