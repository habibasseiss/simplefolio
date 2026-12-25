import { findPrices, findStoredPriceStates } from "@/data/prices";
import {
  createTransactions,
  findTransactions,
  type NewTransaction,
  type TransactionRow,
} from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import { planDividendImport } from "@/domain/portfolio/dividends";
import type { PricePoint } from "@/domain/portfolio/types";
import type { Dividend } from "@/integrations/types";
import { fetchDividends } from "@/integrations/yahoo";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getNraTaxRate } from "@/lib/env";

const MAX_PARALLEL_SYMBOLS = 4;

export interface DividendImportResult {
  /** New dividends. Reinvestment buys are not counted. */
  inserted: number;
  skipped: number;
  error?: string;
}

export interface AllDividendsImportResult {
  inserted: number;
  skipped: number;
  errors: { symbol: string; error: string }[];
}

export async function importDividends(
  userId: string,
  symbol: string,
): Promise<DividendImportResult> {
  const [transactions, prices] = await Promise.all([
    findTransactions(userId, { symbol }),
    findReinvestmentPrices([symbol]),
  ]);
  if (transactions.length === 0) return failure(`No accounts hold ${symbol}`);
  return importForSymbol(symbol, transactions, prices.get(symbol) ?? []);
}

export async function importAllDividends(
  userId: string,
): Promise<AllDividendsImportResult> {
  const equities = (await findTransactions(userId)).filter(
    (tx) =>
      tx.instrumentType === "EQUITY" && tx.instrumentProvider === "YAHOO",
  );
  const bySymbol = Map.groupBy(equities, (tx) => tx.symbol);
  const prices = await findReinvestmentPrices([...bySymbol.keys()]);

  const results = await mapWithConcurrency(
    [...bySymbol],
    MAX_PARALLEL_SYMBOLS,
    async ([symbol, transactions]) => ({
      symbol,
      ...(await importForSymbol(
        symbol,
        transactions,
        prices.get(symbol) ?? [],
      )),
    }),
  );

  return {
    inserted: results.reduce((sum, result) => sum + result.inserted, 0),
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    errors: results.flatMap(({ symbol, error }) =>
      error ? [{ symbol, error }] : [],
    ),
  };
}

/** Never throws, so one symbol cannot stop the others. */
async function importForSymbol(
  symbol: string,
  transactions: readonly TransactionRow[],
  prices: readonly PricePoint[],
): Promise<DividendImportResult> {
  let dividends: Dividend[];
  try {
    dividends = await fetchDividends(symbol, latestDividendDate(transactions));
  } catch (error) {
    console.error(`[sync] dividends failed for ${symbol}:`, error);
    return failure("Failed to fetch dividends");
  }

  const { rows, inserted, skipped, missingPriceDates } = planAllAccounts(
    transactions,
    dividends,
    prices,
  );
  // Saving the dividend alone would mark it as imported and lose its DRIP buy.
  if (missingPriceDates.length > 0) {
    return failure(missingPriceMessage(missingPriceDates));
  }

  try {
    await createTransactions(rows);
  } catch (error) {
    console.error(`[sync] saving dividends failed for ${symbol}:`, error);
    return failure("Failed to save dividends");
  }
  return { inserted, skipped };
}

function planAllAccounts(
  transactions: readonly TransactionRow[],
  dividends: readonly Dividend[],
  prices: readonly PricePoint[],
) {
  const nraTax = getNraTaxRate();
  const rows: NewTransaction[] = [];
  const missingPriceDates: Date[] = [];
  let inserted = 0;
  let skipped = 0;

  for (const [accountId, ledger] of Map.groupBy(
    transactions,
    (tx) => tx.accountId,
  )) {
    const plan = planDividendImport({
      transactions: ledger,
      dividends,
      findPrice: (from, until) =>
        prices.findLast(({ date }) => date >= from && date <= until)?.close,
      nraTax,
    });
    const { symbol, instrumentType, instrumentProvider } = ledger[0];
    for (const planned of [...plan.dividends, ...plan.reinvestments]) {
      rows.push({
        ...planned,
        accountId,
        symbol,
        instrumentType,
        instrumentProvider,
        fee: 0,
        reinvestDividends: false,
      });
    }
    inserted += plan.dividends.length;
    skipped += plan.skipped;
    missingPriceDates.push(...plan.missingPriceDates);
  }

  return { rows, inserted, skipped, missingPriceDates };
}

/**
 * Leaves out symbols that still hold old dividend-adjusted closes: a DRIP buy
 * is stored for good, so it must not be priced from them.
 */
async function findReinvestmentPrices(
  symbols: readonly string[],
): Promise<Map<string, PricePoint[]>> {
  const states = await findStoredPriceStates("YAHOO");
  return findPrices(
    symbols
      .filter((symbol) => states.get(symbol)?.needsReload === false)
      .map((symbol) => ({ symbol, instrumentProvider: "YAHOO" })),
  );
}

function latestDividendDate(
  transactions: readonly TransactionRow[],
): Date | undefined {
  // Transactions arrive newest first.
  return transactions.find((tx) => tx.type === "DIVIDEND")?.date;
}

function missingPriceMessage(dates: readonly Date[]): string {
  const [first, ...others] = [...new Set(dates.map(toIsoDate))].sort();
  const more = others.length > 0 ? ` (and ${others.length} more)` : "";
  return `No price to reinvest the dividend of ${first}${more}. Sync prices first, then try again.`;
}

function failure(error: string): DividendImportResult {
  return { inserted: 0, skipped: 0, error };
}
