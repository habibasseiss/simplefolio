/**
 * Decides whether the payouts still to import are reinvested, from the DRIP
 * buys already recorded for their ex-date.
 */
import { toIsoDate } from "@/domain/dates";
import { defined } from "../required";
import {
  explainedBy,
  findUnnamedOrphan,
  isDripBuy,
  namedExDate,
} from "./dividend-ledger";
import type {
  DayContext,
  DayResolution,
  Remaining,
} from "./dividend-reconcile";
import type { DividendLedgerEntry } from "./dividend-types";

export interface DripContext extends DayContext {
  /** Recorded rows plus the reinvestments planned so far. */
  ledger: readonly DividendLedgerEntry[];
  /** Unnamed DRIP buys already attributed to an earlier recorded dividend. */
  accountedDrips: ReadonlySet<DividendLedgerEntry>;
  nraTax: number | null;
}

/** Unattributed DRIP buys dated `date` that may reinvest this ex-date. */
function dripBuysOn(ctx: DripContext, date: string) {
  const { isoDate } = ctx.day;
  return ctx.ledger.filter(
    (tx) =>
      isDripBuy(tx) &&
      !ctx.accountedDrips.has(tx) &&
      toIsoDate(tx.date) === date &&
      (namedExDate(tx) ?? isoDate) === isoDate,
  );
}

/** The dates that matched dividends of this ex-date were moved to. */
function movedDates({ transactions, matches, day }: DripContext): string[] {
  return [...matches.values()]
    .map((txIdx) => toIsoDate(defined(transactions[txIdx]).date))
    .filter((movedTo) => movedTo !== day.isoDate);
}

/**
 * A moved dividend takes its buy along. Which one that is cannot be told when
 * an unnamed buy and another one share the date it moved to.
 */
function sharesMovedDate(ctx: DripContext): boolean {
  const { transactions, claims, day } = ctx;
  return movedDates(ctx).some((movedTo) => {
    const buys = dripBuysOn(ctx, movedTo);
    // Another ex-date's dividend moved here already owns its own buy.
    const recorded = transactions.filter(
      (tx, idx) =>
        tx.type === "DIVIDEND" &&
        toIsoDate(tx.date) === movedTo &&
        toIsoDate(claims.byIndex.get(idx)?.exDate ?? day.exDate) === day.isoDate,
    );
    return buys.length > recorded.length && buys.some((tx) => !namedExDate(tx));
  });
}

/** Buys that moved together with an already matched dividend. */
function movedWithDividends(ctx: DripContext): Set<DividendLedgerEntry> {
  const { isoDate } = ctx.day;
  const moved = new Set<DividendLedgerEntry>();
  for (const movedTo of movedDates(ctx)) {
    const buy = ctx.ledger.find(
      (tx) =>
        isDripBuy(tx) &&
        !moved.has(tx) &&
        toIsoDate(tx.date) === movedTo &&
        (namedExDate(tx) ?? isoDate) === isoDate,
    );
    if (buy) moved.add(buy);
  }
  return moved;
}

/**
 * Buys known to reinvest this ex-date, wherever they or their dividends now
 * sit. Each recorded payout owns one; only the surplus lacks a dividend.
 */
function findKnownDrips(ctx: DripContext) {
  const onDay = dripBuysOn(ctx, ctx.day.isoDate);
  const moved = movedWithDividends(ctx);
  const named = ctx.ledger.filter(
    (tx) => isDripBuy(tx) && namedExDate(tx) === ctx.day.isoDate,
  );
  return {
    onDay: onDay.length,
    moved: moved.size,
    all: new Set([...onDay, ...moved, ...named]),
  };
}

type KnownDrips = ReturnType<typeof findKnownDrips>;

/** A buy of this date may be that of a recorded payout or of a new one. */
function isSameDayUnclear(
  ctx: DripContext,
  drips: KnownDrips,
  matched: number,
): boolean {
  return (
    sharesMovedDate(ctx) ||
    (ctx.day.entries.length > 1 &&
      drips.onDay > 0 &&
      drips.onDay + drips.moved > matched)
  );
}

/**
 * Extra buys worth no more than the recorded payouts are likely parts of their
 * reinvestments, not that of a payout without a dividend.
 */
function areSplitBuys(
  ctx: DripContext,
  drips: KnownDrips,
  { matched, toImport }: Remaining,
): boolean {
  const recordedCash =
    ctx.reinvestingShares *
    (1 - (ctx.nraTax ?? 0)) *
    ctx.day.entries
      .filter((entry) => !toImport.includes(entry))
      .reduce((sum, entry) => sum + entry.item.amount, 0);
  return (
    matched > 0 &&
    drips.all.size - matched > 0 &&
    explainedBy(drips.all, recordedCash)
  );
}

/** Why the buys of a reinvesting position cannot be assigned, if they cannot. */
function findUnassignable(
  ctx: DripContext,
  drips: KnownDrips,
  remaining: Remaining,
): DayResolution | null {
  const { matched, toImport } = remaining;
  const { isoDate, exDate } = ctx.day;
  const skipped = matched;
  if (isSameDayUnclear(ctx, drips, matched)) {
    const reason = `Existing same-day DRIP buy on ${isoDate} cannot be matched unambiguously`;
    return { kind: "ambiguous", skipped, reason, blocks: true };
  }
  const surplus = drips.all.size - matched;
  const unnamed =
    surplus <= 0
      ? findUnnamedOrphan(ctx.transactions, exDate, ctx.nextExDate, ctx.accountedDrips)
      : undefined;
  if (unnamed) return { kind: "orphaned", skipped, date: unnamed.date };
  const isOwnerUnclear =
    areSplitBuys(ctx, drips, remaining) ||
    (surplus > 0 && surplus < toImport.length);
  if (!isOwnerUnclear) return null;
  const reason = `A DRIP buy of ${isoDate} cannot be assigned to one payout`;
  return { kind: "ambiguous", skipped, reason, blocks: true };
}

export function resolveReinvestment(
  ctx: DripContext,
  remaining: Remaining,
): DayResolution {
  const { matched: skipped, toImport } = remaining;
  if (!(ctx.reinvestingShares > 0)) {
    return { kind: "import", skipped, toImport, reinvest: false };
  }
  const drips = findKnownDrips(ctx);
  return (
    findUnassignable(ctx, drips, remaining) ?? {
      kind: "import",
      skipped,
      toImport,
      reinvest: drips.all.size - skipped <= 0,
    }
  );
}
