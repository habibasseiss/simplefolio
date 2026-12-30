import { describe, expect, it } from "vitest";
import {
  type ExportableTransaction,
  orderCsvRowsForInsert,
  parseTransactions,
  resolveCsvRowOrder,
  serializeTransactions,
} from "../csv";

const HEADER =
  "type,symbol,instrument_type,instrument_provider,purchase_rate,date,quantity,currency,unitprice,fee,nratax,account,reinvestdividends,isdrip";

const equity: ExportableTransaction = {
  type: "DIVIDEND",
  symbol: "VT",
  instrumentType: "EQUITY",
  instrumentProvider: "YAHOO",
  purchaseRate: null,
  date: new Date("2025-11-17"),
  quantity: 7.19580283,
  unitPrice: 138.9699,
  fee: 0,
  nraTax: 0.3,
  reinvestDividends: true,
  isDrip: false,
  account: { name: "Schwab", currency: "USD" },
};

const bond: ExportableTransaction = {
  ...equity,
  type: "BUY",
  symbol: "TESOURO_SELIC_2029",
  instrumentType: "BOND",
  instrumentProvider: "TESOURO",
  purchaseRate: 6.12,
  nraTax: null,
  reinvestDividends: false,
  isDrip: true,
  account: { name: "Banco", currency: "BRL" },
};

const withAccountName = (name: string): ExportableTransaction => ({
  ...equity,
  account: { name, currency: "USD" },
});

/** Minimal valid file with `overrides` applied to its only row. */
function parseOne(overrides: Record<string, string> = {}) {
  const row = {
    type: "BUY",
    symbol: "vt",
    date: "2025-11-17",
    quantity: "2",
    currency: "usd",
    unitPrice: "10",
    fee: "",
    account: "Schwab",
    ...overrides,
  };
  const csv = `${Object.keys(row).join(",")}\n${Object.values(row).join(",")}`;
  return parseTransactions(csv).rows[0];
}

describe("serializeTransactions", () => {
  it("keeps the published header and column order", () => {
    expect(serializeTransactions([])).toBe(HEADER);
    expect(serializeTransactions([equity])).toBe(
      `${HEADER}\nDIVIDEND,VT,EQUITY,YAHOO,,2025-11-17,7.19580283,USD,138.9699,0,0.3,Schwab,true,false`,
    );
  });
});

describe("export and import", () => {
  it("round-trips every field", () => {
    const originals = [
      equity,
      bond,
      withAccountName('Smith, "Joe"'),
      withAccountName("Two\r\nlines"),
      withAccountName(" padded "),
      withAccountName('"'),
    ];
    const { missingColumns, rows } = parseTransactions(
      serializeTransactions(originals),
    );

    expect(missingColumns).toEqual([]);
    expect(rows).toEqual(
      originals.map(({ account, ...transaction }, index) => ({
        row: index + 2,
        raw: expect.any(String),
        accountName: account.name,
        currency: account.currency,
        transaction,
      })),
    );
  });
});

describe("parseTransactions", () => {
  it("accepts a BOM, CRLF, blank lines and columns in any order and case", () => {
    const { rows } = parseTransactions(
      "\uFEFFAccount, Symbol,TYPE,date,quantity,currency,unitPrice,fee\r\n" +
        "\r\n" +
        '"Smith, ""Joe""" , vt ,SELL,2025-01-02,1,usd,3,\r\n',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      row: 2,
      accountName: 'Smith, "Joe"',
      currency: "USD",
      transaction: { type: "SELL", symbol: "VT", fee: 0 },
    });
  });

  it("names the missing required columns only", () => {
    expect(parseTransactions("type,symbol,date\nBUY,VT,2025-01-01")).toEqual({
      missingColumns: ["quantity", "currency", "unitprice", "fee", "account"],
      rows: [],
    });
    expect(parseTransactions("").missingColumns).toHaveLength(8);
  });

  it("defaults the type to BOND for Tesouro and EQUITY otherwise", () => {
    expect(parseOne()).toMatchObject({
      transaction: { instrumentType: "EQUITY", instrumentProvider: "YAHOO" },
    });
    expect(parseOne({ instrument_provider: "TESOURO" })).toMatchObject({
      transaction: { instrumentType: "BOND", instrumentProvider: "TESOURO" },
    });
  });

  it.each([
    [{ nratax: "abc" }, "nraTax"],
    [{ purchase_rate: "6.1%" }, "purchaseRate"],
    [{ quantity: "0" }, "Quantity must be positive"],
    [{ date: "" }, "date"],
    [{ currency: "US" }, 'Invalid or missing currency "US"'],
    [{ account: " " }, "Account name is empty"],
    [{ account: '"Schwab' }, "never closed"],
  ])("rejects %o", (overrides, reason) => {
    expect(parseOne(overrides)).toMatchObject({
      row: 2,
      reason: expect.stringContaining(reason),
    });
  });

  it("handles very long quoted fields", () => {
    const name = "a".repeat(2_000_000);
    expect(parseOne({ account: `"${name}"` })).toMatchObject({
      accountName: name,
    });
  });
});

describe("CSV import row ordering", () => {
  const dated = (iso: string, id: string) => ({
    id,
    transaction: { date: new Date(`${iso}T00:00:00.000Z`) },
  });

  it("auto-detects multi-day newest-first exports and reverses them for insertion", () => {
    const exportRows = [
      dated("2025-01-02", "sell"),
      dated("2025-01-02", "buy-2"),
      dated("2025-01-01", "buy-1"),
    ];
    expect(resolveCsvRowOrder(exportRows, "auto")).toBe("newest-first");
    expect(orderCsvRowsForInsert(exportRows, "auto").map((r) => r.id)).toEqual([
      "buy-1",
      "buy-2",
      "sell",
    ]);
  });

  it("keeps ordinary chronological and ambiguous same-day files top-to-bottom unless newest-first is requested", () => {
    const chrono = [
      dated("2025-01-01", "buy-1"),
      dated("2025-01-02", "sell"),
      dated("2025-01-02", "buy-2"),
    ];
    expect(resolveCsvRowOrder(chrono, "auto")).toBe("oldest-first");
    expect(orderCsvRowsForInsert(chrono, "auto").map((r) => r.id)).toEqual([
      "buy-1",
      "sell",
      "buy-2",
    ]);

    const sameDay = [
      dated("2025-01-02", "first"),
      dated("2025-01-02", "second"),
    ];
    expect(resolveCsvRowOrder(sameDay, "auto")).toBe("oldest-first");
    expect(orderCsvRowsForInsert(sameDay, "auto").map((r) => r.id)).toEqual([
      "first",
      "second",
    ]);
    expect(
      orderCsvRowsForInsert(sameDay, "newest-first").map((r) => r.id),
    ).toEqual(["second", "first"]);
  });

  it("flags single-day CSVs with same-symbol BUY and SELL as ambiguous under auto until an explicit direction is given", () => {
    const trade = (
      iso: string,
      type: "BUY" | "SELL",
      symbol: string,
      id: string,
    ) => ({
      id,
      transaction: { date: new Date(`${iso}T00:00:00.000Z`), type, symbol },
    });

    const ambiguousSameDay = [
      trade("2025-01-02", "BUY", "SAME", "buy-200"),
      trade("2025-01-02", "SELL", "SAME", "sell-120"),
      trade("2025-01-02", "BUY", "SAME", "buy-100"),
    ];
    expect(resolveCsvRowOrder(ambiguousSameDay, "auto")).toBe("ambiguous");
    expect(() => orderCsvRowsForInsert(ambiguousSameDay, "auto")).toThrow(
      /oldest first|newest first/i,
    );
    expect(
      orderCsvRowsForInsert(ambiguousSameDay, "newest-first").map((r) => r.id),
    ).toEqual(["buy-100", "sell-120", "buy-200"]);
    expect(
      orderCsvRowsForInsert(ambiguousSameDay, "oldest-first").map((r) => r.id),
    ).toEqual(["buy-200", "sell-120", "buy-100"]);

    // Order does not affect cost basis when a single-day file only has BUYs or different symbols.
    const buyOnlySameDay = [
      trade("2025-01-02", "BUY", "SAME", "b1"),
      trade("2025-01-02", "BUY", "SAME", "b2"),
    ];
    expect(resolveCsvRowOrder(buyOnlySameDay, "auto")).toBe("oldest-first");

    const differentSymbolsSameDay = [
      trade("2025-01-02", "BUY", "VT", "b1"),
      trade("2025-01-02", "SELL", "AAPL", "s1"),
    ];
    expect(resolveCsvRowOrder(differentSymbolsSameDay, "auto")).toBe(
      "oldest-first",
    );
  });
});
