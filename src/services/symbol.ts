/** Everything the page of a single symbol shows. */
import { findPrices } from "@/data/prices";
import { findSymbol } from "@/data/symbols";
import { findTesouroLatestDate } from "@/data/tesouro";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import type { ProviderId } from "@/domain/instrument";
import { toMajorUnit } from "@/domain/money";
import { computeChart, sliceChart } from "@/domain/portfolio/chart";
import { summarizeDividends } from "@/domain/portfolio/dividend-income";
import { averageCost, buildPositions } from "@/domain/portfolio/position";
import type { PricePoint } from "@/domain/portfolio/types";
import { getTesouroFreshness } from "@/integrations/tesouro/freshness";
import type { Quote } from "@/integrations/types";
import { fetchQuote } from "@/integrations/yahoo";
import { isWithinRange, type parseDateRange } from "@/lib/search-params";
import { type CurrencyConverter, loadConverter } from "./fx";
import { tesouroWarnings } from "./tesouro-warnings";

interface SymbolFilter {
  range: ReturnType<typeof parseDateRange>;
  accountIds?: string[];
}

interface Market {
  prices: PricePoint[];
  quote: Quote | null;
  tesouroStatus: ReturnType<typeof getTesouroFreshness> | null;
}

export async function loadSymbol(
  userId: string,
  symbol: string,
  { range, accountIds }: SymbolFilter,
) {
  const [allTransactions, record] = await Promise.all([
    findTransactions(userId, { symbol }),
    findSymbol(symbol),
  ]);
  // Transactions decide which prices are synced, so they come first.
  const instrument = allTransactions[0] ?? record;
  const instrumentProvider = (instrument?.instrumentProvider ??
    "YAHOO") as ProviderId;
  const isBond = instrument?.instrumentType === "BOND";
  const market = await loadMarket(symbol, instrumentProvider, isBond);

  const selected = accountIds
    ? allTransactions.filter((tx) => accountIds.includes(tx.accountId))
    : allTransactions;
  const { converter, warnings } = await loadCurrencies(
    selected,
    market,
    priceCurrencyOf(market, allTransactions),
  );
  const convertible = selected.filter((tx) =>
    converter.has(tx.account.currency),
  );

  return {
    name: record?.name,
    isBond,
    currency: converter.target,
    warnings,
    quote: shownQuote(market, isBond, converter),
    ...valuePosition(symbol, convertible, market, converter),
    dividends: summarizeDividends(
      convertible.filter((tx) => isWithinRange(tx.date, range)),
      converter.rateOf,
    ),
    chart: buildChart(symbol, convertible, market.prices, converter, range),
    transactions: selected.filter((tx) => isWithinRange(tx.date, range)),
    accounts: listAccounts(allTransactions),
  };
}

async function loadMarket(
  symbol: string,
  instrumentProvider: ProviderId,
  isBond: boolean,
): Promise<Market> {
  const [priceMap, quote, tesouroStatus] = await Promise.all([
    findPrices([{ symbol, instrumentProvider }]),
    // Bonds have no live quote; their latest stored price is used instead.
    isBond
      ? null
      : fetchQuote(symbol).catch((error) => {
          console.error(`[symbol] quote failed for ${symbol}:`, error);
          return null;
        }),
    isBond
      ? findTesouroLatestDate().then((date) => getTesouroFreshness(date))
      : null,
  ]);
  return { prices: priceMap.get(symbol) ?? [], quote, tesouroStatus };
}

function priceCurrencyOf(
  { prices, quote }: Market,
  transactions: readonly TransactionRow[],
): string {
  return toMajorUnit(
    prices.at(-1)?.currency ??
      quote?.currency ??
      transactions[0]?.account.currency ??
      "USD",
  ).currency;
}

/** The converter to the price currency, and what had to be left out. */
async function loadCurrencies(
  selected: readonly TransactionRow[],
  { prices, quote, tesouroStatus }: Market,
  priceCurrency: string,
) {
  const used = [
    ...selected.map((tx) => tx.account.currency),
    ...prices.map((price) => price.currency),
  ];
  const converter = await loadConverter(
    [...used, quote?.currency ?? priceCurrency],
    priceCurrency,
  );
  const missing = new Set(
    [...used, ...(quote ? [quote.currency] : [])].filter(
      (c) => !converter.has(c),
    ),
  );

  const warnings: string[] = [];
  if (converter.target !== priceCurrency) {
    warnings.push(
      `The ${priceCurrency} exchange rate is unavailable. Showing amounts in ${converter.target}.`,
    );
  }
  if (missing.size > 0) {
    warnings.push(
      `No exchange rate for ${[...missing].join(", ")}. Amounts in it are left out.`,
    );
  }
  warnings.push(
    ...tesouroWarnings(
      tesouroStatus,
      "Tesouro Direto quote data is currently unavailable. Displayed bond values use previously synced prices.",
    ),
  );
  return { converter, warnings };
}

/** The live quote when there is one, otherwise the latest stored close. */
function marketPrice(
  { prices, quote }: Market,
  converter: CurrencyConverter,
): number | null {
  const latest = prices.at(-1);
  const market = quote
    ? { amount: quote.price, currency: quote.currency }
    : latest
      ? { amount: latest.close, currency: latest.currency }
      : null;
  return market && converter.has(market.currency)
    ? market.amount * converter.rateOf(market.currency)
    : null;
}

/** A bond shows its latest stored price, anything else its live quote. */
function shownQuote(
  { prices, quote }: Market,
  isBond: boolean,
  converter: CurrencyConverter,
) {
  const { rateOf } = converter;
  const latest = prices.at(-1);
  if (isBond && latest && converter.has(latest.currency)) {
    return {
      price: latest.close * rateOf(latest.currency),
      date: toIsoDate(latest.date),
    };
  }
  if (!quote || !converter.has(quote.currency)) return null;
  const rate = rateOf(quote.currency);
  return {
    price: quote.price * rate,
    change: quote.change * rate,
    changePercent: quote.changePercent,
    date: quote.tradingDay,
  };
}

function valuePosition(
  symbol: string,
  transactions: TransactionRow[],
  market: Market,
  converter: CurrencyConverter,
) {
  const position = buildPositions(transactions, converter.rateOf).get(symbol);
  const shares = position?.shares ?? 0;
  const price = marketPrice(market, converter);
  return {
    shares,
    cost: position?.cost ?? 0,
    averageCost: position && shares > 0 ? averageCost(position) : null,
    value: price === null ? null : shares * price,
  };
}

/** Charts the full history, then slices, so share counts stay correct. */
function buildChart(
  symbol: string,
  transactions: TransactionRow[],
  prices: PricePoint[],
  converter: CurrencyConverter,
  range: SymbolFilter["range"],
) {
  const convertible = prices.filter((point) => converter.has(point.currency));
  return sliceChart(
    computeChart(transactions, new Map([[symbol, convertible]]), converter.rateOf),
    range.from,
    range.to,
  );
}

function listAccounts(transactions: readonly TransactionRow[]) {
  return [
    ...new Map(transactions.map((tx) => [tx.account.id, tx.account])).values(),
  ].sort((a, b) => a.name.localeCompare(b.name));
}
