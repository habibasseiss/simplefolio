import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAccountById, findAccounts } from "@/data/accounts";
import { findPrices } from "@/data/prices";
import { findSymbolNames } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { getAgentPortfolio, getAgentTransactions } from "../agent";

vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("@/integrations/yahoo");
vi.mock("@/data/accounts");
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
    expect(result?.transactions[0].withholdingTaxPct).toBeNull();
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
    expect(result!.accounts).toEqual([
      { id: "a", name: "Broker", currency: "USD" },
    ]);
    expect(result!.totals.netDividends).toBeCloseTo(1.4);
    expect(result!.totals.timeWeightedReturnPct).toBeCloseTo(10);
    expect(result!.totals.annualizedReturnPct).toBeCloseTo(10.7, 0);
    expect(result!.holdings).toEqual([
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
    expect(result!.dividendsByYear).toEqual([
      { year: "2024", amount: expect.closeTo(1.4) },
    ]);
  });

  it("limits every figure to one account", async () => {
    const result = await getAgentPortfolio("default", { account: "a" }, asOf);

    expect(findTransactions).toHaveBeenCalledWith("default", {
      accountId: "a",
    });
    expect(result!.accounts.map(({ id }) => id)).toEqual(["a"]);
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
