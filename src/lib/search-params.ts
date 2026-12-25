/** Parsing of the URL filters shared by the transaction listings. */

import { toIsoDate } from "@/domain/dates";
import type { InstrumentType } from "@/domain/instrument";
import {
  TRANSACTION_TYPES,
  type TransactionType,
} from "@/domain/transaction/transaction.types";

export const ASSET_CATEGORIES = ["stocks", "bonds"] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export interface DateRange {
  /** Inclusive ISO dates (YYYY-MM-DD) */
  from?: string;
  to?: string;
}

/** Next.js passes an array when a parameter is repeated in the URL. */
export type SearchParam = string | string[] | undefined;

/** Items of a comma-separated param, or undefined when it is absent. */
export function splitParam(raw: SearchParam): string[] | undefined {
  return raw?.length ? String(raw).split(",") : undefined;
}

/** Null when the param is absent; unknown entries are dropped. */
function parseList<T extends string>(
  raw: SearchParam,
  valid: readonly T[],
): T[] | null {
  const items = splitParam(raw);
  if (!items) return null;
  return items.filter((item): item is T =>
    (valid as readonly string[]).includes(item),
  );
}

export function parseTypes(raw: SearchParam): TransactionType[] | null {
  return parseList(raw, TRANSACTION_TYPES);
}

export function parseCategories(
  raw: SearchParam,
): AssetCategory[] | null {
  return parseList(raw, ASSET_CATEGORIES);
}

function parseDate(raw: string | undefined): string | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const date = new Date(`${raw}T00:00:00Z`);
  // Rejects overflow such as 2026-02-30, which Date would roll into March.
  return !Number.isNaN(date.getTime()) && toIsoDate(date) === raw
    ? raw
    : undefined;
}

export function parseDateRange(params: DateRange): DateRange {
  return { from: parseDate(params.from), to: parseDate(params.to) };
}

/** An empty or absent selection matches everything. */
export function matchesType(
  type: TransactionType,
  types: readonly TransactionType[] | null,
): boolean {
  return !types?.length || types.includes(type);
}

export function matchesCategory(
  instrumentType: InstrumentType,
  categories: readonly AssetCategory[] | null,
): boolean {
  if (!categories?.length) return true;
  return categories.includes(instrumentType === "BOND" ? "bonds" : "stocks");
}

export function isWithinRange(date: Date, { from, to }: DateRange): boolean {
  const day = toIsoDate(date);
  return (!from || day >= from) && (!to || day <= to);
}
