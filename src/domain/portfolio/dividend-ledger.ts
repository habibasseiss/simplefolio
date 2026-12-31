/** Questions about the rows of one account and symbol. */
import { toIsoDate } from "@/domain/dates";
import type { DividendLedgerEntry } from "./dividend-types";

/** Brokers round a reinvestment to the cent. */
export const REINVESTMENT_TOLERANCE = 0.01;
/** Tolerance for reconciling recorded manual dividend cash against feed cash. */
const CASH_MATCH_EPSILON = 1e-6;
/** Names the payout in the notes of a buy created by dividend sync. */
const EX_DATE_NOTE = /Ex-date: (\d{4}-\d{2}-\d{2})/;

export function isDripBuy(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && tx.isDrip;
}

export function isReinvesting(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && (tx.reinvestDividends || tx.isDrip);
}

export function valueOf(tx: DividendLedgerEntry): number {
  return tx.quantity * (tx.unitPrice ?? 0);
}

/** Oldest first, so that results do not depend on the order of the rows. */
export function sortByDate(transactions: readonly DividendLedgerEntry[]) {
  return [...transactions].sort(
    (a, b) => a.date.getTime() - b.date.getTime() || valueOf(a) - valueOf(b),
  );
}

/** The ex-date a synced DRIP buy names in its notes. */
export function namedExDate(tx: DividendLedgerEntry): string | undefined {
  return tx.notes?.match(EX_DATE_NOTE)?.[1];
}

/**
 * How far rounding a fractional quantity can move a buy's value, capped so it
 * stays close to `target`. Whole quantities get no allowance. One decimal is
 * read as three, since storage drops trailing zeros (0.200 is kept as 0.2).
 */
export function shareRounding(
  buy: DividendLedgerEntry,
  target: number,
): number {
  const decimals = String(buy.quantity).split(".")[1]?.length ?? 0;
  if (decimals === 0) return 0;
  const precision = decimals === 1 ? 3 : decimals;
  return Math.min((buy.unitPrice ?? 0) * 10 ** -precision, target * 0.02);
}

/**
 * Whether the DRIP buys of one day add up to what its recorded payouts paid, as
 * when one reinvestment was split by hand.
 */
export function explainedBy(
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

/** A DRIP buy after the ex-date that names no payout and has no dividend. */
export function findUnnamedOrphan(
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

function hasPositiveCash(
  tx: DividendLedgerEntry,
): tx is DividendLedgerEntry & { unitPrice: number } {
  return (
    tx.unitPrice !== undefined &&
    Number.isFinite(tx.unitPrice) &&
    tx.unitPrice > 0 &&
    Number.isFinite(tx.quantity) &&
    tx.quantity > 0
  );
}

/**
 * Whether the unclaimed dividends dated within `[exDate, nextExDate)` add up to
 * the cash the feed expects.
 */
export function isIntervalCashReconciled(
  transactions: readonly DividendLedgerEntry[],
  claimedIndices: ReadonlySet<number>,
  exDate: Date,
  nextExDate: Date | undefined,
  expectedCash: number,
): boolean {
  if (!Number.isFinite(expectedCash) || expectedCash <= 0) return false;
  const rows = transactions.filter(
    (tx, idx) =>
      !claimedIndices.has(idx) &&
      tx.type === "DIVIDEND" &&
      tx.date >= exDate &&
      !(nextExDate && tx.date >= nextExDate),
  );
  if (rows.length === 0 || !rows.every(hasPositiveCash)) return false;
  const recordedCash = rows.reduce((sum, tx) => sum + tx.quantity * tx.unitPrice, 0);
  const tolerance = Math.max(CASH_MATCH_EPSILON, expectedCash * 1e-6);
  return Math.abs(recordedCash - expectedCash) <= tolerance;
}

/** Buys minus sells. */
export function sumShares(
  transactions: readonly DividendLedgerEntry[],
): number {
  return transactions.reduce((total, { type, quantity }) => {
    if (type === "BUY") return total + quantity;
    if (type === "SELL") return total - quantity;
    return total;
  }, 0);
}
