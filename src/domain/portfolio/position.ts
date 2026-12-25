import type { RateOf } from "@/domain/money";
import type { LedgerEntry } from "./types";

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

const SAME_DAY_ORDER = { BUY: 0, DIVIDEND: 1, SELL: 2 } as const;

/** Oldest first. Buys precede sells on the same day so cost is always known. */
export function sortLedger<T extends Pick<LedgerEntry, "date" | "type">>(
  entries: readonly T[],
): T[] {
  return [...entries].sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      SAME_DAY_ORDER[a.type] - SAME_DAY_ORDER[b.type],
  );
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
