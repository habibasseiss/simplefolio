/** Plans a symbol's dividend import for every account that holds it. */
import { findPrices, findStoredPriceStates } from "@/data/prices";
import type {
  DividendImportClaim,
  NewTransaction,
  TransactionRow,
} from "@/data/transactions";
import {
  planDividendImportEvents,
  type DividendEventPlan,
  type PlannedTransaction,
} from "@/domain/portfolio/dividends";
import type { PricePoint } from "@/domain/portfolio/types";
import { defined } from "@/domain/required";
import type { Dividend } from "@/integrations/types";
import { getNraTaxRate } from "@/lib/env";

interface PlannedAccountEvent {
  eventKey: string;
  rows: NewTransaction[];
}

/** The plans of every account, added up. */
export type SymbolPlan = Omit<DividendEventPlan, "events" | "deferredDates"> & {
  events: PlannedAccountEvent[];
  deferredDates: Date[];
};

function planAccount(
  ledger: readonly TransactionRow[],
  dividends: readonly Dividend[],
  prices: readonly PricePoint[],
  claims: ReadonlyMap<string, DividendImportClaim>,
): { plan: DividendEventPlan; events: PlannedAccountEvent[] } {
  const { accountId, symbol, instrumentType, instrumentProvider } = defined(
    ledger[0],
  );
  const plan = planDividendImportEvents({
    provider: instrumentProvider,
    accountId,
    instrumentType,
    symbol,
    transactions: ledger.map((tx) => ({
      ...tx,
      importClaim: claims.get(tx.id),
    })),
    dividends,
    findPrice: (from, until) =>
      prices.findLast(({ date }) => date >= from && date <= until)?.close,
    nraTax: getNraTaxRate(),
  });
  const toRow = (planned: PlannedTransaction): NewTransaction => ({
    ...planned,
    accountId,
    symbol,
    instrumentType,
    instrumentProvider,
    fee: 0,
    reinvestDividends: false,
  });
  const events = plan.events.map(({ eventKey, dividend, reinvestment }) => ({
    eventKey,
    rows: [dividend, ...(reinvestment ? [reinvestment] : [])].map(toRow),
  }));
  return { plan, events };
}

export function planAllAccounts(
  transactions: readonly TransactionRow[],
  dividends: readonly Dividend[],
  prices: readonly PricePoint[],
  claims: ReadonlyMap<string, DividendImportClaim>,
): SymbolPlan {
  const accounts = [
    ...Map.groupBy(transactions, (tx) => tx.accountId).values(),
  ].map((ledger) => planAccount(ledger, dividends, prices, claims));
  const plans = accounts.map(({ plan }) => plan);
  return {
    events: accounts.flatMap(({ events }) => events),
    skipped: plans.reduce((sum, plan) => sum + plan.skipped, 0),
    missingPriceDates: plans.flatMap((plan) => plan.missingPriceDates),
    ambiguousDates: plans.flatMap((plan) => plan.ambiguousDates),
    deferredDates: plans.flatMap((plan) =>
      plan.deferredDates.map((d) => d.exDate),
    ),
    skippedHistoricalDates: plans.flatMap((plan) => plan.skippedHistoricalDates),
    missingReinvestments: plans.flatMap((plan) => plan.missingReinvestments),
    unreinvestedDates: plans.flatMap((plan) => plan.unreinvestedDates),
    orphanedReinvestmentDates: plans.flatMap(
      (plan) => plan.orphanedReinvestmentDates,
    ),
  };
}

/**
 * Leaves out symbols that still hold old dividend-adjusted closes: a DRIP buy
 * is stored for good, so it must not be priced from them.
 */
export async function findReinvestmentPrices(
  symbols: readonly string[],
): Promise<Map<string, PricePoint[]>> {
  const states = await findStoredPriceStates("YAHOO");
  return findPrices(
    symbols
      .filter((symbol) => states.get(symbol)?.needsReload === false)
      .map((symbol) => ({ symbol, instrumentProvider: "YAHOO" })),
  );
}

/**
 * Earliest BUY date across all accounts holding the symbol. Fetching from here
 * covers the full eligible dividend history so partial multi-account failures,
 * newly added earlier positions, and deleted older payouts always recover on
 * retry while stored rows and import claims prevent duplicates.
 */
export function earliestEligibleDividendDate(
  transactions: readonly TransactionRow[],
): Date | undefined {
  let earliest: Date | undefined;
  for (const tx of transactions) {
    if (tx.type !== "BUY") continue;
    if (!earliest || tx.date < earliest) earliest = tx.date;
  }
  return earliest;
}
