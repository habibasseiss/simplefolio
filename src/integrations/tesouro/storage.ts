import { getCloudflareContext } from "@opennextjs/cloudflare";
import { z } from "zod";
import { mapWithConcurrency } from "@/lib/concurrency";
import type {
  FetchTesouroBondsParams,
  TesouroBond,
  TesouroBondQuotesResponse,
} from "./client";
import {
  DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
  evaluateTesouroFreshness,
  expectedTesouroBaseDate,
  getSaoPauloDateParts,
  isValidIsoDate,
  TESOURO_ACTIVE_KEY,
  tesouroManifestSchema,
  tesouroStoredBondSchema,
  type TesouroManifest,
  type TesouroMissingBond,
  type TesouroStoredBond,
} from "./manifest";

const MAX_PARALLEL_BOND_READS = 6;
const SORT_PARAM_RE = /^[a-zA-Z]+(?::(asc|desc))?$/;
const storedBondListSchema = z.array(tesouroStoredBondSchema);

export type R2BucketResolver = () => R2Bucket;

let testBucketResolver: R2BucketResolver | null = null;
let testNowResolver: (() => Date) | null = null;

/**
 * Thrown whenever Tesouro R2 storage, its active manifest, or any referenced
 * immutable object is missing or corrupt. Callers must never confuse this with
 * a genuine empty search result.
 */
export class TesouroStorageUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TesouroStorageUnavailableError";
  }
}

/**
 * Registers a test-only R2 bucket resolver so tests can bind an isolated
 * Miniflare R2 bucket without a live OpenNext request context.
 */
export function setTestTesouroBucketResolver(
  resolver: R2BucketResolver | null,
): void {
  if (
    resolver !== null &&
    process.env.NODE_ENV === "production" &&
    !process.env.VITEST
  ) {
    throw new Error(
      "Test Tesouro R2 resolver cannot be configured in production.",
    );
  }
  testBucketResolver = resolver;
}

/** Registers a test-only clock override for deterministic freshness checks. */
export function setTestTesouroNow(resolver: (() => Date) | null): void {
  if (
    resolver !== null &&
    process.env.NODE_ENV === "production" &&
    !process.env.VITEST
  ) {
    throw new Error(
      "Test Tesouro clock resolver cannot be configured in production.",
    );
  }
  testNowResolver = resolver;
}

function getCurrentNow(): Date {
  return testNowResolver ? testNowResolver() : new Date();
}

/** Resolves the private Tesouro R2 bucket lazily per invocation. */
export function getTesouroBucketBinding(): R2Bucket {
  if (testBucketResolver) {
    return testBucketResolver();
  }
  let env: CloudflareEnv;
  try {
    ({ env } = getCloudflareContext());
  } catch (error) {
    throw new TesouroStorageUnavailableError(
      'Cloudflare R2 binding "TESOURO_BUCKET" is unavailable outside the Worker runtime context.',
      { cause: error },
    );
  }
  if (!env.TESOURO_BUCKET) {
    throw new TesouroStorageUnavailableError(
      'Cloudflare R2 binding "TESOURO_BUCKET" is not configured in the current context.',
    );
  }
  return env.TESOURO_BUCKET;
}

/** Reads and validates `active.json` once from the given R2 bucket. */
export async function readActiveManifest(
  bucket: R2Bucket,
  now: Date = getCurrentNow(),
): Promise<TesouroManifest> {
  const object = await bucket.get(TESOURO_ACTIVE_KEY);
  if (!object) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto active manifest (${TESOURO_ACTIVE_KEY}) is missing from R2.`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(await object.text());
  } catch (error) {
    throw new TesouroStorageUnavailableError(
      "Tesouro Direto active manifest is not valid JSON.",
      { cause: error },
    );
  }

  const validated = tesouroManifestSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto active manifest failed schema validation: ${validated.error.issues[0]?.message ?? "invalid manifest"}`,
    );
  }

  const todaySaoPaulo = getSaoPauloDateParts(now).isoDate;
  if (validated.data.latestBaseDate > todaySaoPaulo) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto active manifest has invalid future latestBaseDate (${validated.data.latestBaseDate} > ${todaySaoPaulo} in America/Sao_Paulo).`,
    );
  }

  return validated.data;
}

async function readBondListObject(
  bucket: R2Bucket,
  key: string,
  expectedCount?: number,
  now: Date = getCurrentNow(),
): Promise<TesouroStoredBond[]> {
  const object = await bucket.get(key);
  if (!object) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto data object is missing from R2: ${key}`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(await object.text());
  } catch (error) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto data object is not valid JSON: ${key}`,
      { cause: error },
    );
  }

  const validated = storedBondListSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto data object failed schema validation (${key}): ${validated.error.issues[0]?.message ?? "invalid rows"}`,
    );
  }

  if (expectedCount !== undefined && validated.data.length !== expectedCount) {
    throw new TesouroStorageUnavailableError(
      `Tesouro Direto data object row count mismatch (${key}): expected ${expectedCount}, got ${validated.data.length}`,
    );
  }

  const todaySaoPaulo = getSaoPauloDateParts(now).isoDate;
  for (const row of validated.data) {
    if (row.baseDate > todaySaoPaulo) {
      throw new TesouroStorageUnavailableError(
        `Tesouro Direto data object (${key}) contains invalid future baseDate (${row.baseDate} > ${todaySaoPaulo} in America/Sao_Paulo).`,
      );
    }
  }

  return validated.data;
}

function validateQueryParams(params: FetchTesouroBondsParams): {
  type?: "compra" | "venda";
  title?: string;
  date?: string;
  fromDate?: string;
  page: number;
  limit: number;
  sort?: string;
  history: boolean;
} {
  const history = Boolean(params.history);
  const page = params.page ?? 1;
  const defaultLimit = history ? 100 : 50;
  const maxLimit = history ? 500 : 100;
  const limit = params.limit ?? defaultLimit;

  if (params.type && params.type !== "compra" && params.type !== "venda") {
    throw new Error('Invalid type parameter: must be "compra" or "venda".');
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new Error("Invalid page number. Must be an integer >= 1.");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new Error(
      `Invalid limit. Must be an integer between 1 and ${maxLimit}.`,
    );
  }
  if (params.date && !isValidIsoDate(params.date)) {
    throw new Error("Invalid date parameter. Must be a valid YYYY-MM-DD date.");
  }
  if (params.fromDate && !isValidIsoDate(params.fromDate)) {
    throw new Error(
      "Invalid fromDate parameter. Must be a valid YYYY-MM-DD date.",
    );
  }
  if (params.sort && !SORT_PARAM_RE.test(params.sort)) {
    throw new Error(
      'Invalid sort parameter. Must be in format "field" or "field:asc|desc".',
    );
  }

  return {
    type: params.type,
    title: params.title?.trim() || undefined,
    date: params.date,
    fromDate: params.fromDate,
    page,
    limit,
    sort: params.sort,
    history,
  };
}

function filterByQuoteType(
  bonds: readonly TesouroStoredBond[],
  type?: "compra" | "venda",
): TesouroStoredBond[] {
  if (type === "compra") return bonds.filter((b) => b.puCompra > 0);
  if (type === "venda") return bonds.filter((b) => b.puVenda > 0);
  return [...bonds];
}

function selectFieldsByType(
  bonds: readonly TesouroStoredBond[],
  type?: "compra" | "venda",
): TesouroBond[] {
  if (type === "compra") {
    return bonds.map((bond) => ({
      id: bond.id,
      type: bond.type,
      maturityDate: bond.maturityDate,
      baseDate: bond.baseDate,
      taxaCompra: bond.taxaCompra,
      puCompra: bond.puCompra,
      puBase: bond.puBase,
    }));
  }
  if (type === "venda") {
    // Matches sibling `QuotesService.selectFieldsByType` (omits compra fields).
    return bonds.map(
      (bond) =>
        ({
          id: bond.id,
          type: bond.type,
          maturityDate: bond.maturityDate,
          baseDate: bond.baseDate,
          taxaVenda: bond.taxaVenda,
          puVenda: bond.puVenda,
          puBase: bond.puBase,
        }) as unknown as TesouroBond,
    );
  }
  return bonds.map((bond) => ({ ...bond }));
}

function sortBonds(
  bonds: readonly TesouroBond[],
  sortParam?: string,
): TesouroBond[] {
  if (!sortParam) return [...bonds];

  const [field, direction = "asc"] = sortParam.split(":");
  const isDesc = direction.toLowerCase() === "desc";

  return [...bonds].sort((a, b) => {
    const valueA = (a as unknown as Record<string, unknown>)[field!];
    const valueB = (b as unknown as Record<string, unknown>)[field!];

    if (valueA === undefined || valueA === null) return 1;
    if (valueB === undefined || valueB === null) return -1;

    if (valueA < valueB) return isDesc ? 1 : -1;
    if (valueA > valueB) return isDesc ? -1 : 1;
    return 0;
  });
}

function paginate<T>(items: readonly T[], page: number, limit: number): T[] {
  const start = (page - 1) * limit;
  return items.slice(start, start + limit);
}

/**
 * Queries Tesouro Direto quotes from an R2 bucket using a single `active.json`
 * manifest read plus only the derived release objects required for the query.
 */
export async function queryTesouroBondsFromBucket(
  bucket: R2Bucket,
  params: FetchTesouroBondsParams = {},
  now: Date = getCurrentNow(),
): Promise<TesouroBondQuotesResponse> {
  const { type, title, date, fromDate, page, limit, sort, history } =
    validateQueryParams(params);

  // Exactly one manifest read per lookup.
  const manifest = await readActiveManifest(bucket, now);
  const freshness = evaluateTesouroFreshness(
    manifest.latestBaseDate,
    now,
    DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
    manifest.missingCurrentBonds ?? [],
  );

  const searchLower = title?.toLowerCase();
  let rows: TesouroStoredBond[];

  if (!history && (!date || date === manifest.latestBaseDate)) {
    const currentRows = await readBondListObject(
      bucket,
      manifest.currentKey,
      manifest.currentCount,
      now,
    );
    rows = filterByQuoteType(currentRows, type);
    if (searchLower) {
      rows = rows.filter((b) => b.type.toLowerCase().includes(searchLower));
    }
    if (date) {
      rows = rows.filter((b) => b.baseDate === date);
    }
  } else {
    // Prune candidate bond history objects using the manifest index.
    const candidates = manifest.bonds.filter((entry) => {
      if (searchLower && !entry.type.toLowerCase().includes(searchLower)) {
        return false;
      }
      if (type === "compra" && !entry.hasCompra) return false;
      if (type === "venda" && !entry.hasVenda) return false;
      if (fromDate && entry.maxBaseDate < fromDate) return false;
      if (date && (entry.minBaseDate > date || entry.maxBaseDate < date)) {
        return false;
      }
      return true;
    });

    if (candidates.length === 0) {
      rows = [];
    } else {
      const perBondLists = await mapWithConcurrency(
        candidates,
        MAX_PARALLEL_BOND_READS,
        (entry) =>
          readBondListObject(bucket, entry.historyKey, entry.rowCount, now),
      );
      rows = filterByQuoteType(perBondLists.flat(), type);
      if (fromDate) {
        rows = rows.filter((b) => b.baseDate >= fromDate);
      }
      if (date) {
        rows = rows.filter((b) => b.baseDate === date);
      }
    }
  }

  let projected = selectFieldsByType(rows, type);
  const total = projected.length;
  const totalPages = Math.ceil(total / limit);

  const effectiveSort = sort ?? (history ? "baseDate:asc" : undefined);
  projected = sortBonds(projected, effectiveSort);
  const data = paginate(projected, page, limit);

  return {
    meta: {
      page,
      limit,
      total,
      totalPages,
      source: type || "both",
      fileDate: manifest.latestBaseDate,
      status: freshness.status,
      stale: freshness.stale,
      ...(freshness.staleReason ? { staleReason: freshness.staleReason } : {}),
      ...(freshness.incomplete
        ? {
            incomplete: true,
            missingCurrentCount: freshness.missingCurrentBonds.length,
            missingCurrentBonds: freshness.missingCurrentBonds,
          }
        : {}),
      ...(freshness.warning ? { warning: freshness.warning } : {}),
      versionId: manifest.versionId,
      publishedAt: manifest.publishedAt,
    },
    data,
  };
}

/** Queries Tesouro quotes using the active Cloudflare R2 binding. */
export async function queryTesouroBonds(
  params: FetchTesouroBondsParams = {},
  now: Date = getCurrentNow(),
): Promise<TesouroBondQuotesResponse> {
  return queryTesouroBondsFromBucket(getTesouroBucketBinding(), params, now);
}

export interface TesouroDatasetStatus {
  status: "current" | "partial" | "stale" | "unavailable";
  stale: boolean;
  incomplete: boolean;
  latestBaseDate: string | null;
  expectedBaseDate: string;
  staleReason: string | null;
  warning: string | null;
  missingCurrentBonds: TesouroMissingBond[];
  versionId: string | null;
  publishedAt: string | null;
  error?: string;
}

/**
 * Evaluates dataset freshness from a single `active.json` read without loading
 * any quote payload. Returns `status: "unavailable"` instead of throwing when
 * R2 has no valid release.
 */
export async function getTesouroStatusFromBucket(
  bucket: R2Bucket,
  now: Date = getCurrentNow(),
): Promise<TesouroDatasetStatus> {
  const expectedBaseDate = expectedTesouroBaseDate(
    now,
    DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
  );
  try {
    const manifest = await readActiveManifest(bucket, now);
    const freshness = evaluateTesouroFreshness(
      manifest.latestBaseDate,
      now,
      DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
      manifest.missingCurrentBonds ?? [],
    );
    return {
      status: freshness.status,
      stale: freshness.stale,
      incomplete: freshness.incomplete,
      latestBaseDate: manifest.latestBaseDate,
      expectedBaseDate: freshness.expectedBaseDate,
      staleReason: freshness.staleReason,
      warning: freshness.warning,
      missingCurrentBonds: freshness.missingCurrentBonds,
      versionId: manifest.versionId,
      publishedAt: manifest.publishedAt,
    };
  } catch (error) {
    return {
      status: "unavailable",
      stale: false,
      incomplete: false,
      latestBaseDate: null,
      expectedBaseDate,
      staleReason: null,
      warning: null,
      missingCurrentBonds: [],
      versionId: null,
      publishedAt: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Checks dataset freshness against the bound R2 bucket. */
export async function getTesouroStatus(
  now: Date = getCurrentNow(),
): Promise<TesouroDatasetStatus> {
  const expectedBaseDate = expectedTesouroBaseDate(
    now,
    DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
  );
  try {
    const bucket = getTesouroBucketBinding();
    return await getTesouroStatusFromBucket(bucket, now);
  } catch (error) {
    return {
      status: "unavailable",
      stale: false,
      incomplete: false,
      latestBaseDate: null,
      expectedBaseDate,
      staleReason: null,
      warning: null,
      missingCurrentBonds: [],
      versionId: null,
      publishedAt: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
