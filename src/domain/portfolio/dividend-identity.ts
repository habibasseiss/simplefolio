/** Identity of feed payouts and of the rows imported from them. */
import { toIsoDate } from "@/domain/dates";
import type { InstrumentType, ProviderId } from "@/domain/instrument";
import { defined } from "../required";
import type {
  DividendEventImportInput,
  DividendFeedItem,
  DividendLedgerEntry,
} from "./dividend-types";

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

function extractEventKeyExplicitId(eventKey: string): string | undefined {
  const parts = eventKey.split("|");
  const id = parts[5];
  if (parts.length === 6 && parts[0] === "v1" && id?.startsWith("id:")) {
    return id.slice(3);
  }
  return undefined;
}

/** True when both sides name a provider event, so they cannot be swapped. */
export function hasCompetingIds(item: DividendFeedItem, eventKey: string) {
  return Boolean(item.eventId?.trim() && extractEventKeyExplicitId(eventKey));
}

export interface ResolvedClaim {
  eventKey: string;
  exDate?: Date;
}

type ClaimScope = Pick<
  DividendEventImportInput,
  "provider" | "accountId" | "symbol"
>;

function resolveValidClaim(
  tx: DividendLedgerEntry,
  scope: ClaimScope,
): ResolvedClaim | null {
  if (tx.importClaim) {
    const { provider, accountId, symbol, eventKey, exDate } = tx.importClaim;
    const isOwn =
      provider === scope.provider &&
      accountId === scope.accountId &&
      symbol === scope.symbol;
    return isOwn ? { eventKey, exDate } : null;
  }
  if (tx.importEventKey) {
    return { eventKey: tx.importEventKey, exDate: tx.importExDate };
  }
  return null;
}

/** The imported and unclaimed dividend rows of the ledger, by row index. */
export interface ClaimIndex {
  byIndex: ReadonlyMap<number, ResolvedClaim>;
  byKey: ReadonlyMap<string, number[]>;
  byExDate: ReadonlyMap<string, number[]>;
  /**
   * Conservative cutoff per account/symbol: unclaimed (manual/CSV/legacy) rows
   * may be dated on the payment date rather than ex-date. Claimed rows do not
   * move this cutoff so partial failures and deleted imported payouts recover.
   */
  latestUnclaimedDate: Date | undefined;
}

function append<K>(map: Map<K, number[]>, key: K, value: number) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function indexClaims(
  transactions: readonly DividendLedgerEntry[],
  scope: ClaimScope,
): ClaimIndex {
  const byIndex = new Map<number, ResolvedClaim>();
  const byKey = new Map<string, number[]>();
  const byExDate = new Map<string, number[]>();
  let latestUnclaimedDate: Date | undefined;
  transactions.forEach((tx, idx) => {
    if (tx.type !== "DIVIDEND") return;
    const claim = resolveValidClaim(tx, scope);
    if (!claim) {
      if (!latestUnclaimedDate || tx.date > latestUnclaimedDate) {
        latestUnclaimedDate = tx.date;
      }
      return;
    }
    byIndex.set(idx, claim);
    append(byKey, claim.eventKey, idx);
    if (claim.exDate) append(byExDate, toIsoDate(claim.exDate), idx);
  });
  return { byIndex, byKey, byExDate, latestUnclaimedDate };
}

export interface KeyedFeedEntry {
  item: DividendFeedItem;
  eventKey: string;
  canonicalAmount: string;
}

/** The feed's payouts of one ex-date. */
export interface FeedDay {
  isoDate: string;
  exDate: Date;
  entries: readonly KeyedFeedEntry[];
  /** Two payouts share one identity, so neither can be told apart. */
  hasDuplicateKeys: boolean;
}

function toFeedDay(
  isoDate: string,
  entries: readonly [KeyedFeedEntry, ...KeyedFeedEntry[]],
): FeedDay {
  return {
    isoDate,
    exDate: entries[0].item.exDate,
    entries,
    hasDuplicateKeys:
      new Set(entries.map(({ eventKey }) => eventKey)).size !== entries.length,
  };
}

/** Positive payouts grouped by ex-date, oldest first; counts the rest. */
export function groupFeed(input: DividendEventImportInput): {
  days: FeedDay[];
  invalid: number;
} {
  const sorted = [...input.dividends].sort(
    (a, b) => a.exDate.getTime() - b.exDate.getTime(),
  );
  const groups = new Map<string, [KeyedFeedEntry, ...KeyedFeedEntry[]]>();
  let invalid = 0;
  for (const item of sorted) {
    if (!Number.isFinite(item.amount) || item.amount <= 0) {
      invalid++;
      continue;
    }
    const { exDate, amount, eventId } = item;
    const { provider, accountId, instrumentType, symbol } = input;
    const entry: KeyedFeedEntry = {
      item,
      eventKey: buildDividendImportEventKey({
        provider,
        accountId,
        instrumentType,
        symbol,
        exDate,
        amount,
        eventId,
      }),
      canonicalAmount: canonicalDividendAmount(amount),
    };
    const isoDate = toIsoDate(exDate);
    const group = groups.get(isoDate);
    if (group) group.push(entry);
    else groups.set(isoDate, [entry]);
  }
  const days = [...groups].map(([isoDate, entries]) => toFeedDay(isoDate, entries));
  return { days, invalid };
}

/** Payout position within a day -> index of the row imported from it. */
type DayMatches = Map<number, number>;

function matchByKey(
  day: FeedDay,
  claims: ClaimIndex,
  consumed: Set<number>,
): DayMatches {
  const counts = Map.groupBy(day.entries, ({ eventKey }) => eventKey);
  const matches: DayMatches = new Map();
  day.entries.forEach(({ eventKey }, position) => {
    if (counts.get(eventKey)?.length !== 1) return;
    const txIdx = claims.byKey.get(eventKey)?.find((idx) => !consumed.has(idx));
    if (txIdx === undefined) return;
    consumed.add(txIdx);
    matches.set(position, txIdx);
  });
  return matches;
}

/**
 * Assigns claimed rows whose key no longer matches to payouts of the same
 * amount, e.g. after the user corrected a revised amount. All of them must fit,
 * otherwise none is assigned.
 */
function matchByAmount(
  day: FeedDay,
  claimRows: readonly number[],
  matches: DayMatches,
  transactions: readonly DividendLedgerEntry[],
  claims: ClaimIndex,
): DayMatches {
  const assigned: DayMatches = new Map();
  for (const txIdx of claimRows) {
    const { unitPrice } = defined(transactions[txIdx]);
    const { eventKey } = defined(claims.byIndex.get(txIdx));
    if (unitPrice === undefined || !(unitPrice > 0)) return new Map();
    const amount = canonicalDividendAmount(unitPrice);
    const position = day.entries.findIndex(
      (entry, idx) =>
        !matches.has(idx) &&
        !assigned.has(idx) &&
        entry.canonicalAmount === amount &&
        !hasCompetingIds(entry.item, eventKey),
    );
    if (position === -1) return new Map();
    assigned.set(position, txIdx);
  }
  return assigned;
}

/**
 * Matches stored import claims across the whole account ledger, before any date
 * is planned, so that date-corrected claimed rows match their original ex-date
 * and never masquerade as unmatched rows on their edited date.
 */
export function matchClaims(
  days: readonly FeedDay[],
  claims: ClaimIndex,
  transactions: readonly DividendLedgerEntry[],
): { matchesByDay: Map<string, DayMatches>; consumed: Set<number> } {
  const matchesByDay = new Map<string, DayMatches>();
  const consumed = new Set<number>();
  for (const day of days) {
    const matches = matchByKey(day, claims, consumed);
    if (day.entries.length > 1) {
      const open = (claims.byExDate.get(day.isoDate) ?? []).filter(
        (idx) => !consumed.has(idx),
      );
      const byAmount = matchByAmount(day, open, matches, transactions, claims);
      for (const [position, txIdx] of byAmount) {
        matches.set(position, txIdx);
        consumed.add(txIdx);
      }
    }
    matchesByDay.set(day.isoDate, matches);
  }
  return { matchesByDay, consumed };
}
