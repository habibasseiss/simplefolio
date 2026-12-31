import YahooFinance from "yahoo-finance2";
import { toIsoDate, toUtcMidnight } from "@/domain/dates";
import { toMajorUnit } from "@/domain/money";
import { maybe } from "@/lib/optional";
import type { PricePoint } from "@/domain/portfolio/types";
import type { Dividend, PriceProvider, Quote, SymbolMatch } from "./types";

const yahoo = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

const MAX_SEARCH_RESULTS = 10;
const EXCLUDED_QUOTE_TYPES = new Set(["MUTUALFUND", "FUTURE"]);

/** Returns null when Yahoo has no price for the symbol. */
export async function fetchQuote(symbol: string): Promise<Quote | null> {
  const quote = maybe(await yahoo.quote(symbol));
  if (!quote?.regularMarketPrice) return null;

  const { currency, factor } = toMajorUnit(quote.currency ?? "USD");
  return {
    price: quote.regularMarketPrice * factor,
    change: (quote.regularMarketChange ?? 0) * factor,
    changePercent: quote.regularMarketChangePercent ?? 0,
    currency,
    tradingDay: toIsoDate(quote.regularMarketTime ?? new Date()),
  };
}

export async function fetchDividends(
  symbol: string,
  from: Date = new Date("2000-01-01"),
): Promise<Dividend[]> {
  const { events, meta } = await yahoo.chart(symbol, {
    period1: from,
    interval: "1mo",
    events: "div",
    return: "object",
  });
  const { factor } = toMajorUnit(maybe(meta.currency) ?? "USD");

  return Object.values(events?.dividends ?? {})
    .map(({ date, amount }) => ({
      exDate: toUtcMidnight(date),
      amount: amount * factor,
    }))
    .sort((a, b) => a.exDate.getTime() - b.exDate.getTime());
}

/**
 * Uses `close` rather than `adjclose`. Both reflect splits, but `adjclose` also
 * subtracts dividends, which the portfolio already counts as transactions.
 */
async function fetchPrices(symbol: string, from: Date): Promise<PricePoint[]> {
  const { quotes, meta } = await yahoo.chart(symbol, {
    period1: from,
    interval: "1wk",
    return: "array",
  });
  const { currency, factor } = toMajorUnit(maybe(meta.currency) ?? "USD");

  return quotes.flatMap(({ date, close }) =>
    close == null
      ? []
      : [{ date: toUtcMidnight(date), close: close * factor, currency }],
  );
}

/** Units of `currency` that one US dollar buys. */
export async function fetchUsdRate(currency: string): Promise<number> {
  const quote = maybe(await yahoo.quote(`USD${currency}=X`));
  if (!quote?.regularMarketPrice) {
    throw new Error(`No exchange rate available for USD/${currency}`);
  }
  return quote.regularMarketPrice;
}

/** Best effort: a missing name must never block saving a transaction. */
export async function fetchSymbolInfo(
  ticker: string,
): Promise<Omit<SymbolMatch, "ticker">> {
  try {
    const quote = maybe(await yahoo.quote(ticker));
    return {
      name: quote?.longName ?? quote?.shortName ?? null,
      exchange: quote?.fullExchangeName ?? null,
    };
  } catch (error) {
    console.error(`[yahoo] symbol info failed for ${ticker}:`, error);
    return { name: null, exchange: null };
  }
}

export async function searchSymbols(query: string): Promise<SymbolMatch[]> {
  const { quotes } = await yahoo.search(query);
  const matches: SymbolMatch[] = [];

  for (const quote of quotes) {
    if (!("symbol" in quote) || typeof quote.symbol !== "string") continue;
    const { symbol, quoteType, longname, shortname, exchDisp } = quote as {
      symbol: string;
      quoteType?: string;
      longname?: string;
      shortname?: string;
      exchDisp?: string;
    };
    if (quoteType && EXCLUDED_QUOTE_TYPES.has(quoteType)) continue;
    matches.push({
      ticker: symbol,
      name: longname ?? shortname ?? null,
      exchange: exchDisp ?? null,
    });
  }
  return matches.slice(0, MAX_SEARCH_RESULTS);
}

export const yahooPrices: PriceProvider = {
  id: "YAHOO",
  label: "Yahoo Finance",
  fetchPrices,
};
