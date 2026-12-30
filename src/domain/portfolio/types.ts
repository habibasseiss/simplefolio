import type { TransactionType } from "@/domain/transaction/transaction.types";

/**
 * Internal monotonic recorded-order rank attached by repositories that track
 * an explicit tie-breaker (such as D1's `transactions.sequence`).
 *
 * Symbol-keyed and enumerable so it survives shallow object spreads (`{ ...tx }`)
 * inside internal calculations while remaining hidden from `Object.keys`,
 * `for...in`, `JSON.stringify`, and CSV serialization.
 *
 * Registered globally so copies of this module, such as the parity capture's
 * isolated imports, read the rank the repositories attached.
 */
export const LEDGER_SEQUENCE: unique symbol = Symbol.for(
  "simplefolio.ledgerSequence",
);

/** Returns a shallow copy of `entry` tagged with an ascending recorded-order rank. */
export function withLedgerSequence<T extends object>(
  entry: T,
  sequence: number,
): T {
  return { ...entry, [LEDGER_SEQUENCE]: sequence };
}

/** The transaction fields portfolio calculations need; database rows satisfy it. */
export interface LedgerEntry {
  symbol: string;
  type: TransactionType;
  /** Midnight UTC */
  date: Date;
  /** When it was recorded; orders trades made on the same day. */
  createdAt?: Date;
  /**
   * Optional ascending recorded-order rank used by `sortLedger` to break
   * identical `(date, createdAt)` ties before falling back to transaction type.
   */
  readonly [LEDGER_SEQUENCE]?: number;
  quantity: number;
  unitPrice: number;
  fee: number;
  nraTax?: number | null;
  account: { currency: string };
}

/** A price observation. Series are always sorted by ascending date. */
export interface PricePoint {
  date: Date;
  close: number;
  currency: string;
}
