import { beforeEach, describe, expect, it, vi } from "vitest";
import { findPrices, findStoredPriceStates } from "@/data/prices";
import {
  findDividendImportClaims,
  findTransactions,
  saveDividendEvent,
  type TransactionRow,
} from "@/data/transactions";
import { buildDividendImportEventKey } from "@/domain/portfolio/dividends";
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
    unitPrice: 100,
    reinvestDividends: false,
    isDrip: false,
    ...overrides,
  } as TransactionRow;
}

function storePrices(needsReload: boolean) {
  vi.mocked(findStoredPriceStates).mockResolvedValue(
    new Map([
      [
        "VT",
        {
          earliestDate: day("2024-01-01"),
          latestDate: day("2024-03-18"),
          needsReload,
        },
      ],
    ]),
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
  vi.mocked(findDividendImportClaims).mockResolvedValue(new Map());
  vi.mocked(fetchDividends).mockResolvedValue([
    { exDate: day("2024-03-01"), amount: 1.5 },
  ]);
  vi.mocked(saveDividendEvent).mockResolvedValue(true);
  storePrices(false);
});

describe("importDividends", () => {
  it("saves each account payout and optional DRIP atomically under its event key", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ reinvestDividends: true }),
      row({ accountId: "b", quantity: 5 }),
    ]);
    expect(await importDividends("u", "VT")).toEqual({
      status: "ok",
      inserted: 2,
      skipped: 0,
    });
    expect(findTransactions).toHaveBeenCalledWith("u", { symbol: "VT" });
    expect(saveDividendEvent).toHaveBeenCalledTimes(2);
    expect(saveDividendEvent).toHaveBeenNthCalledWith(
      1,
      buildDividendImportEventKey({
        provider: "YAHOO",
        accountId: "a",
        instrumentType: "EQUITY",
        symbol: "VT",
        exDate: day("2024-03-01"),
        amount: 1.5,
      }),
      [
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
      ],
    );
    expect(saveDividendEvent).toHaveBeenNthCalledWith(
      2,
      buildDividendImportEventKey({
        provider: "YAHOO",
        accountId: "b",
        instrumentType: "EQUITY",
        symbol: "VT",
        exDate: day("2024-03-01"),
        amount: 1.5,
      }),
      [
        expect.objectContaining({
          accountId: "b",
          type: "DIVIDEND",
          quantity: 5,
        }),
      ],
    );
  });

  it("counts a verified event-key replay as skipped rather than inserted", async () => {
    vi.mocked(saveDividendEvent).mockResolvedValueOnce(false);
    expect(await importDividends("u", "VT")).toEqual({
      status: "ok",
      inserted: 0,
      skipped: 1,
    });
  });

  it("fetches from the earliest eligible buy date across accounts so older gaps and deleted payouts recover", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ accountId: "b", type: "DIVIDEND", date: day("2024-09-01") }),
      row({ accountId: "b", type: "DIVIDEND", date: day("2024-06-01") }),
      row({ accountId: "b", date: day("2024-02-01") }),
      row({ accountId: "a", date: day("2023-01-01") }),
    ]);
    const feed = [
      { exDate: day("2024-06-01"), amount: 1.0 },
      { exDate: day("2024-09-01"), amount: 1.2 },
    ];
    vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
      feed.filter((item) => !from || item.exDate >= from),
    );
    expect(await importDividends("u", "VT")).toEqual({
      status: "ok",
      inserted: 2,
      skipped: 2,
    });
    expect(fetchDividends).toHaveBeenCalledWith("VT", day("2023-01-01"));
    expect(saveDividendEvent).toHaveBeenCalledTimes(2);
  });

  it("saves unrelated payouts even when another date for the same symbol is ambiguous", async () => {
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-06-01"), amount: 1.0 },
      { exDate: day("2024-09-15"), amount: 0.5 },
      { exDate: day("2024-09-15"), amount: 0.5 },
      { exDate: day("2024-12-01"), amount: 1.2 },
    ]);
    const result = await importDividends("u", "VT");
    expect(result.inserted).toBe(2);
    expect(result.error).toMatch(/Ambiguous same-day dividend payouts/i);
    expect(result.error).toContain("2024-09-15");
    expect(saveDividendEvent).toHaveBeenCalledTimes(2);
  });

  it("warns visibly when historical payouts are skipped on or before an account's latest unclaimed dividend", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ accountId: "a", date: day("2024-01-01") }),
      row({
        id: "manual-mar",
        accountId: "a",
        type: "DIVIDEND",
        date: day("2024-03-22"),
        unitPrice: 0.5,
      }),
      row({
        id: "manual-jun",
        accountId: "a",
        type: "DIVIDEND",
        date: day("2024-06-22"),
        unitPrice: 0.6,
      }),
    ]);
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-03-15"), amount: 0.5 },
      { exDate: day("2024-06-15"), amount: 0.6 },
      { exDate: day("2024-09-15"), amount: 0.7 },
    ]);

    const single = await importDividends("u", "VT");
    expect(single.error).toBeUndefined();
    expect(single.inserted).toBe(1);
    expect(single.skipped).toBe(2);
    expect(single.warning).toMatch(/2024-03-15/);
    expect(single.warning).toMatch(/1 more/);
    expect(saveDividendEvent).toHaveBeenCalledTimes(1);

    const all = await importAllDividends("u");
    expect(all.errors).toEqual([]);
    expect(all.inserted).toBe(1);
    expect(all.warnings).toEqual([
      { symbol: "VT", warning: expect.stringContaining("2024-03-15") },
    ]);
  });

  it("defers later reinvesting payouts visibly on ambiguity while independent accounts continue", async () => {
    vi.mocked(findTransactions).mockResolvedValue([
      row({ accountId: "reinv", date: day("2024-01-01"), reinvestDividends: true }),
      row({ accountId: "cash", date: day("2024-01-01"), reinvestDividends: false }),
    ]);
    vi.mocked(findPrices).mockResolvedValue(
      new Map([
        [
          "VT",
          [
            { date: day("2024-06-03"), close: 10, currency: "USD" },
            { date: day("2024-09-02"), close: 10, currency: "USD" },
          ],
        ],
      ]),
    );
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-06-01"), amount: 1 },
      { exDate: day("2024-09-01"), amount: 1 },
    ]);

    const result = await importDividends("u", "VT");
    expect(result.inserted).toBe(1);
    expect(result.error).toMatch(/2024-06-01/);
    expect(result.error).toMatch(/2024-09-01/);
    expect(result.error).toMatch(/deferred/i);
    expect(saveDividendEvent).toHaveBeenCalledTimes(1);
    expect(saveDividendEvent).toHaveBeenCalledWith(
      expect.stringContaining("|cash|"),
      expect.any(Array),
    );
  });

  it("threads persisted claim ex-dates from findDividendImportClaims so date-edited payouts do not duplicate after provider amount revisions", async () => {
    const oldKey = buildDividendImportEventKey({
      provider: "YAHOO",
      accountId: "a",
      instrumentType: "EQUITY",
      symbol: "VT",
      exDate: day("2024-03-15"),
      amount: 0.5,
    });
    vi.mocked(findTransactions).mockResolvedValue([
      row({ id: "buy-1", date: day("2024-01-01"), reinvestDividends: true }),
      row({
        id: "div-1",
        type: "DIVIDEND",
        date: day("2024-03-22"),
        quantity: 100,
        unitPrice: 0.5,
      }),
      row({
        id: "drip-1",
        type: "BUY",
        isDrip: true,
        date: day("2024-03-22"),
        quantity: 5,
        unitPrice: 10,
      }),
    ]);
    vi.mocked(findDividendImportClaims).mockResolvedValue(
      new Map([
        [
          "div-1",
          {
            eventKey: oldKey,
            provider: "YAHOO",
            accountId: "a",
            symbol: "VT",
            exDate: day("2024-03-15"),
          },
        ],
      ]),
    );
    vi.mocked(fetchDividends).mockResolvedValue([
      { exDate: day("2024-03-15"), amount: 0.25 },
    ]);

    const result = await importDividends("u", "VT");
    expect(result).toEqual({ status: "ok", inserted: 0, skipped: 1 });
    expect(saveDividendEvent).not.toHaveBeenCalled();
  });

  it("treats an empty answer as success", async () => {
    vi.mocked(fetchDividends).mockResolvedValue([]);
    expect(await importDividends("u", "VT")).toEqual({
      status: "ok",
      inserted: 0,
      skipped: 0,
    });
    expect(fetchDividends).toHaveBeenCalledWith("VT", day("2024-01-01"));
    expect(saveDividendEvent).not.toHaveBeenCalled();
  });

  it("reports fetch, save, and ambiguous same-day payout failures", async () => {
    vi.mocked(fetchDividends).mockRejectedValueOnce(new Error("down"));
    expect((await importDividends("u", "VT")).error).toBe(
      "Failed to fetch dividends",
    );
    vi.mocked(saveDividendEvent).mockRejectedValueOnce(new Error("db"));
    expect(await importDividends("u", "VT")).toEqual({
      status: "error",
      inserted: 0,
      skipped: 0,
      error: "Failed to save dividends",
    });

    vi.mocked(fetchDividends).mockResolvedValueOnce([
      { exDate: day("2024-03-01"), amount: 1.5 },
      { exDate: day("2024-03-01"), amount: 1.5 },
    ]);
    const ambiguous = await importDividends("u", "VT");
    expect(ambiguous.inserted).toBe(0);
    expect(ambiguous.error).toMatch(/Ambiguous same-day dividend payouts/i);
    expect(ambiguous.error).toContain("2024-03-01");
  });

  it("reports a symbol nobody holds", async () => {
    vi.mocked(findTransactions).mockResolvedValue([]);
    expect((await importDividends("u", "VT")).error).toBe(
      "No accounts hold VT",
    );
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
    expect(saveDividendEvent).not.toHaveBeenCalled();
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

  it("logs only safe allowlisted diagnostics on dividend fetch/save errors without leaking Drizzle params or symbols", async () => {
    const drizzleErr = Object.assign(
      new Error("Failed query: INSERT INTO transactions VALUES (?, ?, ?)\nparams: acc-99,PRIV_SYM,777.77"),
      { code: "SQLITE_CONSTRAINT", params: ["acc-99", "PRIV_SYM", 777.77] },
    );
    vi.mocked(findTransactions).mockResolvedValue([row({ symbol: "PRIV_SYM" })]);
    vi.mocked(fetchDividends).mockRejectedValueOnce(drizzleErr);
    expect((await importDividends("u", "PRIV_SYM")).error).toBe("Failed to fetch dividends");

    vi.mocked(fetchDividends).mockResolvedValueOnce([
      { exDate: day("2024-03-01"), amount: 1.5 },
    ]);
    vi.mocked(saveDividendEvent).mockRejectedValueOnce(drizzleErr);
    expect((await importDividends("u", "PRIV_SYM")).error).toBe("Failed to save dividends");

    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.length).toBe(2);
    for (const call of calls) {
      for (const arg of call) {
        expect(arg).not.toBeInstanceOf(Error);
      }
      const logged = call.map(String).join(" ");
      expect(logged).not.toContain("PRIV_SYM");
      expect(logged).not.toContain("acc-99");
      expect(logged).not.toContain("777.77");
      expect(logged).not.toContain("INSERT INTO");
      expect(logged).toContain("SQLITE_CONSTRAINT");
    }
  });
});
