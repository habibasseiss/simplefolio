import type { RateOf } from "@/domain/money";
import type { LedgerEntry } from "./types";
import { defined } from "@/domain/required";

/** Holdings smaller than this are floating-point residue, not a position. */
export const ZERO_POSITION_EPSILON = 0.000001;

export interface Position {
  shares: number;
  /** Average-cost basis of the shares still held, fees included. */
  cost: number;
}

export function emptyPosition(): Position {
  return { shares: 0, cost: 0 };
}

export function averageCost(position: Position): number {
  return position.shares > 0 ? position.cost / position.shares : 0;
}

/**
 * Applies one transaction to `position` in place and returns the cost basis
 * released by a sale (0 for anything else). Dividends do not change a position.
 */
export function applyTrade(
  position: Position,
  entry: Pick<LedgerEntry, "type" | "quantity" | "unitPrice" | "fee">,
  rate: number,
): number {
  if (entry.type === "BUY") {
    position.shares += entry.quantity;
    position.cost += (entry.quantity * entry.unitPrice + entry.fee) * rate;
    return 0;
  }
  if (entry.type !== "SELL") return 0;

  const released = entry.quantity * averageCost(position);
  position.shares -= entry.quantity;
  position.cost -= released;
  if (Math.abs(position.shares) < ZERO_POSITION_EPSILON) {
    position.shares = 0;
    position.cost = 0;
  }
  return released;
}

const TIE_ORDER = { BUY: 0, DIVIDEND: 1, SELL: 2 } as const;

/**
 * Breaks identical `(date, createdAt)` ties using the ascending recorded-order
 * rank when present. Unranked entries return 0 so callers without a rank fall
 * back to `TIE_ORDER` and stable input order.
 */
function compareLedgerSequence(a: LedgerEntry, b: LedgerEntry): number {
  const rankA = a.sequence;
  const rankB = b.sequence;
  if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
  if (rankA !== undefined) return -1;
  if (rankB !== undefined) return 1;
  return 0;
}

/**
 * Oldest first. Trades carry no time of day, so same-day trades keep the order
 * in which they were recorded (by `createdAt`, then ascending `sequence`
 * when present, falling back to `TIE_ORDER` for unranked rows), which affects
 * average cost and taxable gains. The exception is a sale larger than the
 * shares held: that day's purchases must have come first.
 */
export function sortLedger<T extends LedgerEntry>(entries: readonly T[]): T[] {
  const pending = [...entries].sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
      compareLedgerSequence(a, b) ||
      TIE_ORDER[a.type] - TIE_ORDER[b.type],
  );
  const held = new Map<string, number>();

  for (let i = 0; i < pending.length; i++) {
    let entry = defined(pending[i]);
    const shares = held.get(entry.symbol) ?? 0;
    if (
      entry.type === "SELL" &&
      entry.quantity > shares + ZERO_POSITION_EPSILON
    ) {
      const buyIndex = findSameDayBuy(pending, i);
      if (buyIndex !== -1) {
        // The sale moves back one place and is checked again next.
        pending.splice(i, 0, ...pending.splice(buyIndex, 1));
        entry = defined(pending[i]);
      }
    }
    if (entry.type !== "DIVIDEND") {
      const change = entry.type === "BUY" ? entry.quantity : -entry.quantity;
      held.set(entry.symbol, shares + change);
    }
  }
  return pending;
}

/** Index of the next purchase of the same symbol on the same day, or -1. */
function findSameDayBuy(entries: readonly LedgerEntry[], from: number): number {
  const { symbol, date } = defined(entries[from]);
  for (let i = from + 1; i < entries.length; i++) {
    const entry = defined(entries[i]);
    if (entry.date.getTime() !== date.getTime()) return -1;
    if (entry.symbol === symbol && entry.type === "BUY") return i;
  }
  return -1;
}

/** Final position per symbol, with cost converted through `rateOf`. */
export function buildPositions(
  entries: readonly LedgerEntry[],
  rateOf: RateOf,
): Map<string, Position> {
  const positions = new Map<string, Position>();
  for (const entry of sortLedger(entries)) {
    if (entry.type === "DIVIDEND") continue;
    let position = positions.get(entry.symbol);
    if (!position) {
      position = emptyPosition();
      positions.set(entry.symbol, position);
    }
    applyTrade(position, entry, rateOf(entry.account.currency));
  }
  return positions;
}
