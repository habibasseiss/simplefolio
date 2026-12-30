import { findPrices, findStoredPriceStates } from "@/data/prices";
import {
  findDividendImportClaims,
  findTransactions,
  saveDividendEvent,
  type DividendImportClaim,
  type NewTransaction,
  type TransactionRow,
} from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import {
  NO_DRIP_MARKER,
  planDividendImportEvents,
  type AmbiguousDividendDate,
  type MissingReinvestment,
} from "@/domain/portfolio/dividends";
import type { PricePoint } from "@/domain/portfolio/types";
import type { Dividend } from "@/integrations/types";
import { fetchDividends } from "@/integrations/yahoo";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getNraTaxRate } from "@/lib/env";
import { buildSafeSyncErrorLog } from "./report";

const MAX_PARALLEL_SYMBOLS = 4;

export interface DividendImportResult {
  /** New dividends. Reinvestment buys are not counted. */
  inserted: number;
  skipped: number;
  warning?: string;
  error?: string;
}

export interface AllDividendsImportResult {
  inserted: number;
  skipped: number;
  warnings?: { symbol: string; warning: string }[];
  errors: { symbol: string; error: string }[];
}

interface PlannedAccountEvent {
  eventKey: string;
  rows: NewTransaction[];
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
    claims ?? new Map(),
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
  const claimMap = claims ?? new Map<string, DividendImportClaim>();

  const results = await mapWithConcurrency(
    [...bySymbol],
    MAX_PARALLEL_SYMBOLS,
    async ([symbol, transactions]) => ({
      symbol,
      ...(await importForSymbol(
        symbol,
        transactions,
        prices.get(symbol) ?? [],
        claimMap,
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
    console.error(
      "[sync]",
      JSON.stringify(buildSafeSyncErrorLog("sync.dividends.fetch_failed", error)),
    );
    return failure("Failed to fetch dividends");
  }

  const {
    events,
    skipped,
    missingPriceDates,
    ambiguousDates,
    deferredDates,
    skippedHistoricalDates,
    missingReinvestments,
    unreinvestedDates,
    orphanedReinvestmentDates,
  } = planAllAccounts(transactions, dividends, prices, claims);

  // Saving the dividend alone would mark it as imported and lose its DRIP buy.
  if (missingPriceDates.length > 0) {
    return failure(missingPriceMessage(missingPriceDates));
  }

  let inserted = 0;
  let totalSkipped = skipped;
  for (const event of events) {
    try {
      const committed = await saveDividendEvent(event.eventKey, event.rows);
      if (committed) {
        inserted++;
      } else {
        totalSkipped++;
      }
    } catch (error) {
      console.error(
        "[sync]",
        JSON.stringify(buildSafeSyncErrorLog("sync.dividends.save_failed", error)),
      );
      return {
        inserted,
        skipped: totalSkipped,
        error: "Failed to save dividends",
      };
    }
  }
  const warning = [
    skippedHistoricalDates.length > 0 &&
      skippedHistoricalMessage(symbol, skippedHistoricalDates),
    unreinvestedDates.length > 0 &&
      unreinvestedMessage(symbol, unreinvestedDates),
  ]
    .filter(Boolean)
    .join(" ");
  const problems = [
    ambiguousDates.length > 0 && ambiguousPayoutMessage(symbol, ambiguousDates),
    missingReinvestments.length > 0 &&
      missingReinvestmentMessage(symbol, missingReinvestments),
    orphanedReinvestmentDates.length > 0 &&
      orphanedReinvestmentMessage(symbol, orphanedReinvestmentDates),
    deferredDates.length > 0 && deferredMessage(deferredDates),
  ].filter(Boolean);
  return {
    inserted,
    skipped: totalSkipped,
    ...(warning && { warning }),
    ...(problems.length > 0 && { error: problems.join(" ") }),
  };
}

function planAllAccounts(
  transactions: readonly TransactionRow[],
  dividends: readonly Dividend[],
  prices: readonly PricePoint[],
  claims: ReadonlyMap<string, DividendImportClaim>,
) {
  const nraTax = getNraTaxRate();
  const events: PlannedAccountEvent[] = [];
  const missingPriceDates: Date[] = [];
  const ambiguousDates: AmbiguousDividendDate[] = [];
  const missingReinvestments: MissingReinvestment[] = [];
  const unreinvestedDates: Date[] = [];
  const orphanedReinvestmentDates: Date[] = [];
  const deferredDates: Date[] = [];
  const skippedHistoricalDates: Date[] = [];
  let skipped = 0;

  for (const [accountId, ledger] of Map.groupBy(
    transactions,
    (tx) => tx.accountId,
  )) {
    const { symbol, instrumentType, instrumentProvider } = ledger[0];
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
      nraTax,
    });
    for (const plannedEvent of plan.events) {
      const rows: NewTransaction[] = [
        {
          ...plannedEvent.dividend,
          accountId,
          symbol,
          instrumentType,
          instrumentProvider,
          fee: 0,
          reinvestDividends: false,
        },
      ];
      if (plannedEvent.reinvestment) {
        rows.push({
          ...plannedEvent.reinvestment,
          accountId,
          symbol,
          instrumentType,
          instrumentProvider,
          fee: 0,
          reinvestDividends: false,
        });
      }
      events.push({ eventKey: plannedEvent.eventKey, rows });
    }
    skipped += plan.skipped;
    missingPriceDates.push(...plan.missingPriceDates);
    ambiguousDates.push(...plan.ambiguousDates);
    missingReinvestments.push(...plan.missingReinvestments);
    unreinvestedDates.push(...plan.unreinvestedDates);
    orphanedReinvestmentDates.push(...plan.orphanedReinvestmentDates);
    deferredDates.push(...plan.deferredDates.map((d) => d.exDate));
    skippedHistoricalDates.push(...plan.skippedHistoricalDates);
  }

  return {
    events,
    skipped,
    missingPriceDates,
    ambiguousDates,
    deferredDates,
    skippedHistoricalDates,
    missingReinvestments,
    unreinvestedDates,
    orphanedReinvestmentDates,
  };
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

/**
 * Earliest BUY date across all accounts holding the symbol. Fetching from here
 * covers the full eligible dividend history so partial multi-account failures,
 * newly added earlier positions, and deleted older payouts always recover on
 * retry while stored rows and import claims prevent duplicates.
 */
function earliestEligibleDividendDate(
  transactions: readonly TransactionRow[],
): Date | undefined {
  let earliest: Date | undefined;
  for (const tx of transactions) {
    if (tx.type !== "BUY") continue;
    if (!earliest || tx.date < earliest) earliest = tx.date;
  }
  return earliest;
}

function missingPriceMessage(dates: readonly Date[]): string {
  const [first, ...others] = [...new Set(dates.map(toIsoDate))].sort();
  const more = others.length > 0 ? ` (and ${others.length} more)` : "";
  return `No price to reinvest the dividend of ${first}${more}. Sync prices first, then try again.`;
}

/** The first date in full, and how many more there are. */
function firstDate(dates: readonly Date[]): string {
  const [first, ...others] = [...new Set(dates.map(toIsoDate))].sort();
  return others.length > 0 ? `${first} (and ${others.length} more)` : first;
}

function ambiguousPayoutMessage(
  symbol: string,
  dates: readonly AmbiguousDividendDate[],
): string {
  const [first] = [...dates].sort(
    (a, b) => a.exDate.getTime() - b.exDate.getTime(),
  );
  return `Ambiguous same-day dividend payouts for ${symbol} on ${firstDate(dates.map((d) => d.exDate))}. Review and record manually. The provider lists ${first.amounts.join(" and ")} per share on ${toIsoDate(first.exDate)}: keep one dividend for each in every account that held shares, editing an imported amount that changed or deleting an extra one with its reinvestment buy.`;
}

function missingReinvestmentMessage(
  symbol: string,
  missing: readonly MissingReinvestment[],
): string {
  const [first] = [...missing].sort(
    (a, b) => a.exDate.getTime() - b.exDate.getTime(),
  );
  const { recorded, covered, expected, candidate, laterBuy } = first;
  const dates = firstDate(missing.map((m) => m.exDate));
  const about = expected.toFixed(2);
  if (laterBuy) {
    return `Only ${covered} of ${recorded} dividends recorded for ${symbol} on ${dates} have a reinvestment buy of their own. The buy of ${toIsoDate(laterBuy.date)} could be for them or for the payout of ${toIsoDate(laterBuy.exDate)}. If it is for them, move it to the date of its dividend. If it is for the later payout, record that dividend on the buy's date. Then sync again.`;
  }
  if (candidate) {
    return `The dividend recorded for ${symbol} on ${dates} has no matching reinvestment buy: about ${about} was expected, and the buy of ${toIsoDate(candidate.date)} is worth ${candidate.value.toFixed(2)}. Do not add another buy for it. If that is the reinvestment, or nothing more needs recording, add ${NO_DRIP_MARKER} to the dividend's notes, otherwise correct the buy, then sync again.`;
  }
  return `Only ${covered} of ${recorded} dividends recorded for ${symbol} on ${dates} have a reinvestment buy (about ${about} expected for the next). Add a buy only for a reinvestment not yet recorded. If there is nothing more to record, add ${NO_DRIP_MARKER} to the other dividend's notes, then sync again.`;
}

function unreinvestedMessage(symbol: string, dates: readonly Date[]): string {
  return `The dividend recorded for ${symbol} on ${firstDate(dates)} has no reinvestment buy, so later dividends treat it as cash. If it was reinvested, record the buy, delete the later imported dividends with their buys and sync again.`;
}

function orphanedReinvestmentMessage(
  symbol: string,
  dates: readonly Date[],
): string {
  return `A ${symbol} reinvestment buy on ${firstDate(dates)} has no dividend. Record its dividend on the same date, or delete the buy, then sync again.`;
}

function deferredMessage(dates: readonly Date[]): string {
  return `Deferred later payout(s) on ${firstDate(dates)} until resolved because DRIP shares affect later share counts.`;
}

function skippedHistoricalMessage(
  symbol: string,
  dates: readonly Date[],
): string {
  const [first, ...others] = [...new Set(dates.map(toIsoDate))].sort();
  const more = others.length > 0 ? ` (and ${others.length} more)` : "";
  return `Skipped unverified historical dividend(s) for ${symbol} on ${first}${more} dated on or before an existing manual dividend. Review and record manually if missing.`;
}

function failure(error: string): DividendImportResult {
  return { inserted: 0, skipped: 0, error };
}
