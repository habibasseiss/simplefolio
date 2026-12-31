import { beforeEach, describe, expect, it, vi } from "vitest";
import { findUsdRates } from "@/data/fx-rates";
import { findPrices } from "@/data/prices";
import { findSymbolNames } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { fetchUsdRate } from "@/integrations/yahoo";
import { loadConverter } from "../fx";
import { loadPortfolio } from "../portfolio";

vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("@/integrations/yahoo");
vi.mock("@/data/fx-rates");
vi.mock("@/data/prices");
vi.mock("@/data/symbols");
vi.mock("@/data/transactions");

const USD_RATES: Record<string, number> = { BRL: 5, GBP: 0.8, EUR: 0.9 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(fetchUsdRate).mockImplementation(async (currency) => {
    const rate = USD_RATES[currency];
    if (!rate) throw new Error("unavailable");
    return rate;
  });
  vi.mocked(findUsdRates).mockResolvedValue(new Map());
  vi.mocked(findSymbolNames).mockResolvedValue(new Map([["VT", "World"]]));
});

describe("loadConverter", () => {
  it("converts through USD and keeps the target currency exact", async () => {
    const { rateOf } = await loadConverter(["USD", "GBP"], "BRL");
    expect(rateOf("BRL")).toBe(1);
    expect(rateOf("USD")).toBe(5);
    expect(rateOf("GBP")).toBe(6.25);
    expect(rateOf("GBp")).toBeCloseTo(0.0625);
  });

  it("throws for a missing rate instead of using 1", async () => {
    const converter = await loadConverter(["XXX"], "USD");
    expect(converter.has("XXX")).toBe(false);
    expect(() => converter.rateOf("XXX")).toThrow("No exchange rate");
  });

  it("makes no request when nothing needs converting", async () => {
    await loadConverter(["BRL"], "BRL");
    expect(fetchUsdRate).not.toHaveBeenCalled();
  });

  it("prefers today's stored rate and only asks for the missing ones", async () => {
    vi.mocked(findUsdRates).mockResolvedValue(new Map([["BRL", 4]]));
    const { rateOf } = await loadConverter(["USD", "GBP"], "BRL");
    expect(rateOf("USD")).toBe(4);
    expect(rateOf("GBP")).toBe(5);
    expect(fetchUsdRate).toHaveBeenCalledExactlyOnceWith("GBP");
  });

  it("asks the provider when the stored rates cannot be read", async () => {
    vi.mocked(findUsdRates).mockRejectedValue(new Error("D1 down"));
    const { rateOf } = await loadConverter(["USD"], "BRL");
    expect(rateOf("USD")).toBe(5);
  });
});

describe("loadPortfolio", () => {
  const buy = (symbol: string, currency: string) =>
    ({
      symbol,
      type: "BUY",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
      date: new Date("2024-01-01"),
      quantity: 2,
      unitPrice: 100,
      fee: 0,
      account: { id: "a", name: "A", currency },
    }) as TransactionRow;
  const price = (currency: string) => [
    { date: new Date("2024-01-08"), close: 110, currency },
  ];

  it("values holdings in the display currency", async () => {
    vi.mocked(findTransactions).mockResolvedValue([buy("VT", "USD")]);
    vi.mocked(findPrices).mockResolvedValue(new Map([["VT", price("USD")]]));

    const portfolio = await loadPortfolio("default", "BRL");

    expect(portfolio.warnings).toEqual([]);
    expect(portfolio.holdings).toHaveLength(1);
    expect(portfolio.holdings[0]).toMatchObject({
      name: "World",
      value: 1100,
      cost: 1000,
      pnl: 100,
    });
  });

  it("excludes and reports symbols whose rate is missing", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      buy("VT", "USD"),
      buy("ODD", "XXX"),
      buy("ODD2", "USD"),
    ]);
    vi.mocked(findPrices).mockResolvedValue(
      new Map([["VT", price("USD")], ["ODD2", price("YYY")]]),
    );

    const portfolio = await loadPortfolio("default", "USD");

    expect(portfolio.holdings.map((h) => h.symbol)).toEqual(["VT"]);
    expect(portfolio.transactions).toHaveLength(1);
    expect(portfolio.allTransactions).toHaveLength(3);
    expect(portfolio.warnings).toEqual([
      "No exchange rate for XXX, YYY. Not included in the totals: ODD, ODD2.",
    ]);
  });

  it("shows USD when the display currency has no rate", async () => {
    vi.mocked(findTransactions).mockResolvedValue([buy("VT", "USD")]);
    vi.mocked(findPrices).mockResolvedValue(new Map([["VT", price("USD")]]));

    const portfolio = await loadPortfolio("default", "XXX");

    expect(portfolio.currency).toBe("USD");
    expect(portfolio.holdings[0]?.value).toBe(220);
    expect(portfolio.warnings[0]).toContain("XXX exchange rate is unavailable");
  });
});
