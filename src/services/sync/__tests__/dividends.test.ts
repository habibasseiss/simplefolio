import { beforeEach, describe, expect, it, vi } from "vitest";
import { findPrices, findStoredPriceStates } from "@/data/prices";
import {
  createTransactions,
  findTransactions,
  type TransactionRow,
} from "@/data/transactions";
import { fetchDividends } from "@/integrations/yahoo";
import { importAllDividends, importDividends } from "../dividends";

vi.mock("@/data/prices");
vi.mock("@/data/transactions");
vi.mock("@/integrations/yahoo");

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

function row(overrides: Partial<TransactionRow> = {}): TransactionRow {
  return {
    type: "BUY",
    symbol: "VT",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    accountId: "a",
    date: day("2024-01-01"),
    quantity: 100,
    reinvestDividends: false,
    isDrip: false,
    ...overrides,
  } as TransactionRow;
}

function storePrices(needsReload: boolean) {
  vi.mocked(findStoredPriceStates).mockResolvedValue(
    new Map([["VT", { earliestDate: day("2024-01-01"), latestDate: day("2024-03-18"), needsReload }]]),
  );
  vi.mocked(findPrices).mockImplementation(async (instruments) =>
    new Map(
      instruments.map(({ symbol }) => [
        symbol,
        [
          { date: day("2024-03-04"), close: 150, currency: "USD" },
          { date: day("2024-03-18"), close: 999, currency: "USD" },
        ],
      ]),
    ),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("NRA_TAX", "0.15");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(findTransactions).mockResolvedValue([row()]);
  vi.mocked(fetchDividends).mockResolvedValue([
    { exDate: day("2024-03-01"), amount: 1.5 },
  ]);
  storePrices(false);
});

describe("importDividends", () => {
  it("writes dividends and DRIP buys of all accounts in one call", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ reinvestDividends: true }),
      row({ accountId: "b", quantity: 5 }),
    ]);
    expect(await importDividends("u", "VT")).toEqual({
      inserted: 2,
      skipped: 0,
    });
    expect(findTransactions).toHaveBeenCalledWith("u", { symbol: "VT" });
    expect(createTransactions).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        accountId: "a",
        type: "DIVIDEND",
        symbol: "VT",
        quantity: 100,
        unitPrice: 1.5,
        nraTax: 0.15,
        fee: 0,
      }),
      expect.objectContaining({
        accountId: "a",
        type: "BUY",
        isDrip: true,
        date: day("2024-03-01"),
        quantity: expect.closeTo(0.85),
        unitPrice: 150,
      }),
      expect.objectContaining({ accountId: "b", type: "DIVIDEND", quantity: 5 }),
    ]);
  });

  it("fetches only from the latest stored dividend", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ type: "DIVIDEND", date: day("2024-03-01") }),
      row({ type: "DIVIDEND", date: day("2023-12-01") }),
      row({ date: day("2023-01-01") }),
    ]);
    expect(await importDividends("u", "VT")).toEqual({
      inserted: 0,
      skipped: 1,
    });
    expect(fetchDividends).toHaveBeenCalledWith("VT", day("2024-03-01"));
  });

  it("treats an empty answer as success", async () => {
    vi.mocked(fetchDividends).mockResolvedValue([]);
    expect(await importDividends("u", "VT")).toEqual({
      inserted: 0,
      skipped: 0,
    });
    expect(fetchDividends).toHaveBeenCalledWith("VT", undefined);
  });

  it("reports fetch and save failures", async () => {
    vi.mocked(fetchDividends).mockRejectedValueOnce(new Error("down"));
    expect((await importDividends("u", "VT")).error).toBe(
      "Failed to fetch dividends",
    );
    vi.mocked(createTransactions).mockRejectedValueOnce(new Error("db"));
    expect(await importDividends("u", "VT")).toEqual({
      inserted: 0,
      skipped: 0,
      error: "Failed to save dividends",
    });
  });

  it("reports a symbol nobody holds", async () => {
    vi.mocked(findTransactions).mockResolvedValue([]);
    expect((await importDividends("u", "VT")).error).toBe("No accounts hold VT");
  });

  it.each([
    ["is missing", () => vi.mocked(findPrices).mockResolvedValue(new Map())],
    ["is still dividend-adjusted", () => storePrices(true)],
  ])("writes nothing when the reinvestment price %s", async (_, arrange) => {
    arrange();
    vi.mocked(findTransactions).mockResolvedValue([
      row({ reinvestDividends: true }),
    ]);
    const result = await importDividends("u", "VT");
    expect(result).toMatchObject({ inserted: 0, skipped: 0 });
    expect(result.error).toContain("2024-03-01");
    expect(result.error).toContain("Sync prices first");
    expect(createTransactions).not.toHaveBeenCalled();
  });
});

describe("importAllDividends", () => {
  it("covers Yahoo equities only and collects errors per symbol", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row(),
      row({ symbol: "BAD" }),
      row({
        symbol: "BOND",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
      }),
    ]);
    vi.mocked(fetchDividends).mockImplementation(async (symbol) => {
      if (symbol === "BAD") throw new Error("down");
      return [{ exDate: day("2024-03-01"), amount: 1 }];
    });
    expect(await importAllDividends("u")).toEqual({
      inserted: 1,
      skipped: 0,
      errors: [{ symbol: "BAD", error: "Failed to fetch dividends" }],
    });
    expect(fetchDividends).toHaveBeenCalledTimes(2);
    expect(findTransactions).toHaveBeenCalledOnce();
  });
});
