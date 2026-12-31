import {
  findDividendImportClaims,
  findTransactions,
  saveDividendEvent,
  type DividendImportClaim,
  type TransactionRow,
} from "@/data/transactions";
import type { PricePoint } from "@/domain/portfolio/types";
import type { Dividend } from "@/integrations/types";
import { fetchDividends } from "@/integrations/yahoo";
import { mapWithConcurrency } from "@/lib/concurrency";
import {
  ambiguousPayoutMessage,
  deferredMessage,
  missingPriceMessage,
  missingReinvestmentMessage,
  orphanedReinvestmentMessage,
  skippedHistoricalMessage,
  unreinvestedMessage,
} from "./dividend-messages";
import {
  earliestEligibleDividendDate,
  findReinvestmentPrices,
  planAllAccounts,
  type SymbolPlan,
} from "./dividend-plan";
import { logSyncError } from "./report";

const MAX_PARALLEL_SYMBOLS = 4;

/**
 * `inserted` counts new dividends, not reinvestment buys. `warning`: imported,
 * with something to look at. `error`: some payouts could not be imported.
 */
export type DividendImportResult = { inserted: number; skipped: number } & (
  | { status: "ok"; warning?: never; error?: never }
  | { status: "warning"; warning: string; error?: never }
  | { status: "error"; error: string; warning?: string }
);

export interface AllDividendsImportResult {
  inserted: number;
  skipped: number;
  warnings?: { symbol: string; warning: string }[];
  errors: { symbol: string; error: string }[];
}

export async function importDividends(
  userId: string,
  symbol: string,
): Promise<DividendImportResult> {
  const [transactions, prices, claims] = await Promise.all([
    findTransactions(userId, { symbol }),
    findReinvestmentPrices([symbol]),
    findDividendImportClaims(userId, symbol),
  ]);
  if (transactions.length === 0) return failure(`No accounts hold ${symbol}`);
  return importForSymbol(
    symbol,
    transactions,
    prices.get(symbol) ?? [],
    claims,
  );
}

export async function importAllDividends(
  userId: string,
): Promise<AllDividendsImportResult> {
  const [allTransactions, claims] = await Promise.all([
    findTransactions(userId),
    findDividendImportClaims(userId),
  ]);
  const equities = allTransactions.filter(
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
        claims,
      )),
    }),
  );

  const warnings = results.flatMap(({ symbol, warning }) =>
    warning ? [{ symbol, warning }] : [],
  );

  return {
    inserted: results.reduce((sum, result) => sum + result.inserted, 0),
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    ...(warnings.length > 0 && { warnings }),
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
  claims: ReadonlyMap<string, DividendImportClaim>,
): Promise<DividendImportResult> {
  let dividends: Dividend[];
  try {
    dividends = await fetchDividends(
      symbol,
      earliestEligibleDividendDate(transactions),
    );
  } catch (error) {
    logSyncError("sync.dividends.fetch_failed", error);
    return failure("Failed to fetch dividends");
  }

  const plan = planAllAccounts(transactions, dividends, prices, claims);
  // Saving the dividend alone would mark it as imported and lose its DRIP buy.
  if (plan.missingPriceDates.length > 0) {
    return failure(missingPriceMessage(plan.missingPriceDates));
  }
  return saveEvents(symbol, plan);
}

async function saveEvents(
  symbol: string,
  plan: SymbolPlan,
): Promise<DividendImportResult> {
  let inserted = 0;
  let skipped = plan.skipped;
  for (const event of plan.events) {
    try {
      if (await saveDividendEvent(event.eventKey, event.rows)) inserted++;
      else skipped++;
    } catch (error) {
      logSyncError("sync.dividends.save_failed", error);
      return {
        status: "error",
        inserted,
        skipped,
        error: "Failed to save dividends",
      };
    }
  }
  return toResult(symbol, plan, inserted, skipped);
}

function toResult(
  symbol: string,
  plan: SymbolPlan,
  inserted: number,
  skipped: number,
): DividendImportResult {
  const warning = warningsOf(symbol, plan);
  const error = problemsOf(symbol, plan);
  const counts = { inserted, skipped };
  if (error) {
    return { status: "error", ...counts, ...(warning && { warning }), error };
  }
  return warning
    ? { status: "warning", ...counts, warning }
    : { status: "ok", ...counts };
}

/** What was imported anyway and needs a look; empty if nothing. */
function warningsOf(
  symbol: string,
  { skippedHistoricalDates, unreinvestedDates }: SymbolPlan,
): string {
  return [
    skippedHistoricalDates.length > 0 &&
      skippedHistoricalMessage(symbol, skippedHistoricalDates),
    unreinvestedDates.length > 0 &&
      unreinvestedMessage(symbol, unreinvestedDates),
  ]
    .filter(Boolean)
    .join(" ");
}

/** What could not be imported; empty if nothing. */
function problemsOf(
  symbol: string,
  {
    ambiguousDates,
    missingReinvestments,
    orphanedReinvestmentDates,
    deferredDates,
  }: SymbolPlan,
): string {
  return [
    ambiguousDates.length > 0 && ambiguousPayoutMessage(symbol, ambiguousDates),
    missingReinvestments.length > 0 &&
      missingReinvestmentMessage(symbol, missingReinvestments),
    orphanedReinvestmentDates.length > 0 &&
      orphanedReinvestmentMessage(symbol, orphanedReinvestmentDates),
    deferredDates.length > 0 && deferredMessage(deferredDates),
  ]
    .filter(Boolean)
    .join(" ");
}

function failure(error: string): DividendImportResult {
  return { status: "error", inserted: 0, skipped: 0, error };
}
