import { findAccountById } from "@/data/accounts";
import { saveSymbol } from "@/data/symbols";
import {
  createTransactions,
  deleteTransaction,
  findTransactionById,
  type TransactionRow,
  updateTransaction,
} from "@/data/transactions";
import { fetchSymbolInfo } from "@/integrations/yahoo";
import { getPtaxSnapshot } from "@/services/sync/ptax";
import { revalidatePath } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTesouroTransactionAction,
  updateTesouroTransactionAction,
} from "../tesouro.actions";
import {
  createTransactionAction,
  deleteTransactionAction,
  updateTransactionAction,
} from "../transaction.actions";
import { defined } from "@/domain/required";

vi.mock("@/data/accounts");
vi.mock("@/data/symbols");
vi.mock("@/data/transactions");
vi.mock("@/data/user", () => ({ getCurrentUserId: () => "user-1" }));
vi.mock("@/integrations/yahoo");
vi.mock("@/services/sync/ptax", () => ({ getPtaxSnapshot: vi.fn() }));
vi.mock("next/cache");
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));

const SNAPSHOT = { "USD/BRL": { source: "PTAX", buy: 5.1, sell: 5.2 } };

const CURRENCIES: Record<string, string> = {
  "acc-1": "USD",
  "acc-2": "USD",
  "acc-brl": "BRL",
};

const stored = {
  id: "tx-1",
  type: "BUY",
  symbol: "AAPL",
  instrumentType: "EQUITY",
  instrumentProvider: "YAHOO",
  date: new Date("2024-03-01"),
  isDrip: true,
  accountId: "acc-1",
  account: { id: "acc-1", name: "One", currency: "USD" },
} as TransactionRow;

const equityFields = {
  type: "BUY",
  symbol: "aapl",
  date: "2024-03-01",
  quantity: "10",
  unitPrice: "150",
};

const bondFields = {
  type: "BUY",
  bondName: "Tesouro IPCA+ 2029",
  date: "2024-03-01",
  quantity: "0.5",
  unitPrice: "3000",
};

function form(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    formData.append(name, value);
  }
  return formData;
}

/** The data argument of the last stored update. */
const updatedData = () => defined(vi.mocked(updateTransaction).mock.lastCall)[1];

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(findAccountById).mockImplementation((async (id: string) =>
    CURRENCIES[id]
      ? { id, currency: CURRENCIES[id] }
      : null) as unknown as typeof findAccountById);
  vi.mocked(findTransactionById).mockResolvedValue(stored);
  vi.mocked(getPtaxSnapshot).mockResolvedValue(SNAPSHOT);
  vi.mocked(fetchSymbolInfo).mockResolvedValue({
    name: "Apple Inc.",
    exchange: "NASDAQ",
  });
});

describe("createTransactionAction", () => {
  it("saves the transaction and its FX snapshot in one write", async () => {
    await expect(
      createTransactionAction("acc-1", { ok: true }, form(equityFields)),
    ).rejects.toThrow("redirect:/accounts/acc-1");

    expect(getPtaxSnapshot).toHaveBeenCalledWith("USD", stored.date);
    expect(createTransactions).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        accountId: "acc-1",
        type: "BUY",
        symbol: "AAPL",
        quantity: 10,
        unitPrice: 150,
        fxSnapshots: SNAPSHOT,
      }),
    ]);
    expect(updateTransaction).not.toHaveBeenCalled();
    expect(saveSymbol).toHaveBeenCalledWith({
      ticker: "AAPL",
      name: "Apple Inc.",
      exchange: "NASDAQ",
      instrumentType: "EQUITY",
      instrumentProvider: "YAHOO",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/accounts/acc-1");
  });

  it("prefers the account chosen in the form", async () => {
    await expect(
      createTransactionAction(
        "acc-1",
        { ok: true },
        form({ ...equityFields, accountId: "acc-2" }),
      ),
    ).rejects.toThrow("redirect:/accounts/acc-2");
  });

  it("applies the configured NRA tax only when its box is checked", async () => {
    vi.stubEnv("NRA_TAX", "0.3");
    const dividend = { ...equityFields, type: "DIVIDEND" };
    const submit = (fields: Record<string, string>) =>
      createTransactionAction("acc-1", { ok: true }, form(fields)).catch(() => {});

    await submit({ ...dividend, applyNraTax: "0.3" });
    await submit(dividend);

    expect(
      vi.mocked(createTransactions).mock.calls.map(([[row]]) => row?.nraTax),
    ).toEqual([0.3, null]);
  });

  it("returns field errors without saving", async () => {
    const result = await createTransactionAction("acc-1", { ok: true }, form({}));
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { symbol: expect.anything() },
    });
    expect(createTransactions).not.toHaveBeenCalled();
  });

  it("throws for an account of someone else", async () => {
    await expect(
      createTransactionAction("acc-other", { ok: true }, form(equityFields)),
    ).rejects.toThrow("Account not found");
    expect(createTransactions).not.toHaveBeenCalled();
  });
});

describe("updateTransactionAction", () => {
  it("saves a moved transaction and revalidates both accounts", async () => {
    await expect(
      updateTransactionAction(
        "tx-1",
        { ok: true },
        form({
          ...equityFields,
          accountId: "acc-2",
          symbol: "MSFT",
          date: "2024-04-01",
          fee: "1.5",
        }),
      ),
    ).rejects.toThrow("redirect:/accounts/acc-2");

    expect(updateTransaction).toHaveBeenCalledExactlyOnceWith(
      "tx-1",
      expect.objectContaining({
        accountId: "acc-2",
        symbol: "MSFT",
        date: new Date("2024-04-01"),
        fee: 1.5,
        fxSnapshots: SNAPSHOT,
      }),
    );
    expect(getPtaxSnapshot).toHaveBeenCalledWith("USD", new Date("2024-04-01"));
    expect(saveSymbol).toHaveBeenCalledWith(
      expect.objectContaining({ ticker: "MSFT", instrumentProvider: "YAHOO" }),
    );
    expect(revalidatePath).toHaveBeenCalledWith("/accounts/acc-1");
    expect(revalidatePath).toHaveBeenCalledWith("/accounts/acc-2");
  });

  it("keeps the snapshot and isDrip when neither date nor currency changed", async () => {
    await expect(
      updateTransactionAction(
        "tx-1",
        { ok: true },
        form({ ...equityFields, accountId: "acc-2" }),
      ),
    ).rejects.toThrow("redirect:");

    expect(getPtaxSnapshot).not.toHaveBeenCalled();
    expect(updatedData()).not.toHaveProperty("fxSnapshots");
    expect(updatedData()).not.toHaveProperty("isDrip");
  });

  it("clears a stale snapshot when no new one can be determined", async () => {
    vi.mocked(getPtaxSnapshot).mockResolvedValue(null);
    await expect(
      updateTransactionAction(
        "tx-1",
        { ok: true },
        form({ ...equityFields, accountId: "acc-brl" }),
      ),
    ).rejects.toThrow("redirect:");

    expect(getPtaxSnapshot).toHaveBeenCalledWith("BRL", stored.date);
    expect(updatedData()).toHaveProperty("fxSnapshots", null);
  });

  it("returns an error when the transaction is not found", async () => {
    vi.mocked(findTransactionById).mockResolvedValue(null);
    expect(await updateTransactionAction("missing", { ok: true }, form({}))).toEqual({
      ok: false,
      error: "Transaction not found",
    });
    expect(updateTransaction).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("Tesouro transaction actions", () => {
  it("stores the bond under its ticker and keeps the published name", async () => {
    await expect(
      createTesouroTransactionAction(
        "acc-brl",
        { ok: true },
        form({ ...bondFields, purchaseRate: "" }),
      ),
    ).rejects.toThrow("redirect:/accounts/acc-brl");

    expect(createTransactions).toHaveBeenCalledWith([
      expect.objectContaining({
        symbol: "TESOURO_IPCA+_2029",
        instrumentType: "BOND",
        instrumentProvider: "TESOURO",
        purchaseRate: null,
        fee: 0,
      }),
    ]);
    expect(saveSymbol).toHaveBeenCalledWith({
      ticker: "TESOURO_IPCA+_2029",
      name: "Tesouro IPCA+ 2029",
      exchange: "Tesouro Direto",
      instrumentType: "BOND",
      instrumentProvider: "TESOURO",
    });
    expect(fetchSymbolInfo).not.toHaveBeenCalled();
  });

  it("does not reset fields that an update omits", async () => {
    await expect(
      updateTesouroTransactionAction("tx-1", { ok: true }, form({ quantity: "2" })),
    ).rejects.toThrow("redirect:");
    expect(updatedData()).toEqual({ quantity: 2, accountId: "acc-1" });
  });

  it("stores the contracted rate as a number", async () => {
    await expect(
      updateTesouroTransactionAction("tx-1", { ok: true }, form({ purchaseRate: "6.12" })),
    ).rejects.toThrow("redirect:");
    expect(updatedData()).toHaveProperty("purchaseRate", 6.12);
  });
});

describe("deleteTransactionAction", () => {
  it("deletes the transaction and returns to its account", async () => {
    await expect(deleteTransactionAction("tx-1")).rejects.toThrow(
      "redirect:/accounts/acc-1",
    );
    expect(deleteTransaction).toHaveBeenCalledWith("tx-1");
    expect(revalidatePath).toHaveBeenCalledWith("/accounts/acc-1");
  });

  it("returns an error when the transaction is not found", async () => {
    vi.mocked(findTransactionById).mockResolvedValue(null);
    expect(await deleteTransactionAction("missing")).toEqual({
      ok: false,
      error: "Transaction not found",
    });
    expect(deleteTransaction).not.toHaveBeenCalled();
  });
});
