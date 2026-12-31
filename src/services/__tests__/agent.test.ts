import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAccountById, findAccounts } from "@/data/accounts";
import { findUsdRates, FxRateTable, loadPtaxRates } from "@/data/fx-rates";
import { findPrices } from "@/data/prices";
import { findRefundableSymbols, findSymbolNames } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import {
  getAgentPortfolio,
  getAgentTaxReport,
  getAgentTransactions,
} from "../agent";
import { defined } from "@/domain/required";

vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("@/integrations/yahoo");
vi.mock("@/data/accounts");
vi.mock("@/data/fx-rates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/fx-rates")>()),
  loadPtaxRates: vi.fn(),
  findUsdRates: vi.fn(),
}));
vi.mock("@/data/prices");
vi.mock("@/data/symbols");
vi.mock("@/data/transactions");

const row = (overrides: Partial<TransactionRow>) =>
  ({
    id: "t",
    type: "BUY",
    symbol: "VT",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: new Date("2024-01-01"),
    quantity: 1,
    unitPrice: 100,
    fee: 0,
    nraTax: null,
    purchaseRate: null,
    isDrip: false,
    notes: null,
    account: { id: "a", name: "Broker", currency: "USD" },
    ...overrides,
  }) as TransactionRow;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(findUsdRates).mockResolvedValue(new Map());
});

describe("getAgentTransactions", () => {
  it("describes a transaction in its account currency", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({
        type: "DIVIDEND",
        date: new Date("2026-01-15"),
        quantity: 10,
        unitPrice: 1,
        nraTax: 0.3,
        notes: "Q4",
      }),
    ]);

    expect(await getAgentTransactions("default", {})).toEqual({
      transactions: [
        {
          date: "2026-01-15",
          type: "DIVIDEND",
          symbol: "VT",
          instrumentType: "EQUITY",
          account: { id: "a", name: "Broker" },
          currency: "USD",
          quantity: 10,
          unitPrice: 1,
          fee: 0,
          total: 7,
          withholdingTaxPct: 30,
          purchaseRate: null,
          isDrip: false,
          notes: "Q4",
        },
      ],
    });
  });

  it("combines type and inclusive date filters", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ date: new Date("2026-02-01") }),
      row({ date: new Date("2026-01-31") }),
      row({ date: new Date("2026-01-15"), type: "SELL" }),
      row({ date: new Date("2026-01-01") }),
    ]);

    const result = await getAgentTransactions("default", {
      type: ["BUY"],
      from: "2026-01-01",
      to: "2026-01-31",
    });

    expect(result?.transactions.map((tx) => tx.date)).toEqual([
      "2026-01-31",
      "2026-01-01",
    ]);
  });

  it("passes symbol and account to the query", async () => {
    vi.mocked(findAccountById).mockResolvedValue({ id: "a" } as never);
    vi.mocked(findTransactions).mockResolvedValue([]);

    await getAgentTransactions("default", { symbol: "VT", account: "a" });

    expect(findTransactions).toHaveBeenCalledWith("default", {
      symbol: "VT",
      accountId: "a",
    });
  });

  it("returns null for an unknown account", async () => {
    vi.mocked(findAccountById).mockResolvedValue(null);

    expect(await getAgentTransactions("default", { account: "x" })).toBeNull();
    expect(findTransactions).not.toHaveBeenCalled();
  });

  it("keeps an unknown withholding tax as null", async () => {
    vi.mocked(findTransactions).mockResolvedValue([row({ type: "DIVIDEND" })]);

    const result = await getAgentTransactions("default", {});
    expect(result?.transactions[0]?.withholdingTaxPct).toBeNull();
  });
});

describe("getAgentPortfolio", () => {
  const asOf = new Date("2025-01-01");
  const accounts = [
    { id: "a", name: "Broker", currency: "USD", website: null },
    { id: "b", name: "Bank", currency: "USD", website: null },
  ];

  beforeEach(() => {
    vi.mocked(findAccounts).mockResolvedValue(accounts as never);
    vi.mocked(findTransactions).mockResolvedValue([]);
    vi.mocked(findPrices).mockResolvedValue(new Map());
    vi.mocked(findSymbolNames).mockResolvedValue(new Map([["VT", "World"]]));
  });

  it("summarizes the portfolio", async () => {
    vi.mocked(findAccounts).mockResolvedValue([accounts[0]] as never);
    vi.mocked(findTransactions).mockResolvedValue([
      row({
        type: "DIVIDEND",
        date: new Date("2024-02-01"),
        quantity: 2,
        unitPrice: 1,
        nraTax: 0.3,
      }),
      row({ quantity: 2 }),
      row({ symbol: "NEW", unitPrice: 50 }),
    ]);
    vi.mocked(findPrices).mockResolvedValue(
      new Map([
        ["VT", [{ date: new Date("2024-01-08"), close: 110, currency: "USD" }]],
      ]),
    );

    const result = await getAgentPortfolio(
      "default",
      { currency: "USD" },
      asOf,
    );

    expect(result).toMatchObject({
      asOf: "2025-01-01",
      currency: "USD",
      warnings: [expect.stringContaining("No price yet for NEW")],
      totals: { value: 220, cost: 200, unrealizedProfit: 20 },
    });
    expect(defined(result).accounts).toEqual([
      { id: "a", name: "Broker", currency: "USD" },
    ]);
    expect(defined(result).totals.netDividends).toBeCloseTo(1.4);
    expect(defined(result).totals.timeWeightedReturnPct).toBeCloseTo(10);
    expect(defined(result).totals.annualizedReturnPct).toBeCloseTo(10.7, 0);
    expect(defined(result).holdings).toEqual([
      {
        symbol: "VT",
        name: "World",
        instrumentType: "EQUITY",
        shares: 2,
        averageCost: 100,
        cost: 200,
        price: 110,
        priceDate: "2024-01-08",
        value: 220,
        unrealizedProfit: 20,
        unrealizedProfitPct: 10,
        allocationPct: 100,
      },
      {
        symbol: "NEW",
        name: null,
        instrumentType: "EQUITY",
        shares: 1,
        averageCost: 50,
        cost: 50,
        price: null,
        priceDate: null,
        value: null,
        unrealizedProfit: null,
        unrealizedProfitPct: null,
        allocationPct: null,
      },
    ]);
    expect(defined(result).dividendsByYear).toEqual([
      { year: "2024", amount: expect.closeTo(1.4) },
    ]);
  });

  it("limits every figure to one account", async () => {
    const result = await getAgentPortfolio("default", { account: "a" }, asOf);

    expect(findTransactions).toHaveBeenCalledWith("default", {
      accountId: "a",
    });
    expect(defined(result).accounts.map(({ id }) => id)).toEqual(["a"]);
  });

  it("returns null for an unknown account", async () => {
    expect(await getAgentPortfolio("default", { account: "x" })).toBeNull();
    expect(findTransactions).not.toHaveBeenCalled();
  });

  it("describes an account without transactions", async () => {
    const result = await getAgentPortfolio("default", { account: "b" }, asOf);

    expect(result).toMatchObject({
      holdings: [],
      dividendsByYear: [],
      totals: { annualizedReturnPct: null, timeWeightedReturnPct: null },
    });
  });
});

describe("getAgentTaxReport", () => {
  const asOf = new Date("2026-03-01");
  const fxSnapshots = { "USD/BRL": { source: "PTAX", buy: 5, sell: 5.1 } };

  beforeEach(() => {
    // Settlement dates of the sales below; the rest use their snapshot.
    vi.mocked(loadPtaxRates).mockResolvedValue(
      new FxRateTable(
        ["2025-02-03", "2025-03-03"].map((date) => ({
          date: new Date(date),
          currency: "USD",
          buyRate: 5,
          sellRate: 5.1,
        })),
      ),
    );
    vi.mocked(findRefundableSymbols).mockResolvedValue(new Set());
  });

  it("reports the last full year by default, with the page's figures", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ date: new Date("2025-02-01"), quantity: 10, fxSnapshots }),
      row({
        type: "SELL",
        date: new Date("2025-03-01"),
        quantity: 5,
        unitPrice: 200,
        fxSnapshots,
      }),
      row({
        type: "DIVIDEND",
        date: new Date("2025-04-01"),
        quantity: 5,
        unitPrice: 4,
        nraTax: 0.3,
        fxSnapshots,
      }),
    ]);

    const report = await getAgentTaxReport("default", {}, asOf);

    expect(report).toMatchObject({
      asOf: "2026-03-01",
      baseYear: 2025,
      currency: "BRL",
      isComplete: true,
      warnings: [],
      totals: { salesNetGainBrl: 2550, previousLossesBrl: 0 },
      assets: [{ symbol: "VT", quantity: 5, totalCostBrl: 2550 }],
      sales: [
        {
          date: "2025-03-01",
          settlementDate: "2025-03-03",
          symbol: "VT",
          gainLossBrl: 2550,
        },
      ],
      dividends: [{ symbol: "VT", currency: "USD", gross: 20, taxWithheldBrl: 30 }],
      assetResults: [{ symbol: "VT", incomeBrl: 2652, foreignTaxCreditBrl: 30 }],
      missingRates: [],
      uncoveredSales: [],
      yearEndTransactions: [],
    });
    expect(report.totals.taxOwedBrl).toBeCloseTo(2652 * 0.15 - 30);
    expect(report.conversions).toHaveLength(3);
    expect(report.conversions[0]).toEqual({
      date: "2025-02-01",
      rateDate: "2025-02-01",
      type: "BUY",
      symbol: "VT",
      currency: "USD",
      amount: 1000,
      ptaxRate: 5.1,
      brlValue: 5100,
      taxWithheld: null,
      taxPtaxRate: null,
      taxWithheldBrl: null,
    });
  });

  it("warns about transactions that may belong to the next year", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ type: "DIVIDEND", date: new Date("2025-12-22"), fxSnapshots }),
    ]);

    const report = await getAgentTaxReport("default", { year: 2025 }, asOf);

    expect(report).toMatchObject({
      isComplete: true,
      warnings: [expect.stringMatching(/December.*VT/)],
      yearEndTransactions: [
        { symbol: "VT", date: "2025-12-22", type: "DIVIDEND" },
      ],
    });
  });

  it("says that a report with missing rates is incomplete", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ date: new Date("2025-02-01") }),
    ]);

    const report = await getAgentTaxReport("default", { year: 2025 }, asOf);

    expect(report).toMatchObject({
      isComplete: false,
      warnings: [expect.stringMatching(/PTAX.*VT/)],
      missingRates: [
        {
          symbol: "VT",
          date: "2025-02-01",
          rateDate: "2025-02-01",
          type: "BUY",
          currency: "USD",
        },
      ],
      assets: [],
    });
  });

  it("says that a sale without a recorded purchase makes it incomplete", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ type: "SELL", date: new Date("2025-02-01"), fxSnapshots }),
    ]);

    const report = await getAgentTaxReport("default", { year: 2025 }, asOf);

    expect(report).toMatchObject({
      isComplete: false,
      warnings: [expect.stringMatching(/purchase.*VT/)],
      uncoveredSales: [
        { symbol: "VT", date: "2025-02-01", quantity: 1, heldQuantity: 0 },
      ],
      sales: [{ costBrl: null, gainLossBrl: null }],
    });
  });

  it("warns that the current year is not over", async () => {
    vi.mocked(findTransactions).mockResolvedValue([]);

    expect(
      await getAgentTaxReport("default", { year: 2026 }, asOf),
    ).toMatchObject({
      isComplete: false,
      warnings: [expect.stringContaining("2026 is not over")],
    });
  });

  it("explains why years before 2024 have no tax", async () => {
    vi.mocked(findTransactions).mockResolvedValue([]);

    expect(
      await getAgentTaxReport("default", { year: 2023 }, asOf),
    ).toMatchObject({
      isComplete: true,
      warnings: [expect.stringContaining("14.754/2023")],
      totals: { taxOwedBrl: null },
    });
  });
});
