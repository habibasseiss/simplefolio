import type { TransactionType } from "@/domain/transaction/transaction.types";

/** The transaction fields portfolio calculations need; database rows satisfy it. */
export interface LedgerEntry {
  symbol: string;
  type: TransactionType;
  date: Date;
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
