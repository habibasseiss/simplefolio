/** Plans the import of a provider's dividends into one account's ledger. */
import { addDays, toIsoDate } from "@/domain/dates";
import { defined } from "../required";
import { resolveReinvestment } from "./dividend-drips";
import {
  groupFeed,
  indexClaims,
  matchClaims,
  type FeedDay,
  type KeyedFeedEntry,
} from "./dividend-identity";
import { isReinvesting, sumShares } from "./dividend-ledger";
import {
  reconcileDay,
  type DayContext,
  type DayResolution,
  type Hold,
  type PlanContext,
} from "./dividend-reconcile";
import { checkReinvestment } from "./dividend-reinvestment";
import type {
  DividendEventImportInput,
  DividendEventPlan,
  DividendLedgerEntry,
  PlannedTransaction,
} from "./dividend-types";

export {
  buildDividendImportEventKey,
  canonicalDividendAmount,
} from "./dividend-identity";
export { NO_DRIP_MARKER } from "./dividend-reinvestment";
export type * from "./dividend-types";

/** Prices are weekly, so the close that follows the ex-date can be 8 days away. */
const PRICE_WINDOW_DAYS = 8;
/** Older closes mean the price sync is behind, so they are not used. */
const MAX_PRICE_AGE_DAYS = 14;

interface PlanState extends PlanContext {
  input: DividendEventImportInput;
  days: readonly FeedDay[];
  matchesByDay: ReadonlyMap<string, ReadonlyMap<number, number>>;
  plan: DividendEventPlan;
  /** Planned reinvestments join the ledger so that later dividends compound. */
  ledger: DividendLedgerEntry[];
  /** Set when later share counts cannot be trusted. */
  hold: Hold | null;
  /** Cash-only dates, reported once a later payout is planned on top of them. */
  unreportedCash: Date[];
  accountedDrips: Set<DividendLedgerEntry>;
}

function emptyPlan(): DividendEventPlan {
  return {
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
}

function initialState(input: DividendEventImportInput): PlanState {
  const { transactions } = input;
  const claims = indexClaims(transactions, input);
  const { days, invalid } = groupFeed(input);
  const { matchesByDay, consumed } = matchClaims(days, claims, transactions);
  return {
    input,
    transactions,
    claims,
    consumedClaims: consumed,
    days,
    matchesByDay,
    plan: { ...emptyPlan(), skipped: invalid },
    ledger: [...transactions],
    hold: null,
    unreportedCash: [],
    accountedDrips: new Set(),
  };
}

/** Holds later payouts back if the previous date is only partly reinvested. */
function checkPreviousDay(state: PlanState, dayIdx: number) {
  const previous = state.days[dayIdx - 1];
  if (state.hold || !previous) return;
  const check = checkReinvestment({
    transactions: state.transactions,
    claimedByIndex: state.claims.byIndex,
    exDates: state.days.map(({ exDate }) => exDate),
    payoutCounts: state.days.map(({ entries }) => entries.length),
    payout: dayIdx - 1,
    nraTax: state.input.nraTax,
  });
  check.drips.forEach((tx) => state.accountedDrips.add(tx));
  if (check.cashOnly) state.unreportedCash.push(previous.exDate);
  if (check.missing) {
    state.hold = { exDate: check.missing.exDate, unreported: check.missing };
  }
}

function dayContext(state: PlanState, dayIdx: number): DayContext {
  const day = defined(state.days[dayIdx]);
  const heldBefore = state.ledger.filter((tx) => tx.date < day.exDate);
  const shares = sumShares(heldBefore);
  const matches = state.matchesByDay.get(day.isoDate) ?? new Map<number, number>();
  return {
    transactions: state.transactions,
    claims: state.claims,
    consumedClaims: state.consumedClaims,
    day,
    nextExDate: state.days[dayIdx + 1]?.exDate,
    shares,
    reinvestingShares: Math.min(
      shares,
      sumShares(heldBefore.filter(isReinvesting)),
    ),
    matches,
    unmatchedFeed: day.entries.filter((_, idx) => !matches.has(idx)),
  };
}

function resolveDay(state: PlanState, ctx: DayContext): DayResolution {
  const resolution = reconcileDay(ctx, state.hold);
  if (resolution.kind !== "remaining") return resolution;
  const { ledger, accountedDrips, input } = state;
  return resolveReinvestment(
    { ...ctx, ledger, accountedDrips, nraTax: input.nraTax },
    resolution,
  );
}

function plannedReinvestment(
  ctx: DayContext,
  { item }: KeyedFeedEntry,
  { findPrice, nraTax }: DividendEventImportInput,
): PlannedTransaction | null {
  const price = findPrice(
    addDays(item.exDate, -MAX_PRICE_AGE_DAYS),
    addDays(item.exDate, PRICE_WINDOW_DAYS),
  );
  if (!price || price <= 0) return null;
  return {
    type: "BUY",
    isDrip: true,
    date: item.exDate,
    quantity:
      (ctx.reinvestingShares * item.amount * (1 - (nraTax ?? 0))) / price,
    unitPrice: price,
    nraTax,
    notes: `DRIP auto-buy. Ex-date: ${ctx.day.isoDate}`,
  };
}

function planEvent(
  state: PlanState,
  ctx: DayContext,
  entry: KeyedFeedEntry,
  reinvest: boolean,
) {
  const { item, eventKey } = entry;
  const dividend: PlannedTransaction = {
    type: "DIVIDEND",
    isDrip: false,
    date: item.exDate,
    quantity: ctx.shares,
    unitPrice: item.amount,
    nraTax: state.input.nraTax,
    notes: `Auto-imported dividend. Ex-date: ${ctx.day.isoDate}`,
  };
  let reinvestment: PlannedTransaction | null = null;
  if (reinvest) {
    reinvestment = plannedReinvestment(ctx, entry, state.input);
    // A dividend without its buy would never get one.
    if (!reinvestment) {
      state.plan.missingPriceDates.push(item.exDate);
      return;
    }
    state.ledger.push({ ...reinvestment, reinvestDividends: false });
  }
  state.plan.events.push({ eventKey, dividend, reinvestment });
  state.plan.unreinvestedDates.push(...state.unreportedCash.splice(0));
}

function reportDeferred(
  state: PlanState,
  { day }: DayContext,
  { blockedByExDate, missing }: Extract<DayResolution, { kind: "deferred" }>,
) {
  const { plan } = state;
  if (missing && plan.missingReinvestments.length === 0) {
    plan.missingReinvestments.push(missing);
  }
  plan.deferredDates.push({
    exDate: day.exDate,
    blockedByExDate,
    reason: `Deferred payout on ${day.isoDate} because an unresolved DRIP on ${toIsoDate(blockedByExDate)} affects share count`,
  });
}

function applyResolution(
  state: PlanState,
  ctx: DayContext,
  resolution: DayResolution,
) {
  const { plan } = state;
  const { exDate, entries } = ctx.day;
  const hold = () => {
    state.hold = { exDate, unreported: null };
  };
  plan.skipped += resolution.skipped;
  switch (resolution.kind) {
    case "skip":
      return;
    case "historical":
      plan.skippedHistoricalDates.push(exDate);
      return;
    case "ambiguous":
      plan.ambiguousDates.push({
        exDate,
        amounts: entries.map((entry) => entry.item.amount),
        reason: resolution.reason,
      });
      if (resolution.blocks) hold();
      return;
    case "orphaned":
      plan.orphanedReinvestmentDates.push(resolution.date);
      hold();
      return;
    case "deferred":
      reportDeferred(state, ctx, resolution);
      return;
    case "import":
      [...resolution.toImport]
        .sort((a, b) => a.eventKey.localeCompare(b.eventKey))
        .forEach((entry) => planEvent(state, ctx, entry, resolution.reinvest));
  }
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
export function planDividendImportEvents(
  input: DividendEventImportInput,
): DividendEventPlan {
  const state = initialState(input);
  state.days.forEach((_, dayIdx) => {
    checkPreviousDay(state, dayIdx);
    const ctx = dayContext(state, dayIdx);
    applyResolution(state, ctx, resolveDay(state, ctx));
  });
  return state.plan;
}
