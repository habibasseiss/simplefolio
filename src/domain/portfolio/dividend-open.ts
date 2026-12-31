/** Dividends still waiting for their reinvestment buy. */
import { defined } from "../required";
import {
  REINVESTMENT_TOLERANCE,
  shareRounding,
  valueOf,
} from "./dividend-ledger";
import type { DividendLedgerEntry } from "./dividend-types";

/** The values the buy of one dividend could have, on its date. */
export type DividendTargets = { date: Date; value: number }[];

function matches(buy: DividendLedgerEntry, target: number, count = 1) {
  return (
    Math.abs(valueOf(buy) - target) <=
    Math.max(
      REINVESTMENT_TOLERANCE * count,
      target * 1e-3,
      shareRounding(buy, target),
    )
  );
}

/** Whether one buy reinvested every open dividend at once. */
function coversAll(open: DividendTargets[], buy: DividendLedgerEntry) {
  return (
    open.length > 1 &&
    defined(open[0]).some((_, kind) =>
      matches(
        buy,
        open.reduce((sum, targets) => sum + defined(targets[kind]).value, 0),
        open.length,
      ),
    )
  );
}

function withoutClosest(open: DividendTargets[], buy: DividendLedgerEntry) {
  const distance = (targets: DividendTargets) =>
    Math.abs(valueOf(buy) - defined(targets[0]).value);
  const closest = open.reduce((best, targets) =>
    distance(targets) < distance(best) ? targets : best,
  );
  return open.filter((targets) => targets !== closest);
}

export function openDividends(initial: DividendTargets[]) {
  let open = initial;
  return {
    size: () => open.length,
    isEmpty: () => open.length === 0,
    targets: () => open.flat(),
    /** Gives a flagged buy its closest dividend, or all of them. */
    take(buy: DividendLedgerEntry) {
      open = coversAll(open, buy) ? [] : withoutClosest(open, buy);
    },
    /** Gives a plain buy only what its value matches. */
    takeMatching(buy: DividendLedgerEntry): boolean {
      const index = open.findIndex((targets) =>
        targets.some(({ value }) => matches(buy, value)),
      );
      if (index !== -1) open = open.filter((_, i) => i !== index);
      else if (coversAll(open, buy)) open = [];
      else return false;
      return true;
    },
  };
}
