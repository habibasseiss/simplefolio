import type { LedgerEntry } from "@/domain/portfolio/types";
import { describe, expect, it } from "vitest";
import { buildTaxReport, type PtaxQuote } from "../tax-report";
import { defined } from "@/domain/required";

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

/** A dividend of R$100 with the given part withheld. */
const dividend = (overrides: Partial<Entry> = {}) =>
  entry({ type: "DIVIDEND", unitPrice: 2, ...overrides });

/** A purchase of R$5,000 and its sale with the given gain or loss in BRL. */
const trade = (symbol: string, gainBrl: number, year = 2025) => [
  entry({ type: "BUY", symbol, date: new Date(`${year}-01-10`) }),
  entry({
    type: "SELL",
    symbol,
    unitPrice: 100 + gainBrl / 50,
    date: new Date(`${year}-05-10`),
  }),
];

/** A row as a repository returns it, with its recorded-order rank. */
const withSequence = <T extends object>(entry: T, sequence: number) => ({
  ...entry,
  sequence,
});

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

  it("subtracts the sale fee from the proceeds and never taxes a loss", () => {
    const { capitalGains, ptaxHistory, totals } = report(
      entry({ type: "BUY" }),
      entry({ type: "SELL", unitPrice: 90, fee: 10 }),
    );

    expect(capitalGains[0]).toMatchObject({
      saleValueBrl: 4450,
      gainLossBrl: -550,
    });
    expect(totals).toMatchObject({ salesNetGainBrl: -550, taxOwedBrl: 0 });
    expect(ptaxHistory.map(({ type, amount }) => [type, amount])).toEqual([
      ["BUY", 1000],
      ["SELL", 890],
    ]);
    expect(ptaxHistory[1]).toMatchObject({
      date: new Date("2025-05-10"),
      rateDate: new Date("2025-05-12"),
    });
    expect(ptaxHistory[0]?.rateDate).toEqual(ptaxHistory[0]?.date);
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
      {
        symbol: "MSFT",
        date,
        rateDate: date,
        type: "DIVIDEND",
        currency: "USD",
      },
    ]);
    expect(result.assets.map(({ symbol }) => symbol)).toEqual(["VOO"]);
    expect(result.capitalGains).toEqual([]);
    expect(result.dividends).toEqual([]);
    expect(result.ptaxHistory).toHaveLength(1);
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

  it("uses the PTAX sell rate for purchases and sales", () => {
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
      saleValueBrl: 7950,
      gainLossBrl: 2850,
    });
    expect(assets[0]).toMatchObject({
      totalCostBrl: 5100,
      prevYearTotalCostBrl: 10200,
      variationBrl: -5100,
    });
  });

  it("converts dividends at the PTAX sell rate and withheld tax at the buy rate", () => {
    const paid = dividend({ nraTax: 0.3, rate: { buy: 5, sell: 5.1 } });
    const { dividends, assets, ptaxHistory } = report(paid, paid);

    expect(dividends).toEqual([
      {
        symbol: "MSFT",
        currency: "USD",
        gross: 40,
        grossBrl: 204,
        taxWithheld: 12,
        taxWithheldBrl: 60,
      },
    ]);
    expect(assets).toEqual([]);
    expect(ptaxHistory[0]).toMatchObject({
      amount: 20,
      ptaxRate: 5.1,
      brlValue: 102,
      taxWithheld: 6,
      taxPtaxRate: 5,
      taxWithheldBrl: 30,
    });
  });

  it("offsets losses against gains and dividends of other assets", () => {
    const { totals } = report(
      ...trade("AAA", 1000),
      ...trade("BBB", -400),
      dividend({ symbol: "CCC" }),
    );

    expect(totals.resultBrl).toBeCloseTo(700);
    expect(totals.taxOwedBrl).toBeCloseTo(105);
    expect(totals.lossCarriedForwardBrl).toBe(0);
  });

  it("matches the example of the IRPF program's own statement", () => {
    // Income 500 with 150 paid abroad, a loss of 100 and a gain of 1,000
    const { totals } = report(
      dividend({ symbol: "AAA", unitPrice: 10, nraTax: 0.3 }),
      ...trade("BBB", -100),
      ...trade("CCC", 1000),
    );

    expect(totals.resultBrl).toBeCloseTo(900);
    expect(totals.taxOwedBrl).toBeCloseTo(135);
  });

  it("does not use up losses on dividends already covered by the credit", () => {
    const { totals } = report(
      dividend({ nraTax: 0.3 }),
      ...trade("BBB", -400),
    );

    expect(totals.taxOwedBrl).toBe(0);
    expect(totals.lossCarriedForwardBrl).toBeCloseTo(400);
  });

  it("limits the credit to 15% of the asset's yearly income", () => {
    const { assetResults, totals } = report(
      dividend({ nraTax: 0.3 }),
      dividend({ nraTax: null }),
      dividend({ symbol: "VOO", nraTax: 0.1 }),
    );

    expect(assetResults[0]).toEqual({
      symbol: "MSFT",
      salesGainBrl: 0,
      dividendsBrl: 200,
      incomeBrl: 200,
      foreignTaxBrl: 30,
      isWithholdingRefundable: false,
      taxBrl: 30,
      foreignTaxCreditBrl: 30,
      resultBrl: 0,
    });
    expect(assetResults[1]?.foreignTaxCreditBrl).toBeCloseTo(10);
    expect(assetResults[1]?.resultBrl).toBeCloseTo(100 - 10 / 0.15);
    expect(totals.foreignTaxCreditBrl).toBeCloseTo(40);
    expect(totals.taxOwedBrl).toBeCloseTo(5);
  });

  it("nets the sales and dividends of one asset before the credit", () => {
    const { assetResults } = report(
      dividend({ symbol: "AAA", unitPrice: 10, nraTax: 0.3 }),
      ...trade("AAA", 1000),
      dividend({ symbol: "BBB", nraTax: 0.3 }),
      ...trade("BBB", -400),
    );

    expect(assetResults[0]?.incomeBrl).toBeCloseTo(1500);
    expect(assetResults[0]?.foreignTaxCreditBrl).toBeCloseTo(150);
    expect(assetResults[0]?.resultBrl).toBeCloseTo(500);
    // A losing asset gets no credit
    expect(assetResults[1]?.foreignTaxCreditBrl).toBe(0);
    expect(assetResults[1]?.resultBrl).toBeCloseTo(-300);
  });

  it("gives no credit for withholding that is refundable abroad", () => {
    const { assetResults, totals } = buildTaxReport(
      2025,
      [dividend({ symbol: "SGOV", nraTax: 0.3 })],
      (tx) => tx.rate,
      new Set(["SGOV"]),
    );

    expect(assetResults[0]).toMatchObject({
      isWithholdingRefundable: true,
      foreignTaxBrl: 30,
      foreignTaxCreditBrl: 0,
    });
    expect(totals.taxOwedBrl).toBeCloseTo(15);
  });

  it("carries unused losses forward from 2024, each used once", () => {
    const entries = [
      ...trade("OLD", -5000, 2023),
      ...trade("AAA", -1000, 2024),
      ...trade("BBB", 400, 2025),
      ...trade("CCC", 900, 2026),
    ];
    const totalsOf = (year: number) =>
      buildTaxReport(
        year,
        entries.filter((tx) => tx.date.getUTCFullYear() <= year),
        (tx) => tx.rate,
      ).totals;

    expect(totalsOf(2024).previousLossesBrl).toBe(0);
    expect(totalsOf(2024).lossCarriedForwardBrl).toBeCloseTo(1000);
    expect(totalsOf(2025).previousLossesBrl).toBeCloseTo(1000);
    expect(totalsOf(2025).taxOwedBrl).toBe(0);
    expect(totalsOf(2025).lossCarriedForwardBrl).toBeCloseTo(600);
    expect(totalsOf(2026).taxableBrl).toBeCloseTo(300);
    expect(totalsOf(2026).taxOwedBrl).toBeCloseTo(45);
  });

  it("ignores missing rates on sales and dividends before 2024 only", () => {
    const { missingRates, assets } = report(
      entry({ type: "BUY", date: new Date("2023-01-10") }),
      dividend({ date: new Date("2023-02-10"), rate: null }),
      entry({
        type: "SELL",
        quantity: 4,
        date: new Date("2023-03-10"),
        rate: null,
      }),
      // It could change the loss carried into 2025.
      dividend({ symbol: "VOO", date: new Date("2024-02-10"), rate: null }),
    );

    expect(missingRates.map(({ symbol }) => symbol)).toEqual(["VOO"]);
    expect(assets[0]).toMatchObject({ quantity: 6, totalCostBrl: 3000 });
  });

  it("uses the old buy rate and calculates no tax before Lei 14.754/2023", () => {
    const rate = { buy: 5, sell: 5.1 };
    const { assetResults, capitalGains, totals } = buildTaxReport(
      2023,
      [
        entry({ type: "BUY", date: new Date("2023-01-10") }),
        entry({ type: "SELL", date: new Date("2023-05-10"), rate }),
        dividend({ date: new Date("2023-05-10"), nraTax: 0.3, rate }),
      ],
      (tx) => tx.rate,
    );

    expect(capitalGains[0]?.saleValueBrl).toBe(5000);
    expect(assetResults[0]).toMatchObject({
      dividendsBrl: 100,
      taxBrl: null,
      foreignTaxCreditBrl: null,
      resultBrl: null,
    });
    expect(totals).toMatchObject({
      dividendsGrossBrl: 100,
      foreignTaxCreditBrl: null,
      resultBrl: null,
      previousLossesBrl: null,
      taxableBrl: null,
      taxOwedBrl: null,
      lossCarriedForwardBrl: null,
    });
  });

  it("points out December dividends, which may be paid in January", () => {
    const { yearEndTransactions } = report(
      dividend({ date: new Date("2024-12-20") }),
      dividend({ date: new Date("2025-11-30") }),
      dividend({ date: new Date("2025-12-01") }),
      entry({ type: "BUY", date: new Date("2025-12-31") }),
      entry({ type: "SELL", date: new Date("2025-12-31") }),
    );

    expect(
      yearEndTransactions.map(({ type, date }) => [
        type,
        date.toISOString().slice(0, 10),
      ]),
    ).toEqual([
      ["DIVIDEND", "2024-12-20"],
      ["DIVIDEND", "2025-12-01"],
    ]);
  });

  describe("a sale that settles in the next year", () => {
    const entries = [
      entry({ type: "BUY", date: new Date("2025-01-10") }),
      entry({
        type: "SELL",
        quantity: 4,
        unitPrice: 150,
        date: new Date("2025-12-31"),
        rate: { buy: 5, sell: 6 },
      }),
    ];
    const reportOf = (year: number, ledger = entries) =>
      buildTaxReport(year, ledger, (tx) => tx.rate);

    it("is not income of the year it was traded in", () => {
      const { capitalGains, totals, ptaxHistory } = reportOf(2025);

      expect(capitalGains).toEqual([]);
      expect(ptaxHistory.map(({ type }) => type)).toEqual(["BUY"]);
      expect(totals.taxOwedBrl).toBe(0);
    });

    it("is income of the next year", () => {
      const { capitalGains, totals } = reportOf(2026);

      expect(capitalGains).toEqual([
        {
          date: new Date("2025-12-31"),
          settlementDate: new Date("2026-01-02"),
          symbol: "MSFT",
          quantity: 4,
          saleValueBrl: 3600,
          costBrl: 2000,
          gainLossBrl: 1600,
        },
      ]);
      expect(totals.taxOwedBrl).toBeCloseTo(240);
    });

    it("keeps the shares in the balance of December 31", () => {
      expect(reportOf(2025).assets[0]).toMatchObject({
        quantity: 10,
        totalCostBrl: 5000,
        avgCostBrl: 500,
      });
      expect(reportOf(2026).assets[0]).toMatchObject({
        quantity: 6,
        totalCostBrl: 3000,
        prevYearTotalCostBrl: 5000,
      });
    });

    it("keeps an asset in the balance after selling all of it", () => {
      const soldOut = [defined(entries[0]), { ...defined(entries[1]), quantity: 10 }];

      expect(reportOf(2025, soldOut).assets[0]).toMatchObject({
        quantity: 10,
        totalCostBrl: 5000,
      });
      expect(reportOf(2026, soldOut).assets[0]).toMatchObject({
        quantity: 0,
        prevYearTotalCostBrl: 5000,
      });
    });

    it("needs no rate until then", () => {
      const withoutRate = [defined(entries[0]), { ...defined(entries[1]), rate: null }];

      expect(reportOf(2025, withoutRate).missingRates).toEqual([]);
      expect(reportOf(2026, withoutRate).missingRates).toHaveLength(1);
    });

    it("carries its loss forward from the year it settles in", () => {
      const loss = [defined(entries[0]), { ...defined(entries[1]), unitPrice: 50 }];

      expect(reportOf(2025, loss).totals.lossCarriedForwardBrl).toBe(0);
      expect(reportOf(2026, loss).totals.lossCarriedForwardBrl).toBeCloseTo(800);
      expect(reportOf(2027, loss).totals.previousLossesBrl).toBeCloseTo(800);
    });
  });

  it.each([
    // US markets settle in one business day since May 28, 2024
    ["VT", "2025-12-30", 2025],
    ["VT", "2025-12-31", 2026],
    ["VT", "2023-12-28", 2024],
    // Over a weekend: December 31, 2028 is a Sunday
    ["VT", "2028-12-28", 2028],
    ["VT", "2028-12-29", 2029],
    // Other markets take two
    ["VWRA.L", "2025-12-29", 2025],
    ["VWRA.L", "2025-12-30", 2026],
  ])("counts a sale of %s on %s in %i", (symbol, date, year) => {
    const ledger = [
      entry({ type: "BUY", symbol, date: new Date("2023-01-10") }),
      entry({ type: "SELL", symbol, date: new Date(date) }),
    ];
    const salesIn = (baseYear: number) =>
      buildTaxReport(baseYear, ledger, (tx) => tx.rate).capitalGains.length;

    expect(salesIn(year)).toBe(1);
    expect(salesIn(year === Number(date.slice(0, 4)) ? year + 1 : year - 1)).toBe(0);
  });

  it("uses ascending ledger sequence on timestamp-tied same-day trades for cost basis and taxable gain", () => {
    const day = new Date("2025-08-01T00:00:00.000Z");
    const sellTime = new Date("2025-08-01T10:00:00.000Z");
    const tiedBuyTime = new Date("2025-08-01T11:00:00.000Z");

    // Newest-first input matching D1 findTransactions:
    // Recorded order: Sell 5 (seq 1), Buy 10@100 (seq 2), Buy 10@200 (seq 3).
    // Buy 10@100 covers the sale (released cost = 2500 BRL, proceeds = 3750 BRL => +1250 BRL gain).
    const reproResult = report(
      withSequence(
        entry({ type: "BUY", date: day, createdAt: tiedBuyTime, quantity: 10, unitPrice: 200 }),
        3,
      ),
      withSequence(
        entry({ type: "BUY", date: day, createdAt: tiedBuyTime, quantity: 10, unitPrice: 100 }),
        2,
      ),
      withSequence(
        entry({ type: "SELL", date: day, createdAt: sellTime, quantity: 5, unitPrice: 150 }),
        1,
      ),
    );
    expect(reproResult.assets[0]).toMatchObject({
      quantity: 15,
      totalCostBrl: 12500,
    });
    expect(reproResult.capitalGains[0]).toMatchObject({
      saleValueBrl: 3750,
      costBrl: 2500,
      gainLossBrl: 1250,
    });
    expect(reproResult.totals.taxOwedBrl).toBeCloseTo(187.5, 6);

    // Mixed-type timestamp tie when shares are already held:
    // Day 1 Buy 10@100 (seq 1); Day 2 identical createdAt: Sell 10@150 (seq 2), Buy 10@150 (seq 3).
    const mixDay1 = new Date("2025-07-01T00:00:00.000Z");
    const mixDay2 = new Date("2025-08-06T00:00:00.000Z");
    const mixTieTime = new Date("2025-08-06T12:00:00.000Z");
    const mixResult = report(
      withSequence(
        entry({ type: "BUY", date: mixDay2, createdAt: mixTieTime, quantity: 10, unitPrice: 150 }),
        3,
      ),
      withSequence(
        entry({ type: "SELL", date: mixDay2, createdAt: mixTieTime, quantity: 10, unitPrice: 150 }),
        2,
      ),
      withSequence(
        entry({ type: "BUY", date: mixDay1, createdAt: mixDay1, quantity: 10, unitPrice: 100 }),
        1,
      ),
    );
    expect(mixResult.assets[0]).toMatchObject({
      quantity: 10,
      totalCostBrl: 7500,
    });
    expect(mixResult.capitalGains[0]).toMatchObject({
      saleValueBrl: 7500,
      costBrl: 5000,
      gainLossBrl: 2500,
    });
  });
});
