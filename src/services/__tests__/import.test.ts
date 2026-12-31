import { findAccounts } from "@/data/accounts";
import { saveSymbol } from "@/data/symbols";
import {
  createTransactions,
  createTransactionsWithAccounts,
} from "@/data/transactions";
import { fetchSymbolInfo } from "@/integrations/yahoo";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { batchImport } from "../import";

vi.mock("@/data/accounts");
vi.mock("@/data/symbols");
vi.mock("@/data/transactions");
vi.mock("@/integrations/yahoo");
vi.mock("@/services/sync/ptax", () => ({ getPtaxSnapshot: vi.fn() }));

const HEADER =
  "type,symbol,instrument_provider,date,quantity,currency,unitprice,fee,account";
const toCsv = (...rows: string[]) => [HEADER, ...rows].join("\n");

const account = (id: string, name: string) =>
  ({ id, name }) as Awaited<ReturnType<typeof findAccounts>>[number];

describe("batchImport", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(findAccounts).mockResolvedValue([account("acc-1", "Schwab")]);
    vi.mocked(createTransactions).mockImplementation(async (rows) => rows.length);
    vi.mocked(createTransactionsWithAccounts).mockImplementation(
      async ({ transactions }) => transactions.length,
    );
    vi.mocked(fetchSymbolInfo).mockResolvedValue({
      name: "Vanguard",
      exchange: "NYSE",
    });
  });

  it("reports missing columns without touching the database", async () => {
    const result = await batchImport("user-1", "type,symbol\nBUY,VT");
    expect(result).toMatchObject({ imported: 0, failed: 1 });
    expect(result.results[0]).toMatchObject({
      row: 0,
      reason: expect.stringContaining("Missing required columns: date"),
    });
    expect(findAccounts).not.toHaveBeenCalled();
  });

  it("writes all valid rows at once and reports the invalid ones", async () => {
    const result = await batchImport(
      "user-1",
      toCsv(
        "BUY,VT,,2025-01-01,1,USD,10,0,SCHWAB",
        "BUY,VT,,2025-01-01,-1,USD,10,0,Never Created",
        "SELL,VT,,2025-01-02,1,USD,11,0,schwab",
      ),
    );

    expect(createTransactionsWithAccounts).not.toHaveBeenCalled();
    expect(findAccounts).toHaveBeenCalledTimes(1);
    expect(createTransactions).toHaveBeenCalledTimes(1);
    expect(createTransactions).toHaveBeenCalledWith([
      expect.objectContaining({ type: "BUY", accountId: "acc-1" }),
      expect.objectContaining({ type: "SELL", accountId: "acc-1" }),
    ]);
    expect(result).toMatchObject({ imported: 2, failed: 1 });
    expect(result.results.map(({ row, status }) => [row, status])).toEqual([
      [2, "ok"],
      [3, "error"],
      [4, "ok"],
    ]);
    expect(result.results[0]).toMatchObject({ account: "Schwab" });
  });

  it("batches each new account once with its transactions and flags its first row", async () => {
    const { results } = await batchImport(
      "user-1",
      toCsv(
        "BUY,VT,,2025-01-01,1,EUR,10,0,Degiro",
        "BUY,VT,,2025-01-02,1,EUR,10,0,DEGIRO",
      ),
    );
    expect(createTransactions).not.toHaveBeenCalled();
    expect(createTransactionsWithAccounts).toHaveBeenCalledTimes(1);
    const call = vi.mocked(createTransactionsWithAccounts).mock.calls[0]?.[0];
    expect(call?.userId).toBe("user-1");
    expect(call?.newAccounts).toEqual([
      { id: expect.any(String), name: "Degiro", currency: "EUR" },
    ]);
    expect(call?.transactions).toEqual([
      expect.objectContaining({ accountId: call?.newAccounts[0]?.id }),
      expect.objectContaining({ accountId: call?.newAccounts[0]?.id }),
    ]);
    expect(results).toMatchObject([
      { created: true, account: "Degiro" },
      { created: false, account: "Degiro" },
    ]);
  });

  it("reverses multi-day newest-first exports and honors explicit rowOrder for same-day files", async () => {
    await batchImport(
      "user-1",
      toCsv(
        "SELL,ACME,,2025-01-02,10,USD,160,0,Schwab",
        "BUY,ACME,,2025-01-02,10,USD,150,0,Schwab",
        "BUY,ACME,,2025-01-01,10,USD,100,0,Schwab",
      ),
    );
    expect(
      vi
        .mocked(createTransactions)
        .mock.calls[0]?.[0].map((tx) => `${tx.type}@${tx.unitPrice}`),
    ).toEqual(["BUY@100", "BUY@150", "SELL@160"]);

    vi.mocked(createTransactions).mockClear();
    // Ambiguous same-day BUY+SELL CSV must require explicit rowOrder under "auto" without touching the DB.
    const ambiguousResult = await batchImport(
      "user-1",
      toCsv(
        "SELL,ACME,,2025-01-02,10,USD,160,0,Schwab",
        "BUY,ACME,,2025-01-02,10,USD,150,0,Schwab",
      ),
    );
    expect(ambiguousResult).toMatchObject({ imported: 0, failed: 1 });
    expect(ambiguousResult.results[0]).toMatchObject({
      row: 0,
      status: "error",
      reason: expect.stringMatching(/oldest first|newest first/i),
    });
    expect(createTransactions).not.toHaveBeenCalled();

    await batchImport(
      "user-1",
      toCsv(
        "SELL,ACME,,2025-01-02,10,USD,160,0,Schwab",
        "BUY,ACME,,2025-01-02,10,USD,150,0,Schwab",
      ),
      { rowOrder: "newest-first" },
    );
    expect(
      vi
        .mocked(createTransactions)
        .mock.calls[0]?.[0].map((tx) => `${tx.type}@${tx.unitPrice}`),
    ).toEqual(["BUY@150", "SELL@160"]);
  });

  it("marks the valid rows as errors when the write fails", async () => {
    vi.mocked(createTransactions).mockRejectedValue(new Error("db down"));
    const result = await batchImport(
      "user-1",
      toCsv(
        "BUY,VT,,2025-01-01,1,USD,10,0,Schwab",
        "BUY,VT,,2025-01-01,1,USD,10,0,",
      ),
    );
    expect(result).toMatchObject({
      imported: 0,
      failed: 2,
      results: [{ reason: "db down" }, { reason: "Account name is empty" }],
    });
    expect(saveSymbol).not.toHaveBeenCalled();
  });

  it("registers each symbol once with its own provider", async () => {
    await batchImport(
      "user-1",
      toCsv(
        "BUY,VT,,2025-01-01,1,USD,10,0,Schwab",
        "BUY,VT,,2025-01-02,1,USD,10,0,Schwab",
        "BUY,TESOURO_SELIC_2029,TESOURO,2025-01-01,1,BRL,10,0,Schwab",
      ),
    );
    expect(fetchSymbolInfo).toHaveBeenCalledExactlyOnceWith("VT");
    expect(vi.mocked(saveSymbol).mock.calls.flat()).toEqual([
      {
        ticker: "TESOURO_SELIC_2029",
        name: "Tesouro Selic 2029",
        exchange: "Tesouro Direto",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
      },
      {
        ticker: "VT",
        name: "Vanguard",
        exchange: "NYSE",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
      },
    ]);
  });

  it("stays successful when a symbol cannot be registered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(saveSymbol).mockRejectedValue(new Error("db down"));
    const result = await batchImport(
      "user-1",
      toCsv("BUY,VT,,2025-01-01,1,USD,10,0,Schwab"),
    );
    expect(result).toMatchObject({ imported: 1, failed: 0 });
  });
});
