import { findPrices } from "@/data/prices";
import { findSymbolNames } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import type { Instrument } from "@/domain/instrument";
import type { RateOf } from "@/domain/money";
import { buildHoldings, type Holding } from "@/domain/portfolio/holdings";
import { buildPositions } from "@/domain/portfolio/position";
import type { PricePoint } from "@/domain/portfolio/types";
import { type CurrencyConverter, loadConverter } from "./fx";

export interface Portfolio {
  /** Effective display currency; may differ from the one requested. */
  currency: string;
  /** Everything stored, newest first. Use for listings. */
  allTransactions: TransactionRow[];
  /** Only transactions that can be converted. Use for calculations. */
  transactions: TransactionRow[];
  prices: Map<string, PricePoint[]>;
  /** Open positions valued in `currency`, largest first. */
  holdings: Holding[];
  converter: CurrencyConverter;
  rateOf: RateOf;
  /** Messages about data left out of the calculations. */
  warnings: string[];
}

/**
 * Loads everything the portfolio pages calculate from. Amounts without an
 * exchange rate are left out and reported in `warnings`, never converted 1:1.
 */
export async function loadPortfolio(
  userId: string,
  requestedCurrency: string,
  filter: { accountId?: string; accountCurrency?: string } = {},
): Promise<Portfolio> {
  const allTransactions = await findTransactions(userId, filter);
  const instruments = listInstruments(allTransactions);

  const [storedPrices, names] = await Promise.all([
    findPrices(instruments),
    findSymbolNames(instruments.map(({ symbol }) => symbol)),
  ]);

  const priceCurrencies = new Map(
    [...storedPrices].map(([symbol, points]) => [
      symbol,
      [...new Set(points.map((point) => point.currency))],
    ]),
  );
  const converter = await loadConverter(
    [
      ...allTransactions.map((tx) => tx.account.currency),
      ...[...priceCurrencies.values()].flat(),
    ],
    requestedCurrency,
  );

  // A symbol counts only when both its trades and its prices are convertible;
  // dropping one side would show a false gain or loss.
  const excluded = new Set<string>();
  const missing = new Set<string>();
  for (const tx of allTransactions) {
    for (const currency of [
      tx.account.currency,
      ...(priceCurrencies.get(tx.symbol) ?? []),
    ]) {
      if (converter.has(currency)) continue;
      excluded.add(tx.symbol);
      missing.add(currency);
    }
  }

  const transactions = allTransactions.filter((tx) => !excluded.has(tx.symbol));
  const prices = new Map(
    [...storedPrices].filter(([symbol]) => !excluded.has(symbol)),
  );
  const { rateOf } = converter;

  const warnings: string[] = [];
  if (converter.target !== requestedCurrency) {
    warnings.push(
      `The ${requestedCurrency} exchange rate is unavailable. Showing amounts in ${converter.target}.`,
    );
  }
  if (excluded.size > 0) {
    warnings.push(
      `No exchange rate for ${[...missing].join(", ")}. Not included in the totals: ${[...excluded].join(", ")}.`,
    );
  }

  const holdings = buildHoldings(
    instruments.map((instrument) => ({
      ...instrument,
      name: names.get(instrument.symbol) ?? null,
    })),
    buildPositions(transactions, rateOf),
    prices,
    rateOf,
  );
  const unpriced = holdings.filter(({ value }) => value === null);
  if (unpriced.length > 0) {
    warnings.push(
      `No price yet for ${unpriced.map(({ symbol }) => symbol).join(", ")}. Not included in value and profit. Run Sync All in Settings.`,
    );
  }

  return {
    currency: converter.target,
    allTransactions,
    transactions,
    prices,
    holdings,
    converter,
    rateOf,
    warnings,
  };
}

export function usesExchangeRates({ transactions, prices, currency }: Portfolio) {
  if (transactions.some((tx) => tx.account.currency !== currency)) return true;
  for (const points of prices.values()) {
    if (points.some((point) => point.currency !== currency)) return true;
  }
  return false;
}

/** Distinct instruments with at least one buy or sell. */
function listInstruments(
  transactions: readonly TransactionRow[],
): Instrument[] {
  const instruments = new Map<string, Instrument>();
  for (const tx of transactions) {
    if (tx.type === "DIVIDEND" || instruments.has(tx.symbol)) continue;
    instruments.set(tx.symbol, {
      symbol: tx.symbol,
      instrumentType: tx.instrumentType,
      instrumentProvider: tx.instrumentProvider,
    });
  }
  return [...instruments.values()];
}
