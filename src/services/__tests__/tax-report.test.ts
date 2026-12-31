import { FxRateTable, loadPtaxRates } from "@/data/fx-rates";
import { findRefundableSymbols } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTaxReport } from "../tax-report";
import { defined } from "@/domain/required";

vi.mock("@/data/symbols");
vi.mock("@/data/transactions");
vi.mock("@/data/fx-rates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/fx-rates")>()),
  loadPtaxRates: vi.fn(),
}));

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

const snapshot = { "USD/BRL": { source: "PTAX", buy: 5, sell: 5.1 } };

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
    vi.mocked(findRefundableSymbols).mockResolvedValue(new Set());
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
    expect(assets[0]?.totalCostBrl).toBeCloseTo(5100);
    expect(loadPtaxRates).toHaveBeenCalledWith([]);
  });

  it("falls back to the stored rates, with one query", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({}),
      transaction({ type: "DIVIDEND", unitPrice: 1 }),
    ]);
    const { assets, dividends } = await getTaxReport("user-1", 2025);
    expect(assets[0]?.totalCostBrl).toBeCloseTo(4900);
    expect(dividends[0]?.grossBrl).toBeCloseTo(49);
    expect(loadPtaxRates).toHaveBeenCalledTimes(1);
  });

  it("converts a sale at the rate of its settlement date", async () => {
    vi.mocked(loadPtaxRates).mockResolvedValue(
      new FxRateTable([
        storedRate,
        { ...storedRate, date: new Date("2025-08-04"), sellRate: 5.5 },
      ]),
    );
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({ date: new Date("2025-07-01"), fxSnapshots: snapshot }),
      transaction({ type: "SELL", fxSnapshots: snapshot }),
    ]);
    const { capitalGains } = await getTaxReport("user-1", 2025);
    expect(capitalGains[0]?.saleValueBrl).toBeCloseTo(5500);
    expect(loadPtaxRates).toHaveBeenCalledWith(["USD"]);
  });

  it("reports a sale without the rate of its settlement date", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({ date: new Date("2025-07-01"), fxSnapshots: snapshot }),
      transaction({ type: "SELL", fxSnapshots: snapshot }),
    ]);
    const { missingRates } = await getTaxReport("user-1", 2025);
    expect(missingRates).toMatchObject([
      {
        type: "SELL",
        date: new Date("2025-08-01"),
        rateDate: new Date("2025-08-04"),
      },
    ]);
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

  it("gives no credit for symbols marked as refundable", async () => {
    vi.mocked(findRefundableSymbols).mockResolvedValue(new Set(["SGOV"]));
    vi.mocked(findTransactions).mockResolvedValue([
      transaction({ type: "DIVIDEND", symbol: "SGOV", nraTax: 0.3 }),
      transaction({ type: "DIVIDEND", symbol: "VT", nraTax: 0.3 }),
    ]);
    const { assetResults } = await getTaxReport("user-1", 2025);
    expect(
      assetResults.map(({ symbol, foreignTaxCreditBrl }) => [
        symbol,
        defined(foreignTaxCreditBrl) > 0,
      ]),
    ).toEqual([
      ["SGOV", false],
      ["VT", true],
    ]);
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
