import { FxRateTable, loadPtaxRates } from "@/data/fx-rates";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTaxReport } from "../tax-report";

vi.mock("@/data/transactions");
vi.mock("@/data/fx-rates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/fx-rates")>()),
  loadPtaxRates: vi.fn(),
}));
vi.mock("@/data/prisma", () => ({ prisma: {} }));

function transaction(overrides: Partial<TransactionRow>) {
  return {
    type: "BUY",
    symbol: "SCHD",
    quantity: 10,
    unitPrice: 100,
    fee: 0,
    date: new Date("2025-08-01"),
    fxSnapshots: null,
    account: { id: "a", name: "Broker", currency: "USD" },
    ...overrides,
  } as TransactionRow;
}

const storedRate = {
  date: new Date("2025-08-01"),
  currency: "USD",
  buyRate: 4.8,
  sellRate: 4.9,
};

describe("getTaxReport", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadPtaxRates).mockResolvedValue(new FxRateTable([storedRate]));
  });

  it("loads everything up to the end of the base year, in UTC", async () => {
    vi.mocked(findTransactions).mockResolvedValue([]);
    await getTaxReport("user-1", 2025);
    expect(findTransactions).toHaveBeenCalledWith("user-1", {
      until: new Date("2025-12-31T23:59:59.999Z"),
    });
  });

  it("prefers the rate stored on the transaction", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({
        fxSnapshots: { "USD/BRL": { source: "PTAX", buy: 5, sell: 5.1 } },
      }),
    ]);
    const { assets } = await getTaxReport("user-1", 2025);
    expect(assets[0].totalCostBrl).toBeCloseTo(5100);
    expect(loadPtaxRates).toHaveBeenCalledWith([]);
  });

  it("falls back to the stored rates, with one query", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({}),
      transaction({ type: "DIVIDEND", unitPrice: 1 }),
    ]);
    const { assets, dividends } = await getTaxReport("user-1", 2025);
    expect(assets[0].totalCostBrl).toBeCloseTo(4900);
    expect(dividends[0].grossBrl).toBeCloseTo(48);
    expect(loadPtaxRates).toHaveBeenCalledTimes(1);
  });

  it("reports a date without its own rate instead of borrowing one", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({ symbol: "VT" }),
      transaction({ symbol: "VOO", date: new Date("2025-08-02") }),
    ]);
    const { assets, missingRates } = await getTaxReport("user-1", 2025);
    expect(assets.map(({ symbol }) => symbol)).toEqual(["VT"]);
    expect(missingRates.map(({ symbol }) => symbol)).toEqual(["VOO"]);
  });

  it("ignores BRL accounts", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({ account: { id: "b", name: "Banco", currency: "BRL" } }),
    ]);
    const { assets, missingRates } = await getTaxReport("user-1", 2025);
    expect(assets).toEqual([]);
    expect(missingRates).toEqual([]);
  });
});
