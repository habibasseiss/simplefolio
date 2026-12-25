import type { Instrument } from "@/domain/instrument";
import type { RateOf } from "@/domain/money";
import {
  averageCost,
  type Position,
  ZERO_POSITION_EPSILON,
} from "./position";
import type { PricePoint } from "./types";

/** An open position valued at its latest close, in the target currency. */
export interface Holding extends Instrument {
  name: string | null;
  shares: number;
  cost: number;
  averageCost: number;
  /** Null when no price has been synced yet. */
  price: number | null;
  value: number | null;
  pnl: number | null;
  pnlPct: number | null;
}

/** Values every open position and sorts by value, largest first. */
export function buildHoldings(
  instruments: readonly (Instrument & { name: string | null })[],
  positions: ReadonlyMap<string, Position>,
  pricesBySymbol: ReadonlyMap<string, readonly PricePoint[]>,
  rateOf: RateOf,
): Holding[] {
  const holdings: Holding[] = [];

  for (const instrument of instruments) {
    const position = positions.get(instrument.symbol);
    if (!position || position.shares < ZERO_POSITION_EPSILON) continue;

    const latest = pricesBySymbol.get(instrument.symbol)?.at(-1);
    const price = latest ? latest.close * rateOf(latest.currency) : null;
    const value = price === null ? null : position.shares * price;
    const pnl = value === null ? null : value - position.cost;

    holdings.push({
      ...instrument,
      shares: position.shares,
      cost: position.cost,
      averageCost: averageCost(position),
      price,
      value,
      pnl,
      pnlPct:
        pnl !== null && position.cost > 0 ? (pnl / position.cost) * 100 : null,
    });
  }

  return holdings.sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
}

/**
 * Total value and cost of the holdings that have a price. Counting the cost of
 * an unpriced holding without its value would show a loss that is not real.
 */
export function sumHoldings(holdings: readonly Holding[]): {
  value: number;
  cost: number;
} {
  let value = 0;
  let cost = 0;
  for (const holding of holdings) {
    if (holding.value === null) continue;
    value += holding.value;
    cost += holding.cost;
  }
  return { value, cost };
}

/** Separates instruments still held from those fully sold. */
export function splitByPosition<T extends { quantity: number }>(
  instruments: readonly T[],
): { active: T[]; zeroed: T[] } {
  const { active = [], zeroed = [] } = Object.groupBy(
    instruments,
    ({ quantity }) =>
      Math.abs(quantity) < ZERO_POSITION_EPSILON ? "zeroed" : "active",
  );
  return { active, zeroed };
}
