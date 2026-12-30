import { addDays, toIsoDate } from "@/domain/dates";
import type { InstrumentType, ProviderId } from "@/domain/instrument";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { ZERO_POSITION_EPSILON } from "./position";

/** Prices are weekly, so the close that follows the ex-date can be 8 days away. */
const PRICE_WINDOW_DAYS = 8;
/** Older closes mean the price sync is behind, so they are not used. */
const MAX_PRICE_AGE_DAYS = 14;
/** Tolerance for reconciling recorded manual dividend cash against feed cash. */
const CASH_MATCH_EPSILON = 1e-6;

export interface DividendImportClaim {
  eventKey: string;
  provider: ProviderId;
  accountId: string;
  symbol: string;
  exDate: Date;
}

export interface DividendLedgerEntry {
  type: TransactionType;
  date: Date;
  quantity: number;
  unitPrice?: number;
  reinvestDividends: boolean;
  isDrip: boolean;
  /** Internal import event key if this row was created by dividend sync. */
  importEventKey?: string;
  /** Persisted original ex-date from the dividend import claim, if any. */
  importExDate?: Date;
  /** Full persisted dividend import claim metadata, scoped by provider/account/symbol. */
  importClaim?: DividendImportClaim;
}

export interface DividendFeedItem {
  exDate: Date;
  amount: number;
  eventId?: string;
}

export interface PlannedTransaction {
  type: "DIVIDEND" | "BUY";
  isDrip: boolean;
  date: Date;
  quantity: number;
  unitPrice: number;
  nraTax: number | null;
  notes: string;
}

export interface PlannedDividendEvent {
  eventKey: string;
  dividend: PlannedTransaction;
  reinvestment: PlannedTransaction | null;
}

export interface AmbiguousDividendDate {
  exDate: Date;
  reason: string;
}

export interface DeferredDividendDate {
  exDate: Date;
  blockedByExDate: Date;
  reason: string;
}

export interface DividendEventPlan {
  events: PlannedDividendEvent[];
  skipped: number;
  missingPriceDates: Date[];
  ambiguousDates: AmbiguousDividendDate[];
  deferredDates: DeferredDividendDate[];
  skippedHistoricalDates: Date[];
}

interface DividendImportInput {
  /** Transactions of one account and one symbol, in any order. */
  transactions: readonly DividendLedgerEntry[];
  dividends: readonly DividendFeedItem[];
  /** Latest close dated between `from` and `until`, both inclusive. */
  findPrice: (from: Date, until: Date) => number | undefined;
  nraTax: number | null;
}

export interface DividendEventImportInput extends DividendImportInput {
  provider: ProviderId;
  accountId: string;
  instrumentType: InstrumentType;
  symbol: string;
}

/**
 * Formats a positive per-share dividend amount into a deterministic canonical
 * string without IEEE-754 trailing noise or scientific notation.
 */
export function canonicalDividendAmount(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new RangeError(
      `canonicalDividendAmount requires a positive finite number, got ${amount}`,
    );
  }
  const fixed = amount.toFixed(8).replace(/\.?0+$/, "");
  return fixed === "0" ? amount.toExponential(8) : fixed;
}

/**
 * Builds the internal unique import event key scoped by provider, account,
 * instrument, and stable payout identity (provider event ID when available,
 * otherwise validated canonical ex-date + per-share amount).
 */
export function buildDividendImportEventKey(params: {
  provider: ProviderId;
  accountId: string;
  instrumentType: InstrumentType;
  symbol: string;
  exDate: Date;
  amount: number;
  eventId?: string;
}): string {
  const trimmedEventId = params.eventId?.trim();
  const payoutIdentity =
    trimmedEventId && trimmedEventId.length > 0
      ? `id:${encodeURIComponent(trimmedEventId)}`
      : `ex:${toIsoDate(params.exDate)}|amt:${canonicalDividendAmount(params.amount)}`;
  return [
    "v1",
    encodeURIComponent(params.provider),
    encodeURIComponent(params.accountId),
    encodeURIComponent(params.instrumentType),
    encodeURIComponent(params.symbol),
    payoutIdentity,
  ].join("|");
}

/**
 * Plans dividend imports grouped into per-payout atomic events with stable
 * idempotency keys. Preserves the historical ex-date check for pre-migration
 * rows, uses the account's latest unclaimed dividend as a conservative cutoff
 * against payment-date duplicates (warning visibly without letting claimed rows
 * move the cutoff), matches stored import claims across the full account ledger
 * (preserving date-only and value corrections without duplicating DRIP),
 * validates canonical identities against same-day payouts, and defers later
 * payouts on reinvesting positions when an unresolved ambiguous DRIP date
 * would make their share counts wrong.
 */
export function planDividendImportEvents({
  provider,
  accountId,
  instrumentType,
  symbol,
  transactions,
  dividends,
  findPrice,
  nraTax,
}: DividendEventImportInput): DividendEventPlan {
  const plan: DividendEventPlan = {
    events: [],
    skipped: 0,
    missingPriceDates: [],
    ambiguousDates: [],
    deferredDates: [],
    skippedHistoricalDates: [],
  };
  // Planned reinvestments join the ledger so that later dividends compound.
  const ledger: DividendLedgerEntry[] = [...transactions];

  // Conservative cutoff per account/symbol: unclaimed (manual/CSV/legacy) rows
  // may be dated on the payment date rather than ex-date. Claimed rows do not
  // move this cutoff so partial failures and deleted imported payouts recover.
  let latestUnclaimedDividendDate: Date | undefined;
  const claimedByIndex = new Map<number, ResolvedClaim>();
  const claimedIndicesByKey = new Map<string, number[]>();
  const claimedIndicesByExDate = new Map<string, number[]>();
  for (let idx = 0; idx < transactions.length; idx++) {
    const tx = transactions[idx];
    if (tx.type !== "DIVIDEND") continue;
    const claim = resolveValidClaim(tx, { provider, accountId, symbol });
    if (claim) {
      claimedByIndex.set(idx, claim);
      const list = claimedIndicesByKey.get(claim.eventKey) ?? [];
      list.push(idx);
      claimedIndicesByKey.set(claim.eventKey, list);
      if (claim.exDate) {
        const exIso = toIsoDate(claim.exDate);
        const byEx = claimedIndicesByExDate.get(exIso) ?? [];
        byEx.push(idx);
        claimedIndicesByExDate.set(exIso, byEx);
      }
    } else if (
      !latestUnclaimedDividendDate ||
      tx.date > latestUnclaimedDividendDate
    ) {
      latestUnclaimedDividendDate = tx.date;
    }
  }
  const claimedIndices = new Set(claimedByIndex.keys());

  interface KeyedFeedEntry {
    item: DividendFeedItem;
    eventKey: string;
    canonicalAmount: string;
  }

  const positiveByDate = new Map<string, KeyedFeedEntry[]>();
  for (const item of sortByExDate(dividends)) {
    if (!Number.isFinite(item.amount) || item.amount <= 0) {
      plan.skipped++;
      continue;
    }
    const isoDate = toIsoDate(item.exDate);
    const group = positiveByDate.get(isoDate) ?? [];
    group.push({
      item,
      eventKey: buildDividendImportEventKey({
        provider,
        accountId,
        instrumentType,
        symbol,
        exDate: item.exDate,
        amount: item.amount,
        eventId: item.eventId,
      }),
      canonicalAmount: canonicalDividendAmount(item.amount),
    });
    positiveByDate.set(isoDate, group);
  }

  const feedDays = [...positiveByDate.entries()];

  // Match stored import claims across the whole account ledger before the date
  // loop so date-corrected claimed rows match their original ex-date and never
  // masquerade as unmatched rows on their edited date.
  const matchedClaimsByDay = new Map<string, Map<number, number>>();
  const consumedClaimIndices = new Set<number>();
  for (const [isoDate, keyed] of feedDays) {
    const keyCounts = new Map<string, number>();
    for (const entry of keyed) {
      keyCounts.set(entry.eventKey, (keyCounts.get(entry.eventKey) ?? 0) + 1);
    }
    const dayMatches = new Map<number, number>();
    for (let feedIdx = 0; feedIdx < keyed.length; feedIdx++) {
      const entry = keyed[feedIdx];
      if ((keyCounts.get(entry.eventKey) ?? 0) !== 1) continue;
      const candidates = claimedIndicesByKey.get(entry.eventKey);
      if (!candidates) continue;
      const txIdx = candidates.find((idx) => !consumedClaimIndices.has(idx));
      if (txIdx !== undefined) {
        consumedClaimIndices.add(txIdx);
        dayMatches.set(feedIdx, txIdx);
      }
    }
    matchedClaimsByDay.set(isoDate, dayMatches);
  }

  let blockedByAmbiguousDate: Date | null = null;

  for (let dayIdx = 0; dayIdx < feedDays.length; dayIdx++) {
    const [isoDate, keyed] = feedDays[dayIdx];
    const exDate = keyed[0].item.exDate;
    const nextExDate = feedDays[dayIdx + 1]?.[1][0].item.exDate;
    const heldBefore = ledger.filter((tx) => tx.date < exDate);
    const shares = sumShares(heldBefore);
    const reinvestingShares = Math.min(
      shares,
      sumShares(heldBefore.filter(isReinvesting)),
    );

    const dayClaimMatches =
      matchedClaimsByDay.get(isoDate) ?? new Map<number, number>();
    const keyCounts = new Map<string, number>();
    for (const entry of keyed) {
      keyCounts.set(entry.eventKey, (keyCounts.get(entry.eventKey) ?? 0) + 1);
    }
    const hasDuplicateFeedKeys = keyCounts.size !== keyed.length;

    const unmatchedFeed = keyed.filter((_, idx) => !dayClaimMatches.has(idx));
    if (unmatchedFeed.length === 0) {
      plan.skipped += dayClaimMatches.size;
      continue;
    }

    // Fallback claim matching by persisted original ex-date (scoped to provider,
    // account, and symbol): handles provider amount revisions / split restatements
    // on date-corrected claims when no exact eventKey matched. Preserve exact
    // provider eventIds when both sides carry distinct IDs, and report ambiguous
    // rather than guessing on multi-payout or multi-claim groups.
    const unmatchedClaimsForExDate = (
      claimedIndicesByExDate.get(isoDate) ?? []
    ).filter((idx) => !consumedClaimIndices.has(idx));
    if (unmatchedClaimsForExDate.length > 0) {
      if (
        keyed.length === 1 &&
        unmatchedFeed.length === 1 &&
        unmatchedClaimsForExDate.length === 1
      ) {
        const claimTxIdx = unmatchedClaimsForExDate[0];
        const claim = claimedByIndex.get(claimTxIdx)!;
        const feedHasExplicitId = Boolean(unmatchedFeed[0].item.eventId?.trim());
        const claimHasExplicitId = Boolean(
          extractEventKeyExplicitId(claim.eventKey),
        );
        if (!(feedHasExplicitId && claimHasExplicitId)) {
          consumedClaimIndices.add(claimTxIdx);
          plan.skipped++;
          continue;
        }
      }

      if (blockedByAmbiguousDate === null) {
        if (shares < ZERO_POSITION_EPSILON) {
          plan.skipped += keyed.length;
          continue;
        }
        plan.skipped += dayClaimMatches.size;
        plan.ambiguousDates.push({
          exDate,
          reason: `Imported dividend claim(s) for ${isoDate} cannot be matched unambiguously after feed changes`,
        });
        if (reinvestingShares >= ZERO_POSITION_EPSILON) {
          blockedByAmbiguousDate = exDate;
        }
        continue;
      }
    }

    const unmatchedExisting = transactions.filter((tx, idx) => {
      if (tx.type !== "DIVIDEND") return false;
      if (toIsoDate(tx.date) !== isoDate) return false;
      if (consumedClaimIndices.has(idx)) return false;
      // Claimed rows with a persisted ex-date belong strictly to that ex-date,
      // never as unclaimed rows on their edited payment date.
      if (claimedByIndex.get(idx)?.exDate !== undefined) return false;
      return true;
    });

    const expectedUnmatchedCash = unmatchedFeed.reduce(
      (sum, entry) => sum + shares * entry.item.amount,
      0,
    );
    const intervalCashReconciled = () =>
      isIntervalCashReconciled(
        transactions,
        claimedIndices,
        exDate,
        nextExDate,
        expectedUnmatchedCash,
      );

    if (blockedByAmbiguousDate !== null) {
      const alreadyRecordedOnDay =
        (keyed.length === 1 && unmatchedExisting.length > 0) ||
        (hasDuplicateFeedKeys && intervalCashReconciled());
      if (alreadyRecordedOnDay) {
        plan.skipped += keyed.length;
        continue;
      }
      plan.skipped += dayClaimMatches.size;
      plan.deferredDates.push({
        exDate,
        blockedByExDate: blockedByAmbiguousDate,
        reason: `Deferred payout on ${isoDate} because unresolved ambiguous DRIP on ${toIsoDate(blockedByAmbiguousDate)} affects share count`,
      });
      continue;
    }

    if (shares < ZERO_POSITION_EPSILON) {
      plan.skipped += keyed.length;
      continue;
    }

    const existingDripsOnDay = ledger.filter(
      (tx) => isDripBuy(tx) && toIsoDate(tx.date) === isoDate,
    );

    let toImport = unmatchedFeed;
    let totalMatchedExisting = dayClaimMatches.size;

    // Reconcile remaining feed items against remaining unclaimed stored rows on this date.
    if (keyed.length === 1) {
      // Historical pre-migration and manual-edit check: any stored dividend on ex-date skips it.
      if (unmatchedExisting.length > 0) {
        plan.skipped++;
        continue;
      }
      if (latestUnclaimedDividendDate && exDate <= latestUnclaimedDividendDate) {
        plan.skipped++;
        plan.skippedHistoricalDates.push(exDate);
        continue;
      }
    } else if (hasDuplicateFeedKeys) {
      // Duplicate identities on the same date (e.g. equal amounts without distinct eventIds)
      // cannot be auto-imported. Lift the hold once unclaimed dividends within [exDate, nextExDate)
      // reconcile the expected cash total (supporting separate rows on ex-date or payment date,
      // as well as a single combined legacy payout).
      if (intervalCashReconciled()) {
        plan.skipped += keyed.length;
        continue;
      }
      if (
        reinvestingShares < ZERO_POSITION_EPSILON &&
        latestUnclaimedDividendDate &&
        exDate < latestUnclaimedDividendDate
      ) {
        plan.skipped += keyed.length;
        plan.skippedHistoricalDates.push(exDate);
        continue;
      }
      plan.skipped += dayClaimMatches.size;
      plan.ambiguousDates.push({
        exDate,
        reason: `Multiple same-day payouts on ${isoDate} share the same identity`,
      });
      if (reinvestingShares >= ZERO_POSITION_EPSILON) {
        blockedByAmbiguousDate = exDate;
      }
      continue;
    } else if (unmatchedExisting.length > 0) {
      // Multiple distinct-identity same-day payouts with unclaimed stored rows (legacy or manual).
      // Match by canonical amount group: every unclaimed existing row must match a feed amount,
      // and each touched amount group must be matched in full (preventing partial guesses across
      // identical-amount payouts that lack claim keys).
      const feedByAmount = new Map<string, typeof unmatchedFeed>();
      for (const entry of unmatchedFeed) {
        const list = feedByAmount.get(entry.canonicalAmount) ?? [];
        list.push(entry);
        feedByAmount.set(entry.canonicalAmount, list);
      }

      const existingCountsByAmount = new Map<string, number>();
      let ambiguous = false;
      for (const existing of unmatchedExisting) {
        if (
          existing.unitPrice === undefined ||
          !Number.isFinite(existing.unitPrice) ||
          existing.unitPrice <= 0
        ) {
          ambiguous = true;
          break;
        }
        const amt = canonicalDividendAmount(existing.unitPrice);
        if (!feedByAmount.has(amt)) {
          ambiguous = true;
          break;
        }
        existingCountsByAmount.set(
          amt,
          (existingCountsByAmount.get(amt) ?? 0) + 1,
        );
      }

      const matchedAmounts = new Set<string>();
      if (!ambiguous) {
        for (const [amt, existingCount] of existingCountsByAmount) {
          const feedCount = feedByAmount.get(amt)!.length;
          if (existingCount !== feedCount) {
            ambiguous = true;
            break;
          }
          matchedAmounts.add(amt);
        }
      }

      if (ambiguous) {
        if (
          reinvestingShares >= ZERO_POSITION_EPSILON &&
          intervalCashReconciled()
        ) {
          plan.skipped += keyed.length;
          continue;
        }
        if (
          reinvestingShares < ZERO_POSITION_EPSILON &&
          latestUnclaimedDividendDate &&
          exDate < latestUnclaimedDividendDate
        ) {
          plan.skipped += keyed.length;
          plan.skippedHistoricalDates.push(exDate);
          continue;
        }
        plan.skipped += dayClaimMatches.size;
        plan.ambiguousDates.push({
          exDate,
          reason: `Existing same-day dividend rows on ${isoDate} cannot be matched unambiguously`,
        });
        if (reinvestingShares >= ZERO_POSITION_EPSILON) {
          blockedByAmbiguousDate = exDate;
        }
        continue;
      }

      const newlyMatched = unmatchedFeed.filter((entry) =>
        matchedAmounts.has(entry.canonicalAmount),
      ).length;
      totalMatchedExisting += newlyMatched;
      toImport = unmatchedFeed.filter(
        (entry) => !matchedAmounts.has(entry.canonicalAmount),
      );
      if (toImport.length === 0) {
        plan.skipped += totalMatchedExisting;
        continue;
      }
    }

    if (
      keyed.length > 1 &&
      latestUnclaimedDividendDate &&
      exDate < latestUnclaimedDividendDate
    ) {
      if (reinvestingShares >= ZERO_POSITION_EPSILON) {
        if (intervalCashReconciled()) {
          plan.skipped += keyed.length;
          continue;
        }
        plan.skipped += dayClaimMatches.size;
        plan.ambiguousDates.push({
          exDate,
          reason: `Unreconciled same-day dividend payouts on ${isoDate} before a later manual dividend`,
        });
        blockedByAmbiguousDate = exDate;
        continue;
      }
      plan.skipped += totalMatchedExisting + toImport.length;
      plan.skippedHistoricalDates.push(exDate);
      continue;
    }

    // Count how many matched dividends on this ex-date could legitimately own an
    // existing DRIP buy on `isoDate`. If a matched claim was date-corrected and
    // already has a DRIP buy on its new date, it does not account for a DRIP on `isoDate`.
    let matchedExpectedDripsOnDay = totalMatchedExisting;
    if (keyed.length > 1 && dayClaimMatches.size > 0) {
      const movedDripBudgetByDate = new Map<string, number>();
      for (const txIdx of dayClaimMatches.values()) {
        const claimedDateIso = toIsoDate(transactions[txIdx].date);
        if (claimedDateIso === isoDate) continue;
        if (!movedDripBudgetByDate.has(claimedDateIso)) {
          movedDripBudgetByDate.set(
            claimedDateIso,
            ledger.filter(
              (tx) => isDripBuy(tx) && toIsoDate(tx.date) === claimedDateIso,
            ).length,
          );
        }
        const remainingMovedDrips = movedDripBudgetByDate.get(claimedDateIso) ?? 0;
        if (remainingMovedDrips > 0) {
          movedDripBudgetByDate.set(claimedDateIso, remainingMovedDrips - 1);
          matchedExpectedDripsOnDay--;
        }
      }
    }

    if (
      keyed.length > 1 &&
      reinvestingShares > 0 &&
      existingDripsOnDay.length > matchedExpectedDripsOnDay
    ) {
      plan.skipped += totalMatchedExisting;
      plan.ambiguousDates.push({
        exDate,
        reason: `Existing same-day DRIP buy on ${isoDate} cannot be matched unambiguously`,
      });
      if (reinvestingShares >= ZERO_POSITION_EPSILON) {
        blockedByAmbiguousDate = exDate;
      }
      continue;
    }

    plan.skipped += totalMatchedExisting;

    const shouldReinvest =
      reinvestingShares > 0 &&
      (keyed.length === 1
        ? existingDripsOnDay.length === 0
        : existingDripsOnDay.length <= matchedExpectedDripsOnDay);

    const orderedToImport = [...toImport].sort((a, b) =>
      a.eventKey.localeCompare(b.eventKey),
    );

    for (const { item, eventKey } of orderedToImport) {
      const dividend: PlannedTransaction = {
        type: "DIVIDEND",
        isDrip: false,
        date: item.exDate,
        quantity: shares,
        unitPrice: item.amount,
        nraTax,
        notes: `Auto-imported dividend. Ex-date: ${isoDate}`,
      };

      let reinvestment: PlannedTransaction | null = null;
      if (shouldReinvest) {
        const price = findPrice(
          addDays(item.exDate, -MAX_PRICE_AGE_DAYS),
          addDays(item.exDate, PRICE_WINDOW_DAYS),
        );
        if (!price || price <= 0) {
          plan.missingPriceDates.push(item.exDate);
          continue;
        }
        reinvestment = {
          type: "BUY",
          isDrip: true,
          date: item.exDate,
          quantity: (reinvestingShares * item.amount * (1 - (nraTax ?? 0))) / price,
          unitPrice: price,
          nraTax,
          notes: `DRIP auto-buy. Ex-date: ${isoDate}`,
        };
        ledger.push({ ...reinvestment, reinvestDividends: false });
      }

      plan.events.push({ eventKey, dividend, reinvestment });
    }
  }

  return plan;
}

function sortByExDate<T extends { exDate: Date }>(dividends: readonly T[]) {
  return [...dividends].sort((a, b) => a.exDate.getTime() - b.exDate.getTime());
}

interface ResolvedClaim {
  eventKey: string;
  exDate?: Date;
}

function resolveValidClaim(
  tx: DividendLedgerEntry,
  scope: {
    provider: ProviderId;
    accountId: string;
    symbol: string;
  },
): ResolvedClaim | null {
  if (tx.importClaim) {
    if (
      tx.importClaim.provider !== scope.provider ||
      tx.importClaim.accountId !== scope.accountId ||
      tx.importClaim.symbol !== scope.symbol
    ) {
      return null;
    }
    return {
      eventKey: tx.importClaim.eventKey,
      exDate: tx.importClaim.exDate,
    };
  }
  if (tx.importEventKey) {
    return {
      eventKey: tx.importEventKey,
      exDate: tx.importExDate,
    };
  }
  return null;
}

function extractEventKeyExplicitId(eventKey: string): string | undefined {
  const parts = eventKey.split("|");
  if (parts.length === 6 && parts[0] === "v1" && parts[5].startsWith("id:")) {
    return parts[5].slice(3);
  }
  return undefined;
}

function isIntervalCashReconciled(
  transactions: readonly DividendLedgerEntry[],
  claimedIndices: ReadonlySet<number>,
  exDate: Date,
  nextExDate: Date | undefined,
  expectedCash: number,
): boolean {
  if (!Number.isFinite(expectedCash) || expectedCash <= 0) return false;
  let recordedCash = 0;
  let matchedRows = 0;
  for (let idx = 0; idx < transactions.length; idx++) {
    if (claimedIndices.has(idx)) continue;
    const tx = transactions[idx];
    if (tx.type !== "DIVIDEND") continue;
    if (tx.date < exDate) continue;
    if (nextExDate && tx.date >= nextExDate) continue;
    if (
      tx.unitPrice === undefined ||
      !Number.isFinite(tx.unitPrice) ||
      tx.unitPrice <= 0 ||
      !Number.isFinite(tx.quantity) ||
      tx.quantity <= 0
    ) {
      return false;
    }
    recordedCash += tx.quantity * tx.unitPrice;
    matchedRows++;
  }
  if (matchedRows === 0) return false;
  const tolerance = Math.max(CASH_MATCH_EPSILON, expectedCash * 1e-6);
  return Math.abs(recordedCash - expectedCash) <= tolerance;
}

function isDripBuy(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && tx.isDrip;
}

function isReinvesting(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && (tx.reinvestDividends || tx.isDrip);
}

/** Buys minus sells. */
function sumShares(transactions: readonly DividendLedgerEntry[]): number {
  return transactions.reduce((total, { type, quantity }) => {
    if (type === "BUY") return total + quantity;
    if (type === "SELL") return total - quantity;
    return total;
  }, 0);
}
