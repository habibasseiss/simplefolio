import type { ProviderId } from "@/domain/instrument";
import type { PricePoint } from "@/domain/portfolio/types";

export interface Quote {
  price: number;
  change: number;
  changePercent: number;
  currency: string;
  /** ISO date (YYYY-MM-DD) */
  tradingDay: string;
}

export interface Dividend {
  exDate: Date;
  /** Gross amount per share */
  amount: number;
  /** Optional provider-assigned stable payout identifier. */
  eventId?: string;
}

export interface SymbolMatch {
  ticker: string;
  name: string | null;
  exchange: string | null;
}

/**
 * A source of weekly closing prices. Implementations only fetch and transform:
 * they never touch the database, and they throw when the source fails so that
 * callers can tell an outage from an empty result.
 */
export interface PriceProvider {
  readonly id: ProviderId;
  readonly label: string;
  /** Weekly prices from `from` until today, oldest first. */
  fetchPrices(ticker: string, from: Date): Promise<PricePoint[]>;
  /** Optional non-fatal freshness warning (e.g. stale Tesouro release). */
  getFreshnessWarning?(): Promise<string | null>;
}
