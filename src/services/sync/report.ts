import { z } from "zod";
import type { SyncReport } from "./index";

export const SYNC_STEP_NAMES = [
  "prices",
  "dividends",
  "ptaxSync",
  "ptaxBackfill",
] as const;

export type SyncStepName = (typeof SYNC_STEP_NAMES)[number];

/**
 * - `"ok"`: all four steps succeeded with zero item errors and zero warnings.
 * - `"warning"`: all four steps succeeded with zero errors, but emitted non-fatal warnings.
 * - `"partial"`: at least one step failed (not all four) or at least one step reported item errors.
 * - `"failed"`: all four steps failed at step level (or the HTTP/transport/auth call failed).
 */
export type SyncReportStatus = "ok" | "warning" | "partial" | "failed";

export interface SyncReportCounts {
  pricesSynced: number;
  dividendsInserted: number;
  dividendsSkipped: number;
  ptaxSynced: number;
  ptaxSkipped: number;
  snapshotsUpdated: number;
  snapshotsSkipped: number;
}

export interface SyncReportSummary {
  status: SyncReportStatus;
  hasErrors: boolean;
  hasWarnings: boolean;
  failedSteps: SyncStepName[];
  partialSteps: SyncStepName[];
  warningSteps: SyncStepName[];
  counts: SyncReportCounts;
  failures: string[];
  warnings: string[];
}

export interface SafeSyncLogContext {
  step?: string;
  provider?: string;
  currency?: string;
}

export type SafeSyncErrorCategory =
  | "database"
  | "network"
  | "validation"
  | "upstream"
  | "runtime";

export interface SafeSyncErrorLog {
  event: string;
  errorName: string;
  category: SafeSyncErrorCategory;
  code?: string;
  httpStatus?: number;
  causeName?: string;
  causeCode?: string;
  step?: string;
  provider?: string;
  currency?: string;
}

const stepErrorSchema = z.strictObject({
  error: z.string(),
});

const priceSyncResultSchema = z.strictObject({
  synced: z.number().int().nonnegative(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()).optional(),
});

const dividendsResultSchema = z.strictObject({
  inserted: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  errors: z.array(
    z.strictObject({
      symbol: z.string(),
      error: z.string(),
    }),
  ),
  warnings: z
    .array(
      z.strictObject({
        symbol: z.string(),
        warning: z.string(),
      }),
    )
    .optional(),
});

const ptaxSyncResultSchema = z.strictObject({
  synced: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  errors: z.array(z.string()),
});

const fxBackfillResultSchema = z.strictObject({
  updated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});

export const syncReportSchema = z.strictObject({
  prices: z.union([priceSyncResultSchema, stepErrorSchema]),
  dividends: z.union([dividendsResultSchema, stepErrorSchema]),
  ptaxSync: z.union([ptaxSyncResultSchema, stepErrorSchema]),
  ptaxBackfill: z.union([fxBackfillResultSchema, stepErrorSchema]),
});

const MAX_SANITIZED_LENGTH = 300;
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const SAFE_PROVIDER_RE = /^[A-Z0-9_-]{1,24}$/;
const SAFE_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_STEP_RE = /^[A-Za-z0-9 _.-]{1,40}$/;

const SQL_OR_DRIZZLE_PATTERNS = [
  /\bFailed query:/i,
  /\bparams:\s*/i,
  /\b(?:INSERT\s+INTO|UPDATE\s+["'`\w]+\s+SET|DELETE\s+FROM|SELECT\s+[\s\S]+?\s+FROM)\b/i,
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function readSafeErrorName(error: unknown): string {
  if (error instanceof Error && SAFE_NAME_RE.test(error.name)) {
    return error.name;
  }
  const rec = asRecord(error);
  if (rec && typeof rec.name === "string" && SAFE_NAME_RE.test(rec.name)) {
    return rec.name;
  }
  return error instanceof Error ? "Error" : typeof error;
}

function readSafeErrorCode(error: unknown): string | undefined {
  const rec = asRecord(error);
  if (!rec) return undefined;
  const candidate = rec.code ?? rec.errno;
  if (typeof candidate === "string" && SAFE_CODE_RE.test(candidate)) {
    return candidate;
  }
  return undefined;
}

function readSafeHttpStatus(error: unknown): number | undefined {
  const rec = asRecord(error);
  if (!rec) return undefined;
  const candidate = rec.httpStatus ?? rec.status ?? rec.statusCode;
  if (
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 100 &&
    candidate <= 599
  ) {
    return candidate;
  }
  return undefined;
}

function looksLikeSqlOrDrizzleText(text: string): boolean {
  return SQL_OR_DRIZZLE_PATTERNS.some((pattern) => pattern.test(text));
}

function isDatabaseQueryError(error: unknown): boolean {
  const rec = asRecord(error);
  if (!rec) return false;

  if (typeof rec.query === "string" || Array.isArray(rec.params)) {
    return true;
  }
  const code = readSafeErrorCode(error) ?? "";
  if (/^(SQLITE_|D1_|22|23|40|42|53|57|P\d{4})/i.test(code)) {
    return true;
  }
  const name = readSafeErrorName(error);
  if (/drizzle|sqlite|d1|prisma|database/i.test(name)) {
    return true;
  }
  if (error instanceof Error && looksLikeSqlOrDrizzleText(error.message)) {
    return true;
  }
  if ("cause" in rec && rec.cause && rec.cause !== error) {
    return isDatabaseQueryError(rec.cause);
  }
  return false;
}

function classifyErrorCategory(
  error: unknown,
  errorName: string,
  code: string | undefined,
  httpStatus: number | undefined,
): SafeSyncErrorCategory {
  if (isDatabaseQueryError(error)) return "database";
  if (/zod|validation/i.test(errorName)) return "validation";
  if (httpStatus !== undefined && httpStatus >= 400) return "upstream";
  if (
    code &&
    /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_|UND_ERR|ABORT)/i.test(code)
  ) {
    return "network";
  }
  if (/abort|timeout|fetch|network/i.test(errorName)) {
    return "network";
  }
  return "runtime";
}

/**
 * Builds an allowlisted, secret-free and portfolio-data-free diagnostic payload
 * for server/Worker logs. Never emits raw `Error` objects, stack traces, SQL
 * statements, query parameters, symbols, quantities, or account IDs.
 */
export function buildSafeSyncErrorLog(
  event: string,
  error: unknown,
  context: SafeSyncLogContext = {},
): SafeSyncErrorLog {
  const errorName = readSafeErrorName(error);
  const code = readSafeErrorCode(error);
  const httpStatus = readSafeHttpStatus(error);
  const rec = asRecord(error);
  const cause = rec && "cause" in rec && rec.cause !== error ? rec.cause : undefined;
  const causeName = cause !== undefined ? readSafeErrorName(cause) : undefined;
  const causeCode = cause !== undefined ? readSafeErrorCode(cause) : undefined;
  const category = classifyErrorCategory(error, errorName, code, httpStatus);

  const payload: SafeSyncErrorLog = {
    event,
    errorName,
    category,
  };

  if (code) payload.code = code;
  if (httpStatus !== undefined) payload.httpStatus = httpStatus;
  if (causeName) payload.causeName = causeName;
  if (causeCode) payload.causeCode = causeCode;
  if (context.step && SAFE_STEP_RE.test(context.step)) {
    payload.step = context.step;
  }
  if (context.provider && SAFE_PROVIDER_RE.test(context.provider)) {
    payload.provider = context.provider;
  }
  if (context.currency && SAFE_CURRENCY_RE.test(context.currency)) {
    payload.currency = context.currency;
  }

  return payload;
}

/**
 * Formats a caught error for step-level `SyncReport` `{ error: string }` without
 * leaking Drizzle/SQL query parameters, stack traces, or credentials.
 */
export function sanitizeStepError(
  error: unknown,
  extraSecrets: readonly string[] = [],
): string {
  if (isDatabaseQueryError(error)) {
    const name = readSafeErrorName(error);
    return `${name}: Database query failed`;
  }
  return sanitizeSyncMessage(String(error), extraSecrets);
}

/**
 * Formats a caught error's short message for per-item report errors (e.g. PTAX)
 * without leaking Drizzle/SQL query parameters or credentials.
 */
export function sanitizeErrorDetail(
  error: unknown,
  extraSecrets: readonly string[] = [],
): string {
  if (isDatabaseQueryError(error)) {
    return "Database query failed";
  }
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeSyncMessage(raw, extraSecrets);
}

/**
 * Sanitizes an error or warning message before logging or returning it in alerts:
 * strips stack frames / newlines, strips SQL/Drizzle query parameter dumps,
 * redacts explicit secrets and common auth/cookie/JSON credential patterns, and
 * bounds length.
 */
export function sanitizeSyncMessage(
  raw: string,
  extraSecrets: readonly string[] = [],
): string {
  if (looksLikeSqlOrDrizzleText(raw)) {
    return "Database query failed";
  }

  let clean = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      clean = clean.split(secret).join("[REDACTED]");
    }
  }

  clean = clean
    // JSON / JS object-style credential fields (quoted or unquoted keys with quoted values)
    .replace(
      /(["']?)\b(authorization|proxy-authorization|cookie|set-cookie|cf[-_]access[-_]client[-_]secret|cf[-_]access[-_]client[-_]id|cf[-_]access[-_]jwt[-_]assertion|cf_authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|cron[-_]?secret|api[-_]?key|token|secret|password|passwd)\1\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
      (_match, quote: string, key: string) => `${quote}${key}${quote}: "[REDACTED]"`,
    )
    // Authorization / Proxy-Authorization headers with any auth scheme (Bearer, Basic, Digest, Token, etc.)
    .replace(
      /\b((?:Proxy-)?Authorization)\s*[:=]\s*(?:[A-Za-z0-9._-]+\s+)?[^\s,;'"`}\]]+/gi,
      "$1: [REDACTED]",
    )
    // Standalone Bearer / Basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]+/gi, "$1 [REDACTED]")
    // Cookie / Set-Cookie headers including all semicolon-separated pairs after the first
    .replace(
      /\b((?:Set-)?Cookie)\s*[:=]\s*(?:[^\s,;'"`}=]+=[^\s,;'"`}]*(?:\s*;\s*[^\s,;'"`}=]+(?:=[^\s,;'"`}]*)?)*|[^\s,;'"`}]+)/gi,
      "$1: [REDACTED]",
    )
    // Cloudflare Access headers (plain key: value)
    .replace(
      /\b(CF-Access-Client-Secret|CF-Access-Client-Id|CF-Access-Jwt-Assertion)\s*[:=]\s*[^\s,;'"`}\]]+/gi,
      "$1: [REDACTED]",
    )
    // Embedded URL credentials (scheme://user:pass@host)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    // Sensitive query/key-value parameters (unquoted)
    .replace(
      /\b(cf_authorization|token|secret|password|passwd|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|cron[-_]?secret)\s*([=:])\s*[^\s&,;'"`}\]]+/gi,
      "$1$2[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();

  if (clean.length > MAX_SANITIZED_LENGTH) {
    return `${clean.slice(0, MAX_SANITIZED_LENGTH - 1)}…`;
  }
  return clean || "Unknown error";
}

/**
 * Inspects a `SyncReport` to classify overall status (`ok`, `warning`, `partial`,
 * or `failed`), extract counts, and collect sanitized failure & warning messages.
 */
export function analyzeSyncReport(
  report: SyncReport,
  extraSecrets: readonly string[] = [],
): SyncReportSummary {
  const failedSteps: SyncStepName[] = [];
  const partialSteps: SyncStepName[] = [];
  const warningSteps: SyncStepName[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];

  const counts: SyncReportCounts = {
    pricesSynced: 0,
    dividendsInserted: 0,
    dividendsSkipped: 0,
    ptaxSynced: 0,
    ptaxSkipped: 0,
    snapshotsUpdated: 0,
    snapshotsSkipped: 0,
  };

  // 1. prices
  if ("error" in report.prices) {
    failedSteps.push("prices");
    failures.push(`prices: ${sanitizeSyncMessage(report.prices.error, extraSecrets)}`);
  } else {
    counts.pricesSynced = report.prices.synced;
    if (report.prices.errors.length > 0) {
      partialSteps.push("prices");
      failures.push(
        `prices: failed symbols (${report.prices.errors.map((s) => sanitizeSyncMessage(s, extraSecrets)).join(", ")})`,
      );
    }
    if (report.prices.warnings && report.prices.warnings.length > 0) {
      warningSteps.push("prices");
      for (const warning of report.prices.warnings) {
        warnings.push(`prices: ${sanitizeSyncMessage(warning, extraSecrets)}`);
      }
    }
  }

  // 2. dividends
  if ("error" in report.dividends) {
    failedSteps.push("dividends");
    failures.push(
      `dividends: ${sanitizeSyncMessage(report.dividends.error, extraSecrets)}`,
    );
  } else {
    counts.dividendsInserted = report.dividends.inserted;
    counts.dividendsSkipped = report.dividends.skipped;
    if (report.dividends.errors.length > 0) {
      partialSteps.push("dividends");
      for (const item of report.dividends.errors) {
        failures.push(
          `dividends(${sanitizeSyncMessage(item.symbol, extraSecrets)}): ${sanitizeSyncMessage(item.error, extraSecrets)}`,
        );
      }
    }
    if (report.dividends.warnings && report.dividends.warnings.length > 0) {
      warningSteps.push("dividends");
      for (const item of report.dividends.warnings) {
        warnings.push(
          `dividends(${sanitizeSyncMessage(item.symbol, extraSecrets)}): ${sanitizeSyncMessage(item.warning, extraSecrets)}`,
        );
      }
    }
  }

  // 3. ptaxSync
  if ("error" in report.ptaxSync) {
    failedSteps.push("ptaxSync");
    failures.push(
      `ptaxSync: ${sanitizeSyncMessage(report.ptaxSync.error, extraSecrets)}`,
    );
  } else {
    counts.ptaxSynced = report.ptaxSync.synced;
    counts.ptaxSkipped = report.ptaxSync.skipped;
    if (report.ptaxSync.errors.length > 0) {
      partialSteps.push("ptaxSync");
      for (const item of report.ptaxSync.errors) {
        failures.push(`ptaxSync: ${sanitizeSyncMessage(item, extraSecrets)}`);
      }
    }
  }

  // 4. ptaxBackfill
  if ("error" in report.ptaxBackfill) {
    failedSteps.push("ptaxBackfill");
    failures.push(
      `ptaxBackfill: ${sanitizeSyncMessage(report.ptaxBackfill.error, extraSecrets)}`,
    );
  } else {
    counts.snapshotsUpdated = report.ptaxBackfill.updated;
    counts.snapshotsSkipped = report.ptaxBackfill.skipped;
  }

  const status: SyncReportStatus =
    failedSteps.length === SYNC_STEP_NAMES.length
      ? "failed"
      : failedSteps.length > 0 || partialSteps.length > 0
        ? "partial"
        : warningSteps.length > 0
          ? "warning"
          : "ok";

  return {
    status,
    hasErrors: status === "partial" || status === "failed",
    hasWarnings: warningSteps.length > 0,
    failedSteps,
    partialSteps,
    warningSteps,
    counts,
    failures,
    warnings,
  };
}
