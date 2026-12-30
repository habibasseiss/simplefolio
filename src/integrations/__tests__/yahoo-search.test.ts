import { afterEach, describe, expect, it, vi } from "vitest";
import { searchSymbols, yahooPrices } from "../yahoo";

interface SyntheticSearchPayload {
  explains: unknown[];
  count: number;
  quotes: Record<string, unknown>[];
  news: Record<string, unknown>[];
  nav: unknown[];
  lists: unknown[];
  researchReports: unknown[];
  screenerFieldResults?: unknown[];
  totalTime: number;
  timeTakenForQuotes: number;
  timeTakenForNews: number;
  timeTakenForAlgowatchlist: number;
  timeTakenForPredefinedScreener: number;
  timeTakenForCrunchbase: number;
  timeTakenForNav: number;
  timeTakenForResearchReports: number;
  timeTakenForQuestions?: number;
  timeTakenForScreenerField: number;
  timeTakenForCulturalAssets: number;
  timeTakenForSearchLists: number;
}

function makeSearchEnvelope(
  quotes: Record<string, unknown>[],
  news: Record<string, unknown>[] = [],
): SyntheticSearchPayload {
  return {
    explains: [],
    count: quotes.length + news.length,
    quotes,
    news,
    nav: [],
    lists: [],
    researchReports: [],
    screenerFieldResults: [],
    totalTime: 42,
    timeTakenForQuotes: 15,
    timeTakenForNews: 10,
    timeTakenForAlgowatchlist: 1,
    timeTakenForPredefinedScreener: 1,
    timeTakenForCrunchbase: 1,
    timeTakenForNav: 1,
    timeTakenForResearchReports: 1,
    timeTakenForQuestions: 1,
    timeTakenForScreenerField: 1,
    timeTakenForCulturalAssets: 1,
    timeTakenForSearchLists: 1,
  };
}

function makeEquityQuote(
  symbol: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    exchange: "NMS",
    shortname: `${symbol} Short`,
    quoteType: "EQUITY",
    symbol,
    index: "quotes",
    score: 100000,
    typeDisp: "Equity",
    longname: `${symbol} Holdings Inc.`,
    exchDisp: "NASDAQ",
    sector: "Technology",
    sectorDisp: "Technology",
    industry: "Consumer Electronics",
    industryDisp: "Consumer Electronics",
    dispSecIndFlag: true,
    isYahooFinance: true,
    ...overrides,
  };
}

function stubJsonFetch(body: unknown, status = 200) {
  const payload = JSON.stringify(body);
  const fetchMock = vi.fn().mockImplementation(async (url: string | URL) => {
    if (!String(url).includes("finance.yahoo.com")) {
      return new Response(JSON.stringify({}), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(payload, {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("searchSymbols (real yahoo-finance2 client with synthetic fixtures)", () => {
  it("parses Yahoo Title Case typeDisp responses, applies name/exchange fallbacks, and excludes mutual funds, futures, and non-Yahoo entries", async () => {
    const fixture = makeSearchEnvelope(
      [
        makeEquityQuote("AAPL", {
          shortname: "Apple Inc.",
          longname: "Apple Inc.",
          exchDisp: "NASDAQ",
        }),
        {
          exchange: "PCX",
          shortname: "Direxion Daily AAPL Bull 2X ETF",
          quoteType: "ETF",
          symbol: "AAPU",
          index: "quotes",
          score: 25000,
          typeDisp: "ETF",
          exchDisp: "NYSEArca",
          isYahooFinance: true,
        },
        {
          exchange: "OPR",
          quoteType: "OPTION",
          symbol: "AAPL290119C00005000",
          index: "quotes",
          score: 20000,
          typeDisp: "Option",
          isYahooFinance: true,
        },
        {
          exchange: "NAS",
          shortname: "Vanguard 500 Index Fund",
          longname: "Vanguard 500 Index Fund Admiral Shares",
          quoteType: "MUTUALFUND",
          symbol: "VFIAX",
          index: "quotes",
          score: 19000,
          typeDisp: "Fund",
          exchDisp: "NASDAQ",
          isYahooFinance: true,
        },
        {
          exchange: "CME",
          shortname: "E-Mini S&P 500 Futures",
          quoteType: "FUTURE",
          symbol: "ES=F",
          index: "quotes",
          score: 18000,
          typeDisp: "Futures",
          exchDisp: "CME",
          isYahooFinance: true,
        },
        {
          index: "crunchbase",
          name: "Example Private Co",
          permalink: "example-private-co",
          isYahooFinance: false,
        },
        {
          exchange: "SNP",
          shortname: "S&P 500",
          quoteType: "INDEX",
          symbol: "^GSPC",
          index: "quotes",
          score: 17000,
          typeDisp: "Index",
          exchDisp: "SNP",
          isYahooFinance: true,
        },
        {
          exchange: "CCY",
          shortname: "EUR/USD",
          quoteType: "CURRENCY",
          symbol: "EURUSD=X",
          index: "quotes",
          score: 16000,
          typeDisp: "Currency",
          exchDisp: "CCY",
          isYahooFinance: true,
        },
        {
          exchange: "CCC",
          shortname: "Bitcoin USD",
          quoteType: "CRYPTOCURRENCY",
          symbol: "BTC-USD",
          index: "quotes",
          score: 15000,
          typeDisp: "Cryptocurrency",
          exchDisp: "CCC",
          isYahooFinance: true,
        },
      ],
      [
        {
          uuid: "00000000-0000-4000-8000-000000000001",
          title: "Synthetic Market Update",
          publisher: "Synthetic Wire",
          link: "https://example.test/news/1",
          providerPublishTime: 1735430400,
          type: "STORY",
          relatedTickers: ["AAPL"],
        },
      ],
    );

    const fetchMock = stubJsonFetch(fixture);
    const results = await searchSymbols("AAPL");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/v1/finance/search");
    expect(results).toEqual([
      { ticker: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" },
      {
        ticker: "AAPU",
        name: "Direxion Daily AAPL Bull 2X ETF",
        exchange: "NYSEArca",
      },
      { ticker: "AAPL290119C00005000", name: null, exchange: null },
      { ticker: "^GSPC", name: "S&P 500", exchange: "SNP" },
      { ticker: "EURUSD=X", name: "EUR/USD", exchange: "CCY" },
      { ticker: "BTC-USD", name: "Bitcoin USD", exchange: "CCC" },
    ]);
  });

  it("caps returned matches at MAX_SEARCH_RESULTS (10) after filtering", async () => {
    const quotes: Record<string, unknown>[] = [
      {
        exchange: "NAS",
        shortname: "Excluded Fund",
        quoteType: "MUTUALFUND",
        symbol: "EXCL1",
        index: "quotes",
        score: 999999,
        typeDisp: "Fund",
        isYahooFinance: true,
      },
      ...Array.from({ length: 12 }, (_, idx) =>
        makeEquityQuote(`SYM${idx + 1}`, {
          longname: `Company ${idx + 1}`,
          exchDisp: "NASDAQ",
        }),
      ),
    ];

    stubJsonFetch(makeSearchEnvelope(quotes));
    const results = await searchSymbols("SYM");

    expect(results).toHaveLength(10);
    expect(results.map((r) => r.ticker)).toEqual([
      "SYM1",
      "SYM2",
      "SYM3",
      "SYM4",
      "SYM5",
      "SYM6",
      "SYM7",
      "SYM8",
      "SYM9",
      "SYM10",
    ]);
  });

  it("returns an empty array for a genuine empty Yahoo search response", async () => {
    stubJsonFetch(makeSearchEnvelope([], []));
    expect(await searchSymbols("ZZZZNOTAREALTICKER99999")).toEqual([]);
  });

  it("rejects malformed search responses missing quotes or with invalid shapes", async () => {
    stubJsonFetch({ explains: [], count: 0 });
    await expect(searchSymbols("AAPL")).rejects.toThrow();

    stubJsonFetch({ ...makeSearchEnvelope([]), quotes: "not-an-array" });
    await expect(searchSymbols("AAPL")).rejects.toThrow();

    stubJsonFetch(null);
    await expect(searchSymbols("AAPL")).rejects.toThrow();

    // Malformed quote entry (invalid shape must still fail validation)
    stubJsonFetch(
      makeSearchEnvelope([
        {
          symbol: 12345,
          quoteType: "EQUITY",
          typeDisp: "Equity",
          isYahooFinance: true,
        },
      ]),
    );
    await expect(searchSymbols("AAPL")).rejects.toThrow();
  });

  it("rejects on non-JSON 200, HTTP errors, Yahoo error envelopes, and network failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>Bad Gateway</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    await expect(searchSymbols("AAPL")).rejects.toThrow();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("Too Many Requests", {
          status: 429,
          statusText: "Too Many Requests",
        }),
      ),
    );
    await expect(searchSymbols("AAPL")).rejects.toThrow();

    stubJsonFetch({
      finance: {
        result: null,
        error: {
          code: "Bad Request",
          description: "Missing required query parameter=q",
        },
      },
    });
    await expect(searchSymbols("AAPL")).rejects.toThrow(
      "Missing required query parameter=q",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    );
    await expect(searchSymbols("AAPL")).rejects.toThrow("fetch failed");
  });

  it("keeps validation enabled for other Yahoo endpoints like fetchPrices", async () => {
    stubJsonFetch({
      chart: {
        result: [{ meta: "invalid-meta-shape", timestamp: [], indicators: {} }],
        error: null,
      },
    });

    await expect(
      yahooPrices.fetchPrices("AAPL", new Date("2024-01-01T00:00:00Z")),
    ).rejects.toThrow(/validation/i);
  });
});
