import { describe, expect, it, vi } from "vitest";
import {
  parseAgentQuery,
  portfolioQuerySchema,
  taxReportQuerySchema,
  transactionsQuerySchema,
} from "../agent-query";

vi.mock("@/lib/display-currencies", () => ({
  DISPLAY_CURRENCIES: ["BRL", "USD"],
}));

describe("transactions query", () => {
  const parse = (query: string) =>
    parseAgentQuery(transactionsQuerySchema, new URLSearchParams(query));

  it("accepts no filters", () => {
    expect(parse("")).toEqual({ data: {} });
  });

  it("parses every filter", () => {
    expect(
      parse("symbol=vt&account=a&type=BUY,SELL&from=2026-01-01&to=2026-01-31"),
    ).toEqual({
      data: {
        symbol: "VT",
        account: "a",
        type: ["BUY", "SELL"],
        from: "2026-01-01",
        to: "2026-01-31",
      },
    });
  });

  it("keeps an encoded plus sign, which bond symbols contain", () => {
    expect(parse("symbol=TESOURO_IPCA%2B_2029")).toEqual({
      data: { symbol: "TESOURO_IPCA+_2029" },
    });
  });

  it("explains an unencoded plus sign instead of finding no trades", () => {
    expect(parse("symbol=TESOURO_IPCA+_2029")).toEqual({
      error: expect.stringContaining("%2B"),
    });
  });

  it.each([
    ["types=BUY", "types"],
    ["type=BUY&type=SELL", "type"],
    ["type=BUY,GIFT", "type"],
    ["symbol=", "symbol"],
    ["account=", "account"],
    ["from=2026-02-30", "from"],
    ["from=2026-02-01&to=2026-01-01", "from"],
  ])("rejects %s", (query, text) => {
    expect(parse(query)).toEqual({ error: expect.stringContaining(text) });
  });
});

describe("portfolio query", () => {
  const parse = (query: string) =>
    parseAgentQuery(portfolioQuerySchema, new URLSearchParams(query));

  it("accepts a configured currency", () => {
    expect(parse("currency=USD")).toEqual({ data: { currency: "USD" } });
  });

  it("lists the configured currencies when it rejects one", () => {
    expect(parse("currency=XYZ")).toEqual({
      error: expect.stringContaining("BRL, USD"),
    });
  });
});

describe("tax report query", () => {
  const parse = (query: string) =>
    parseAgentQuery(taxReportQuerySchema, new URLSearchParams(query));
  const currentYear = new Date().getUTCFullYear();

  it("accepts a year up to the current one, or none", () => {
    expect(parse("")).toEqual({ data: {} });
    expect(parse("year=2025")).toEqual({ data: { year: 2025 } });
    expect(parse(`year=${currentYear}`)).toEqual({
      data: { year: currentYear },
    });
  });

  it.each([
    "year=",
    "year=25",
    "year=2025.5",
    "year=0999",
    `year=${currentYear + 1}`,
    "year=2024&year=2025",
    "account=a",
  ])("rejects %s", (query) => {
    expect(parse(query)).toEqual({ error: expect.any(String) });
  });
});
