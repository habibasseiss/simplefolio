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
/** Brokers round a reinvestment to the cent. */
const REINVESTMENT_TOLERANCE = 0.01;
/** An unnamed flagged DRIP can settle this long after its ex-date. */
const MAX_SETTLEMENT_DAYS = 45;
/** A buy this close to a dividend, and of a similar value, may be its DRIP. */
const NEARBY_BUY_DAYS = 7;
/** In a dividend's notes: no reinvestment buy is to be expected for it. */
export const NO_DRIP_MARKER = "[no-drip]";
/** Names the payout in the notes of a buy created by dividend sync. */
const EX_DATE_NOTE = /Ex-date: (\d{4}-\d{2}-\d{2})/;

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
  nraTax?: number | null;
  notes?: string | null;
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
  /** Per-share amounts the provider currently lists on this date. */
  amounts: number[];
}

export interface DeferredDividendDate {
  exDate: Date;
  blockedByExDate: Date;
  reason: string;
}

/** Recorded dividends of one ex-date that are only partly reinvested. */
export interface MissingReinvestment {
  exDate: Date;
  /** Dividends expecting a reinvestment buy, and how many have one. */
  recorded: number;
  covered: number;
  /** Net value expected for the first dividend without one. */
  expected: number;
  /** A nearby buy that may be it, but whose value does not match. */
  candidate?: { date: Date; value: number };
  /** A flagged buy that may be it, or that of the later payout on `exDate`. */
  laterBuy?: { date: Date; exDate: Date };
}

export interface DividendEventPlan {
  events: PlannedDividendEvent[];
  skipped: number;
  missingPriceDates: Date[];
  ambiguousDates: AmbiguousDividendDate[];
  deferredDates: DeferredDividendDate[];
  skippedHistoricalDates: Date[];
  /** Partly recorded reinvestments that hold back later payouts. */
  missingReinvestments: MissingReinvestment[];
  /** Ex-dates recorded without any reinvestment buy, taken as cash. */
  unreinvestedDates: Date[];
  /** Dates of DRIP buys that no dividend accounts for. */
  orphanedReinvestmentDates: Date[];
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
    missingReinvestments: [],
    unreinvestedDates: [],
    orphanedReinvestmentDates: [],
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
  const feedExDates = feedDays.map(([, keyed]) => keyed[0].item.exDate);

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
    if (keyed.length > 1) {
      matchClaimsByAmount(
        keyed,
        (claimedIndicesByExDate.get(isoDate) ?? []).filter(
          (idx) => !consumedClaimIndices.has(idx),
        ),
        dayMatches,
        (idx) => ({
          unitPrice: transactions[idx].unitPrice,
          eventKey: claimedByIndex.get(idx)!.eventKey,
        }),
      ).forEach((idx) => consumedClaimIndices.add(idx));
    }
    matchedClaimsByDay.set(isoDate, dayMatches);
  }

  // Set when later share counts cannot be trusted. `unreported` holds a
  // partly recorded reinvestment until a payout is actually held back.
  let blockedByAmbiguousDate: Date | null = null;
  let unreported: MissingReinvestment | null = null;
  // Cash-only dates, reported once a later payout is planned on top of them.
  const unreportedCash: Date[] = [];
  // Unnamed DRIP buys already attributed to an earlier recorded dividend.
  const accountedDrips = new Set<DividendLedgerEntry>();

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

    const previous = feedDays[dayIdx - 1]?.[1];
    if (blockedByAmbiguousDate === null && previous) {
      const check = checkReinvestment({
        transactions,
        claimedByIndex,
        exDates: feedExDates,
        payoutCounts: feedDays.map(([, listed]) => listed.length),
        payout: dayIdx - 1,
        singlePayout: previous.length === 1,
        nraTax,
      });
      check.drips.forEach((tx) => accountedDrips.add(tx));
      if (check.cashOnly) unreportedCash.push(previous[0].item.exDate);
      if (check.missing) {
        unreported = check.missing;
        blockedByAmbiguousDate = check.missing.exDate;
      }
    }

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
          amounts: keyed.map((entry) => entry.item.amount),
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
      if (unreported && shares < ZERO_POSITION_EPSILON) {
        plan.skipped += keyed.length;
        continue;
      }
      if (unreported && plan.missingReinvestments.length === 0) {
        plan.missingReinvestments.push(unreported);
      }
      plan.skipped += dayClaimMatches.size;
      plan.deferredDates.push({
        exDate,
        blockedByExDate: blockedByAmbiguousDate,
        reason: `Deferred payout on ${isoDate} because an unresolved DRIP on ${toIsoDate(blockedByAmbiguousDate)} affects share count`,
      });
      continue;
    }

    if (shares < ZERO_POSITION_EPSILON) {
      plan.skipped += keyed.length;
      continue;
    }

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
        amounts: keyed.map((entry) => entry.item.amount),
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
          amounts: keyed.map((entry) => entry.item.amount),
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
          amounts: keyed.map((entry) => entry.item.amount),
          reason: `Unreconciled same-day dividend payouts on ${isoDate} before a later manual dividend`,
        });
        blockedByAmbiguousDate = exDate;
        continue;
      }
      plan.skipped += totalMatchedExisting + toImport.length;
      plan.skippedHistoricalDates.push(exDate);
      continue;
    }

    // Buys known to reinvest this ex-date, wherever they or their dividends now
    // sit. Each recorded payout owns one; only the surplus lacks a dividend.
    const onDay = ledger.filter(
      (tx) =>
        isDripBuy(tx) &&
        !accountedDrips.has(tx) &&
        toIsoDate(tx.date) === isoDate &&
        (namedExDate(tx) ?? isoDate) === isoDate,
    );
    // A moved dividend takes its buy along. Which one that is cannot be told
    // when an unnamed buy and another one share the date it moved to.
    const sharesMovedDate = [...dayClaimMatches.values()].some((txIdx) => {
      const movedTo = toIsoDate(transactions[txIdx].date);
      if (movedTo === isoDate) return false;
      const buys = ledger.filter(
        (tx) =>
          isDripBuy(tx) &&
          !accountedDrips.has(tx) &&
          toIsoDate(tx.date) === movedTo &&
          (namedExDate(tx) ?? isoDate) === isoDate,
      );
      // Another ex-date's dividend moved here already owns its own buy.
      const recorded = transactions.filter(
        (tx, idx) =>
          tx.type === "DIVIDEND" &&
          toIsoDate(tx.date) === movedTo &&
          toIsoDate(claimedByIndex.get(idx)?.exDate ?? exDate) === isoDate,
      );
      return buys.length > recorded.length && buys.some((tx) => !namedExDate(tx));
    });
    // Buys that moved together with an already matched dividend.
    const movedWithDividend = new Set<DividendLedgerEntry>();
    for (const txIdx of dayClaimMatches.values()) {
      const movedTo = toIsoDate(transactions[txIdx].date);
      if (movedTo === isoDate) continue;
      const buy = ledger.find(
        (tx) =>
          isDripBuy(tx) &&
          !movedWithDividend.has(tx) &&
          toIsoDate(tx.date) === movedTo &&
          (namedExDate(tx) ?? isoDate) === isoDate,
      );
      if (buy) movedWithDividend.add(buy);
    }
    const knownDrips = new Set([
      ...onDay,
      ...movedWithDividend,
      ...ledger.filter(
        (tx) => isDripBuy(tx) && namedExDate(tx) === isoDate,
      ),
    ]);
    const surplus = knownDrips.size - totalMatchedExisting;
    const isReinvestingDay = reinvestingShares > 0;

    if (
      isReinvestingDay &&
      (sharesMovedDate ||
        (keyed.length > 1 &&
          onDay.length > 0 &&
          onDay.length + movedWithDividend.size > totalMatchedExisting))
    ) {
      plan.skipped += totalMatchedExisting;
      plan.ambiguousDates.push({
        exDate,
        amounts: keyed.map((entry) => entry.item.amount),
        reason: `Existing same-day DRIP buy on ${isoDate} cannot be matched unambiguously`,
      });
      blockedByAmbiguousDate = exDate;
      continue;
    }

    // Extra buys worth no more than the recorded payouts are likely parts of
    // their reinvestments, not that of a payout without a dividend.
    const recordedCash =
      reinvestingShares *
      (1 - (nraTax ?? 0)) *
      keyed
        .filter((entry) => !toImport.includes(entry))
        .reduce((sum, entry) => sum + entry.item.amount, 0);
    const splitBuys =
      isReinvestingDay &&
      totalMatchedExisting > 0 &&
      surplus > 0 &&
      explainedBy(knownDrips, recordedCash);

    const unnamed =
      isReinvestingDay && surplus <= 0
        ? findUnnamedOrphan(transactions, exDate, nextExDate, accountedDrips)
        : undefined;
    const unclearOwner =
      isReinvestingDay &&
      (splitBuys || (surplus > 0 && surplus < toImport.length));
    if (unnamed || unclearOwner) {
      plan.skipped += totalMatchedExisting;
      if (unnamed) {
        plan.orphanedReinvestmentDates.push(unnamed.date);
      } else {
        plan.ambiguousDates.push({
          exDate,
          amounts: keyed.map((entry) => entry.item.amount),
          reason: `A DRIP buy of ${isoDate} cannot be assigned to one payout`,
        });
      }
      blockedByAmbiguousDate = exDate;
      continue;
    }

    plan.skipped += totalMatchedExisting;

    const shouldReinvest = isReinvestingDay && surplus <= 0;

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
      plan.unreinvestedDates.push(...unreportedCash.splice(0));
    }
  }

  return plan;
}

/**
 * Assigns claimed rows whose key no longer matches to payouts of the same
 * amount, e.g. after the user corrected a revised amount. All of them must fit,
 * otherwise none is assigned. Returns the assigned rows.
 */
function matchClaimsByAmount(
  keyed: readonly { item: DividendFeedItem; canonicalAmount: string }[],
  claimRows: readonly number[],
  dayMatches: Map<number, number>,
  describe: (idx: number) => { unitPrice?: number; eventKey: string },
): number[] {
  const assigned = new Map<number, number>();
  for (const txIdx of claimRows) {
    const { unitPrice, eventKey } = describe(txIdx);
    if (unitPrice === undefined || !(unitPrice > 0)) return [];
    const amount = canonicalDividendAmount(unitPrice);
    const feedIdx = keyed.findIndex(
      (entry, idx) =>
        !dayMatches.has(idx) &&
        !assigned.has(idx) &&
        entry.canonicalAmount === amount &&
        !(entry.item.eventId?.trim() && extractEventKeyExplicitId(eventKey)),
    );
    if (feedIdx === -1) return [];
    assigned.set(feedIdx, txIdx);
  }
  for (const [feedIdx, txIdx] of assigned) dayMatches.set(feedIdx, txIdx);
  return [...assigned.values()];
}

/**
 * Checks that dividends recorded by hand for one ex-date have their
 * reinvestment. No buy at all reads as cash; buys for only some of them, or a
 * nearby buy of another value, mean the ledger is half recorded. A flagged buy
 * after a later ex-date with fewer dividends than the feed lists could belong
 * to either payout. A
 * single payout is only checked while it is the latest recorded one.
 */
function checkReinvestment({
  transactions,
  claimedByIndex,
  exDates,
  payoutCounts,
  payout,
  singlePayout,
  nraTax,
}: {
  transactions: readonly DividendLedgerEntry[];
  claimedByIndex: ReadonlyMap<number, ResolvedClaim>;
  /** Every ex-date of the feed, oldest first. */
  exDates: readonly Date[];
  /** How many payouts the feed lists on each of `exDates`. */
  payoutCounts: readonly number[];
  /** Index in `exDates` of the payout to check; a later one must exist. */
  payout: number;
  singlePayout: boolean;
  nraTax: number | null;
}): {
  missing?: MissingReinvestment;
  cashOnly?: boolean;
  /** Flagged buys attributed to these dividends. */
  drips: DividendLedgerEntry[];
} {
  const none = { drips: [] };
  const exDate = exDates[payout];
  const nextExDate = exDates[payout + 1];
  const recordedHere = findRecordedDividends(
    transactions,
    claimedByIndex,
    exDate,
    nextExDate,
  );
  if (!recordedHere.hasUnclaimed) return none;
  if (
    singlePayout &&
    transactions.some((tx) => tx.type === "DIVIDEND" && tx.date >= nextExDate)
  ) {
    return none;
  }

  // Own buys first, so that the order of the rows cannot change the owner.
  const own = matchOwnBuys(transactions, recordedHere, exDate, nextExDate, nraTax);
  if (!own || own.recorded === 0) return none;
  const { open, used, recorded } = own;

  // A flagged buy without a note can settle after a later ex-date. It is taken
  // only if that date's payouts are all recorded and do not need it.
  let laterBuy: MissingReinvestment["laterBuy"];
  const exDays = new Set(exDates.map(toIsoDate));
  for (const buy of sortByDate(transactions)) {
    if (open.isEmpty()) break;
    if (!isDripBuy(buy) || namedExDate(buy)) continue;
    const date = toIsoDate(buy.date);
    if (
      buy.date <= nextExDate ||
      buy.date > addDays(exDate, MAX_SETTLEMENT_DAYS) ||
      exDays.has(date) ||
      recordedHere.otherDates.has(date) ||
      recordedHere.dates.has(date)
    ) {
      continue;
    }
    const later = exDates.findLastIndex((other) => other <= buy.date);
    const laterRecorded = findRecordedDividends(
      transactions,
      claimedByIndex,
      exDates[later],
      exDates[later + 1],
    );
    if (laterRecorded.rows.length < payoutCounts[later]) {
      laterBuy ??= { date: buy.date, exDate: exDates[later] };
      continue;
    }
    const laterOwn = matchOwnBuys(
      transactions,
      laterRecorded,
      exDates[later],
      exDates[later + 1],
      nraTax,
    );
    if (laterOwn?.used.includes(buy)) continue;
    open.take(buy);
    used.push(buy);
  }
  if (open.isEmpty()) return { drips: used };

  const candidate = sortByDate(own.unmatched).find((buy) =>
    open.targets().some(
      ({ date, value }) =>
        Math.abs(buy.date.getTime() - date.getTime()) <=
          addDays(date, NEARBY_BUY_DAYS).getTime() - date.getTime() &&
        Math.abs(valueOf(buy) - value) <= value / 2,
    ),
  );
  const covered = recorded - open.size();
  if (covered === 0 && !candidate && !laterBuy) {
    return { cashOnly: true, drips: used };
  }
  return {
    drips: used,
    missing: {
      exDate,
      recorded,
      covered,
      expected: open.targets()[0].value,
      ...(laterBuy && { laterBuy }),
      ...(candidate && {
        candidate: { date: candidate.date, value: valueOf(candidate) },
      }),
    },
  };
}

/** Dividends of the payout whose interval starts at `exDate`. */
function findRecordedDividends(
  transactions: readonly DividendLedgerEntry[],
  claimedByIndex: ReadonlyMap<number, ResolvedClaim>,
  exDate: Date,
  nextExDate: Date | undefined,
) {
  const isoDate = toIsoDate(exDate);
  const rows: DividendLedgerEntry[] = [];
  const otherDates = new Set<string>();
  let hasUnclaimed = false;
  transactions.forEach((tx, idx) => {
    if (tx.type !== "DIVIDEND") return;
    // An imported dividend belongs to its claim's ex-date, even if re-dated.
    const claimed = claimedByIndex.get(idx)?.exDate;
    const belongs = claimed
      ? toIsoDate(claimed) === isoDate
      : tx.date >= exDate && (!nextExDate || tx.date < nextExDate);
    if (belongs) {
      rows.push(tx);
      hasUnclaimed ||= !claimedByIndex.has(idx);
    } else {
      otherDates.add(toIsoDate(tx.date));
    }
  });
  const dates = new Set(rows.map((tx) => toIsoDate(tx.date)));
  return { rows: sortByDate(rows), dates, otherDates, hasUnclaimed };
}

/**
 * Matches recorded dividends with the buys that are theirs: those naming the
 * ex-date, and unnamed ones on a dividend's date or inside the interval. Null
 * when the position does not reinvest.
 */
function matchOwnBuys(
  transactions: readonly DividendLedgerEntry[],
  { rows, dates, otherDates }: ReturnType<typeof findRecordedDividends>,
  exDate: Date,
  nextExDate: Date | undefined,
  nraTax: number | null,
) {
  const heldBefore = transactions.filter((tx) => tx.date < exDate);
  const shares = sumShares(heldBefore);
  const reinvesting = Math.min(
    shares,
    sumShares(heldBefore.filter(isReinvesting)),
  );
  if (reinvesting < ZERO_POSITION_EPSILON) return null;

  // The net value of each dividend, then what a broker or an incomplete entry
  // could give instead: the configured tax, or the whole dividend reinvested.
  const open = openDividends(
    rows
      .filter((tx) => !tx.notes?.toLowerCase().includes(NO_DRIP_MARKER))
      .map((tx) => {
        const gross = tx.quantity * (tx.unitPrice ?? 0);
        return [tx.nraTax ?? 0, tx.nraTax || (nraTax ?? 0)].flatMap((tax) =>
          [reinvesting / shares, 1].map((part) => ({
            date: tx.date,
            value: gross * (1 - tax) * part,
          })),
        );
      })
      .filter((targets) => targets[0].value > REINVESTMENT_TOLERANCE),
  );
  const recorded = open.size();

  const isoDate = toIsoDate(exDate);
  const inInterval = (tx: DividendLedgerEntry) =>
    tx.date >= exDate && (!nextExDate || tx.date < nextExDate);
  const buys = sortByDate(transactions).filter((tx) => tx.type === "BUY");

  // A flagged buy is a reinvestment whatever its value: whole shares leave
  // cash over, and brokers round shares. Each one covers one dividend.
  const rank = (tx: DividendLedgerEntry) =>
    namedExDate(tx) ? 0 : dates.has(toIsoDate(tx.date)) ? 1 : 2;
  const flagged = buys
    .filter((tx) => {
      const named = namedExDate(tx);
      if (named) return named === isoDate;
      if (!tx.isDrip || tx.date < exDate) return false;
      const date = toIsoDate(tx.date);
      return dates.has(date) || (inInterval(tx) && !otherDates.has(date));
    })
    .sort((a, b) => rank(a) - rank(b));
  const used: DividendLedgerEntry[] = [];
  for (const buy of flagged) {
    if (open.isEmpty()) break;
    used.push(buy);
    open.take(buy);
  }

  // The transaction form cannot flag a DRIP, so a plain buy counts when its
  // value is that of one dividend, or of everything still missing.
  const unmatched: DividendLedgerEntry[] = [];
  for (const buy of buys) {
    if (buy.isDrip || namedExDate(buy) || buy.date < exDate) continue;
    if (inInterval(buy) && open.takeMatching(buy)) used.push(buy);
    else unmatched.push(buy);
  }
  return { open, used, unmatched, recorded };
}

type DividendTargets = { date: Date; value: number }[];

/** Dividends still without a buy, each with the values its buy could have. */
function openDividends(initial: DividendTargets[]) {
  let open = initial;
  const matches = (buy: DividendLedgerEntry, target: number, count = 1) =>
    Math.abs(valueOf(buy) - target) <=
    Math.max(
      REINVESTMENT_TOLERANCE * count,
      target * 1e-3,
      shareRounding(buy, target),
    );
  const coversAll = (buy: DividendLedgerEntry) =>
    open.length > 1 &&
    open[0].some((_, kind) =>
      matches(
        buy,
        open.reduce((sum, targets) => sum + targets[kind].value, 0),
        open.length,
      ),
    );
  return {
    size: () => open.length,
    isEmpty: () => open.length === 0,
    targets: () => open.flat(),
    /** Gives a flagged buy its closest dividend, or all of them. */
    take(buy: DividendLedgerEntry) {
      if (coversAll(buy)) {
        open = [];
        return;
      }
      const distance = (targets: DividendTargets) =>
        Math.abs(valueOf(buy) - targets[0].value);
      const closest = open.reduce((best, targets) =>
        distance(targets) < distance(best) ? targets : best,
      );
      open = open.filter((targets) => targets !== closest);
    },
    /** Gives a plain buy only what its value matches. */
    takeMatching(buy: DividendLedgerEntry): boolean {
      const index = open.findIndex((targets) =>
        targets.some(({ value }) => matches(buy, value)),
      );
      if (index !== -1) open = open.filter((_, i) => i !== index);
      else if (coversAll(buy)) open = [];
      else return false;
      return true;
    },
  };
}

function valueOf(tx: DividendLedgerEntry): number {
  return tx.quantity * (tx.unitPrice ?? 0);
}

/** Oldest first, so that results do not depend on the order of the rows. */
function sortByDate(transactions: readonly DividendLedgerEntry[]) {
  return [...transactions].sort(
    (a, b) => a.date.getTime() - b.date.getTime() || valueOf(a) - valueOf(b),
  );
}

/**
 * Whether the DRIP buys of one day add up to what its recorded payouts paid, as
 * when one reinvestment was split by hand.
 */
function explainedBy(
  drips: ReadonlySet<DividendLedgerEntry>,
  cash: number,
): boolean {
  let value = 0;
  let rounding = 0;
  for (const buy of drips) {
    value += valueOf(buy);
    rounding += shareRounding(buy, cash);
  }
  return (
    Math.abs(value - cash) <=
    Math.max(REINVESTMENT_TOLERANCE * drips.size, cash * 1e-3, rounding)
  );
}

/**
 * How far rounding a fractional quantity can move a buy's value, capped so it
 * stays close to `target`. Whole quantities get no allowance. One decimal is
 * read as three, since storage drops trailing zeros (0.200 is kept as 0.2).
 */
function shareRounding(buy: DividendLedgerEntry, target: number): number {
  const decimals = String(buy.quantity).split(".")[1]?.length ?? 0;
  if (decimals === 0) return 0;
  const precision = decimals === 1 ? 3 : decimals;
  return Math.min((buy.unitPrice ?? 0) * 10 ** -precision, target * 0.02);
}

/** The ex-date a synced DRIP buy names in its notes. */
function namedExDate(tx: DividendLedgerEntry): string | undefined {
  return tx.notes?.match(EX_DATE_NOTE)?.[1];
}

/** A DRIP buy after the ex-date that names no payout and has no dividend. */
function findUnnamedOrphan(
  transactions: readonly DividendLedgerEntry[],
  exDate: Date,
  nextExDate: Date | undefined,
  accounted: ReadonlySet<DividendLedgerEntry>,
): DividendLedgerEntry | undefined {
  return transactions.find(
    (tx) =>
      isDripBuy(tx) &&
      !accounted.has(tx) &&
      tx.date > exDate &&
      (!nextExDate || tx.date < nextExDate) &&
      !namedExDate(tx) &&
      !transactions.some(
        (other) =>
          other.type === "DIVIDEND" &&
          toIsoDate(other.date) === toIsoDate(tx.date),
      ),
  );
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
