import type { InstrumentType, ProviderId } from "@/domain/instrument";
import type { TransactionType } from "@/domain/transaction/transaction.types";

export interface DividendImportClaim {
  eventKey: string;
  provider: ProviderId;
  accountId: string;
  symbol: string;
  exDate: Date;
}

export interface DividendLedgerEntry {
  type: TransactionType;
  date: Date;
  quantity: number;
  unitPrice?: number;
  reinvestDividends: boolean;
  isDrip: boolean;
  nraTax?: number | null;
  notes?: string | null;
  /** Internal import event key if this row was created by dividend sync. */
  importEventKey?: string;
  /** Persisted original ex-date from the dividend import claim, if any. */
  importExDate?: Date;
  /** Full persisted dividend import claim metadata, scoped by provider/account/symbol. */
  importClaim?: DividendImportClaim;
}

export interface DividendFeedItem {
  exDate: Date;
  amount: number;
  eventId?: string;
}

export interface PlannedTransaction {
  type: "DIVIDEND" | "BUY";
  isDrip: boolean;
  date: Date;
  quantity: number;
  unitPrice: number;
  nraTax: number | null;
  notes: string;
}

export interface PlannedDividendEvent {
  eventKey: string;
  dividend: PlannedTransaction;
  reinvestment: PlannedTransaction | null;
}

export interface AmbiguousDividendDate {
  exDate: Date;
  reason: string;
  /** Per-share amounts the provider currently lists on this date. */
  amounts: number[];
}

export interface DeferredDividendDate {
  exDate: Date;
  blockedByExDate: Date;
  reason: string;
}

/** Recorded dividends of one ex-date that are only partly reinvested. */
export interface MissingReinvestment {
  exDate: Date;
  /** Dividends expecting a reinvestment buy, and how many have one. */
  recorded: number;
  covered: number;
  /** Net value expected for the first dividend without one. */
  expected: number;
  /** A nearby buy that may be it, but whose value does not match. */
  candidate?: { date: Date; value: number };
  /** A flagged buy that may be it, or that of the later payout on `exDate`. */
  laterBuy?: { date: Date; exDate: Date };
}

export interface DividendEventPlan {
  events: PlannedDividendEvent[];
  skipped: number;
  missingPriceDates: Date[];
  ambiguousDates: AmbiguousDividendDate[];
  deferredDates: DeferredDividendDate[];
  skippedHistoricalDates: Date[];
  /** Partly recorded reinvestments that hold back later payouts. */
  missingReinvestments: MissingReinvestment[];
  /** Ex-dates recorded without any reinvestment buy, taken as cash. */
  unreinvestedDates: Date[];
  /** Dates of DRIP buys that no dividend accounts for. */
  orphanedReinvestmentDates: Date[];
}

export interface DividendEventImportInput {
  /** Transactions of one account and one symbol, in any order. */
  transactions: readonly DividendLedgerEntry[];
  dividends: readonly DividendFeedItem[];
  /** Latest close dated between `from` and `until`, both inclusive. */
  findPrice: (from: Date, until: Date) => number | undefined;
  nraTax: number | null;
  provider: ProviderId;
  accountId: string;
  instrumentType: InstrumentType;
  symbol: string;
}
