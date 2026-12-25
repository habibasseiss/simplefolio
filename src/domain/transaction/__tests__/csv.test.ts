import { describe, expect, it } from "vitest";
import {
  type ExportableTransaction,
  parseTransactions,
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
