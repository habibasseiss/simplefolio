/**
 * Reconciles the payouts of one ex-date with the rows already recorded. Every
 * stage is pure: it either settles the day or lets the next stage decide.
 */
import { toIsoDate } from "@/domain/dates";
import { defined } from "../required";
import {
  canonicalDividendAmount,
  hasCompetingIds,
  type ClaimIndex,
  type FeedDay,
  type KeyedFeedEntry,
} from "./dividend-identity";
import { isIntervalCashReconciled } from "./dividend-ledger";
import type {
  DividendLedgerEntry,
  MissingReinvestment,
} from "./dividend-types";
import { ZERO_POSITION_EPSILON } from "./position";

export type DayResolution =
  /** Nothing to import: already recorded, or no shares were held. */
  | { kind: "skip"; skipped: number }
  /** Nothing to import: dated on or before a manual dividend. */
  | { kind: "historical"; skipped: number }
  | { kind: "ambiguous"; skipped: number; reason: string; blocks: boolean }
  /** A DRIP buy without a dividend; holds back later payouts. */
  | { kind: "orphaned"; skipped: number; date: Date }
  /** Held back by an earlier unresolved date. */
  | {
      kind: "deferred";
      skipped: number;
      blockedByExDate: Date;
      missing: MissingReinvestment | null;
    }
  | {
      kind: "import";
      skipped: number;
      toImport: readonly KeyedFeedEntry[];
      reinvest: boolean;
    };

/** What holds back every payout from here on. */
export interface Hold {
  exDate: Date;
  /** A partly recorded reinvestment, reported once it holds a payout back. */
  unreported: MissingReinvestment | null;
}

export interface PlanContext {
  transactions: readonly DividendLedgerEntry[];
  claims: ClaimIndex;
  consumedClaims: ReadonlySet<number>;
}

export interface DayContext extends PlanContext {
  day: FeedDay;
  nextExDate: Date | undefined;
  /** Shares held before the ex-date, and those of them that reinvest. */
  shares: number;
  reinvestingShares: number;
  /** Payout position within the day -> index of the row imported from it. */
  matches: ReadonlyMap<number, number>;
  unmatchedFeed: readonly KeyedFeedEntry[];
}

const holdsShares = (shares: number) => !(shares < ZERO_POSITION_EPSILON);

function skipDay({ day }: DayContext): DayResolution {
  return { kind: "skip", skipped: day.entries.length };
}

function historicalDay({ day }: DayContext): DayResolution {
  return { kind: "historical", skipped: day.entries.length };
}

function ambiguousDay(
  ctx: DayContext,
  reason: string,
  blocks = holdsShares(ctx.reinvestingShares),
): DayResolution {
  return { kind: "ambiguous", skipped: ctx.matches.size, reason, blocks };
}

function isBeforeManualDividend({ claims, day }: DayContext): boolean {
  const latest = claims.latestUnclaimedDate;
  return latest !== undefined && day.exDate < latest;
}

/** Rows on this date that could be any of its payouts. */
function unclaimedRowsOfDay({
  transactions,
  claims,
  consumedClaims,
  day,
}: DayContext): DividendLedgerEntry[] {
  return transactions.filter(
    (tx, idx) =>
      tx.type === "DIVIDEND" &&
      toIsoDate(tx.date) === day.isoDate &&
      !consumedClaims.has(idx) &&
      // Claimed rows with a persisted ex-date belong strictly to that ex-date,
      // never as unclaimed rows on their edited payment date.
      claims.byIndex.get(idx)?.exDate === undefined,
  );
}

function isCashReconciled(ctx: DayContext): boolean {
  const expected = ctx.unmatchedFeed.reduce(
    (sum, entry) => sum + ctx.shares * entry.item.amount,
    0,
  );
  return isIntervalCashReconciled(
    ctx.transactions,
    new Set(ctx.claims.byIndex.keys()),
    ctx.day.exDate,
    ctx.nextExDate,
    expected,
  );
}

/**
 * Fallback claim matching by persisted original ex-date: handles provider amount
 * revisions and split restatements on date-corrected claims when no exact event
 * key matched. Distinct provider event IDs on both sides are preserved, and
 * multi-payout or multi-claim groups are reported rather than guessed.
 */
function settleRevisedClaim(
  ctx: DayContext,
  isBlocked: boolean,
): DayResolution | null {
  const { day, claims, consumedClaims, unmatchedFeed } = ctx;
  const open = (claims.byExDate.get(day.isoDate) ?? []).filter(
    (idx) => !consumedClaims.has(idx),
  );
  if (open.length === 0) return null;
  const isSingle =
    day.entries.length === 1 && unmatchedFeed.length === 1 && open.length === 1;
  if (isSingle) {
    const claim = defined(claims.byIndex.get(defined(open[0])));
    if (!hasCompetingIds(defined(unmatchedFeed[0]).item, claim.eventKey)) {
      return { kind: "skip", skipped: 1 };
    }
  }
  if (isBlocked) return null;
  if (!holdsShares(ctx.shares)) return skipDay(ctx);
  return ambiguousDay(
    ctx,
    `Imported dividend claim(s) for ${day.isoDate} cannot be matched unambiguously after feed changes`,
  );
}

/** Behind a hold, only payouts that are certainly recorded are settled. */
function settleBlockedDay(ctx: DayContext, hold: Hold): DayResolution {
  const { day, shares, matches } = ctx;
  const isRecorded =
    (day.entries.length === 1 && unclaimedRowsOfDay(ctx).length > 0) ||
    (day.hasDuplicateKeys && isCashReconciled(ctx));
  if (isRecorded || (hold.unreported && !holdsShares(shares))) {
    return skipDay(ctx);
  }
  return {
    kind: "deferred",
    skipped: matches.size,
    blockedByExDate: hold.exDate,
    missing: hold.unreported,
  };
}

/** The historical pre-migration and manual-edit check. */
function settleSinglePayout(ctx: DayContext): DayResolution | null {
  if (unclaimedRowsOfDay(ctx).length > 0) return { kind: "skip", skipped: 1 };
  const latest = ctx.claims.latestUnclaimedDate;
  if (latest && ctx.day.exDate <= latest) {
    return { kind: "historical", skipped: 1 };
  }
  return null;
}

/**
 * Duplicate identities (e.g. equal amounts without distinct event IDs) cannot
 * be imported. The hold lifts once unclaimed dividends within the interval
 * reconcile the expected cash, as separate rows or one combined payout.
 */
function settleDuplicateKeys(ctx: DayContext): DayResolution {
  if (isCashReconciled(ctx)) return skipDay(ctx);
  if (!holdsShares(ctx.reinvestingShares) && isBeforeManualDividend(ctx)) {
    return historicalDay(ctx);
  }
  return ambiguousDay(
    ctx,
    `Multiple same-day payouts on ${ctx.day.isoDate} share the same identity`,
  );
}

/**
 * The canonical amounts whose payouts are all recorded. Null unless every row
 * matches a feed amount and each touched amount group is matched in full.
 */
function matchByAmountGroup(
  rows: readonly DividendLedgerEntry[],
  feed: readonly KeyedFeedEntry[],
): Set<string> | null {
  const feedByAmount = Map.groupBy(feed, (entry) => entry.canonicalAmount);
  const counts = new Map<string, number>();
  for (const { unitPrice } of rows) {
    if (unitPrice === undefined || !Number.isFinite(unitPrice) || unitPrice <= 0) {
      return null;
    }
    const amount = canonicalDividendAmount(unitPrice);
    if (!feedByAmount.has(amount)) return null;
    counts.set(amount, (counts.get(amount) ?? 0) + 1);
  }
  for (const [amount, count] of counts) {
    if (count !== defined(feedByAmount.get(amount)).length) return null;
  }
  return new Set(counts.keys());
}

function settleUnmatchableRows(ctx: DayContext): DayResolution {
  const reinvests = holdsShares(ctx.reinvestingShares);
  if (reinvests && isCashReconciled(ctx)) return skipDay(ctx);
  if (!reinvests && isBeforeManualDividend(ctx)) return historicalDay(ctx);
  return ambiguousDay(
    ctx,
    `Existing same-day dividend rows on ${ctx.day.isoDate} cannot be matched unambiguously`,
  );
}

/** A multi-payout day older than a manual dividend is never imported. */
function settleBeforeManual(
  ctx: DayContext,
  matched: number,
  unrecorded: number,
): DayResolution {
  if (!holdsShares(ctx.reinvestingShares)) {
    return { kind: "historical", skipped: matched + unrecorded };
  }
  if (isCashReconciled(ctx)) return skipDay(ctx);
  return ambiguousDay(
    ctx,
    `Unreconciled same-day dividend payouts on ${ctx.day.isoDate} before a later manual dividend`,
    true,
  );
}

/**
 * Multiple same-day payouts with distinct identities: matches unclaimed stored
 * rows (legacy or manual) by canonical amount group.
 */
function settleDistinctPayouts(ctx: DayContext): DayResolution | Remaining {
  const rows = unclaimedRowsOfDay(ctx);
  let matched = ctx.matches.size;
  let toImport = ctx.unmatchedFeed;
  if (rows.length > 0) {
    const amounts = matchByAmountGroup(rows, ctx.unmatchedFeed);
    if (!amounts) return settleUnmatchableRows(ctx);
    toImport = ctx.unmatchedFeed.filter(
      (entry) => !amounts.has(entry.canonicalAmount),
    );
    matched += ctx.unmatchedFeed.length - toImport.length;
    if (toImport.length === 0) return { kind: "skip", skipped: matched };
  }
  if (isBeforeManualDividend(ctx)) {
    return settleBeforeManual(ctx, matched, toImport.length);
  }
  return { kind: "remaining", matched, toImport };
}

/** Payouts that no recorded dividend accounts for. */
export interface Remaining {
  kind: "remaining";
  /** Payouts of the day that are already recorded. */
  matched: number;
  toImport: readonly KeyedFeedEntry[];
}

function reconcileRows(ctx: DayContext): DayResolution | Remaining {
  const remaining: Remaining = {
    kind: "remaining",
    matched: ctx.matches.size,
    toImport: ctx.unmatchedFeed,
  };
  if (ctx.day.entries.length === 1) {
    return settleSinglePayout(ctx) ?? remaining;
  }
  if (ctx.day.hasDuplicateKeys) return settleDuplicateKeys(ctx);
  return settleDistinctPayouts(ctx);
}

export function reconcileDay(
  ctx: DayContext,
  hold: Hold | null,
): DayResolution | Remaining {
  if (ctx.unmatchedFeed.length === 0) {
    return { kind: "skip", skipped: ctx.matches.size };
  }
  const revised = settleRevisedClaim(ctx, hold !== null);
  if (revised) return revised;
  if (hold) return settleBlockedDay(ctx, hold);
  if (!holdsShares(ctx.shares)) return skipDay(ctx);
  return reconcileRows(ctx);
}
