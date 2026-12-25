import { describe, expect, it, vi } from "vitest";
import {
  parseAgentQuery,
  portfolioQuerySchema,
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
