import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAccountById } from "@/data/accounts";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { getAgentTransactions } from "../agent";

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
