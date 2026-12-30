/**
 * Client for Tesouro Direto bond quotes backed by private R2 immutable releases.
 * Preserves the legacy `fetchTesouroBonds` contract and response types.
 */

import type { TesouroMissingBond } from "./manifest";
import {
  getTesouroStatus,
  queryTesouroBonds,
  type TesouroDatasetStatus,
} from "./storage";

export type { TesouroMissingBond };

export interface TesouroBond {
  id: string;
  /** Human-readable title name, e.g. "Tesouro Selic 2029" */
  type: string;
  /** ISO date string, e.g. "2029-03-01" */
  maturityDate: string;
  /** ISO date string of the quote, e.g. "2025-12-02" */
  baseDate: string;
  /** Purchase yield rate (% a.a.) */
  taxaCompra: number;
  /** Purchase unit price (PU) in BRL */
  puCompra: number;
  /** Base unit price (PU) in BRL */
  puBase: number;
  /** Redemption yield rate (% a.a.), present for venda / unfiltered queries */
  taxaVenda?: number;
  /** Redemption unit price (PU) in BRL, present for venda / unfiltered queries */
  puVenda?: number;
}

export interface TesouroBondQuoteMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  source: string;
  fileDate: string;
  /** Explicit release freshness status ("current" | "partial" | "stale"). */
  status?: "current" | "partial" | "stale";
  /** True when the active R2 release lags the expected Brazilian business day. */
  stale?: boolean;
  /** Human-readable explanation when `stale` is true. */
  staleReason?: string;
  /** True when expected unmatured bonds are missing latest-day quotes. */
  incomplete?: boolean;
  /** Count of expected unmatured bonds missing latest-day quotes. */
  missingCurrentCount?: number;
  /** Expected unmatured bonds missing latest-day quotes. */
  missingCurrentBonds?: TesouroMissingBond[];
  /** Combined human-readable staleness and/or missing-quote warning. */
  warning?: string;
  /** Immutable R2 release identifier serving this query. */
  versionId?: string;
  /** ISO UTC publication timestamp of the active release. */
  publishedAt?: string;
}

export interface TesouroBondQuotesResponse {
  meta: TesouroBondQuoteMeta;
  data: TesouroBond[];
}

export interface FetchTesouroBondsParams {
  /** "compra" | "venda" — defaults to "compra" when omitted by callers */
  type?: "compra" | "venda";
  /** Filter by bond name (case-insensitive partial match) */
  title?: string;
  /** Filter by specific date (YYYY-MM-DD) */
  date?: string;
  /** Only return records on or after this date (YYYY-MM-DD) */
  fromDate?: string;
  page?: number;
  limit?: number;
  sort?: string;
  /** When true, queries full historical quotes instead of only the latest date */
  history?: boolean;
}

/**
 * Fetches a paginated list of bond quotes from the private R2 Tesouro release.
 * Throws when R2 storage, active manifest, or referenced objects are unavailable.
 * Returns an empty list only when a valid release genuinely has no matches.
 */
export async function fetchTesouroBonds(
  params: FetchTesouroBondsParams = {},
): Promise<TesouroBondQuotesResponse> {
  return queryTesouroBonds(params);
}

/** Returns dataset freshness status from a single manifest read. */
export async function getTesouroFreshness(
  now?: Date,
): Promise<TesouroDatasetStatus> {
  return getTesouroStatus(now);
}
