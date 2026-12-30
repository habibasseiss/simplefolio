import { createHash } from "node:crypto";
import { z } from "zod";

export const TESOURO_MANIFEST_SCHEMA_VERSION = 1 as const;
export const TESOURO_ACTIVE_KEY = "active.json";
export const TESOURO_VERSIONS_PREFIX = "versions/";
export const TESOURO_OVERRIDE_KEY = "overrides/history-correction.json";
export const MAX_TESOURO_OVERRIDE_TTL_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT = 12;
export const DEFAULT_ROLLBACK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates that a YYYY-MM-DD string represents a real Gregorian calendar date. */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const isoDateSchema = z.string().refine(isValidIsoDate, {
  message: "Must be a valid YYYY-MM-DD calendar date",
});

/**
 * Generates the exact 12-char hex MD5 bond ID used by the legacy
 * `api-tesouro-direto` service (`md5("${type}|${maturityDate}").slice(0, 12)`).
 */
export function generateTesouroBondId(
  type: string,
  maturityDate: string,
): string {
  return createHash("md5")
    .update(`${type}|${maturityDate}`)
    .digest("hex")
    .slice(0, 12);
}

/** Full normalized bond quote stored inside immutable R2 release objects. */
export const tesouroStoredBondSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  maturityDate: isoDateSchema,
  baseDate: isoDateSchema,
  taxaCompra: z.number().finite(),
  taxaVenda: z.number().finite(),
  puCompra: z.number().finite().min(0),
  puVenda: z.number().finite().min(0),
  puBase: z.number().finite().min(0),
});

export type TesouroStoredBond = z.infer<typeof tesouroStoredBondSchema>;

export const tesouroBondManifestEntrySchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    maturityDate: isoDateSchema,
    historyKey: z.string().min(1),
    rowCount: z.number().int().positive(),
    bytes: z.number().int().positive(),
    minBaseDate: isoDateSchema,
    maxBaseDate: isoDateSchema,
    hasCompra: z.boolean(),
    hasVenda: z.boolean(),
  })
  .refine((entry) => entry.minBaseDate <= entry.maxBaseDate, {
    message: "Bond manifest minBaseDate must be <= maxBaseDate",
  });

export type TesouroBondManifestEntry = z.infer<
  typeof tesouroBondManifestEntrySchema
>;

export const tesouroRetainedVersionSchema = z.object({
  versionId: z.string().min(1),
  latestBaseDate: isoDateSchema,
  supersededAt: z.iso.datetime({ offset: true }),
  retainUntil: z.iso.datetime({ offset: true }),
});

export type TesouroRetainedVersion = z.infer<
  typeof tesouroRetainedVersionSchema
>;

export const tesouroMissingBondSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    maturityDate: isoDateSchema,
    lastBaseDate: isoDateSchema,
    firstMissingDate: isoDateSchema,
  })
  .refine((entry) => entry.lastBaseDate < entry.firstMissingDate, {
    message: "Missing bond lastBaseDate must be < firstMissingDate",
  });

export type TesouroMissingBond = z.infer<typeof tesouroMissingBondSchema>;

export const tesouroManifestSchema = z
  .object({
    schemaVersion: z.literal(TESOURO_MANIFEST_SCHEMA_VERSION),
    versionId: z.string().regex(/^[A-Za-z0-9._-]+$/),
    latestBaseDate: isoDateSchema,
    publishedAt: z.iso.datetime({ offset: true }),
    sourceUrl: z.string().min(1),
    rawKey: z.string().min(1),
    rawSha256: z.string().regex(/^[a-f0-9]{64}$/),
    rawBytes: z.number().int().positive(),
    currentKey: z.string().min(1),
    currentCount: z.number().int().positive(),
    currentBytes: z.number().int().positive(),
    manifestKey: z.string().min(1),
    rowCount: z.number().int().positive(),
    bondCount: z.number().int().positive(),
    previousVersionId: z.string().regex(/^[A-Za-z0-9._-]+$/).nullable(),
    retainedVersions: z.array(tesouroRetainedVersionSchema),
    bonds: z.array(tesouroBondManifestEntrySchema).min(1),
    missingCurrentBonds: z.array(tesouroMissingBondSchema).optional(),
  })
  .superRefine((manifest, ctx) => {
    const versionPrefix = `${TESOURO_VERSIONS_PREFIX}${manifest.versionId}/`;
    const checkKey = (key: string, path: (string | number)[]) => {
      if (!key.startsWith(versionPrefix) || key.includes("..")) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Key must reside under ${versionPrefix}`,
        });
      }
    };

    checkKey(manifest.rawKey, ["rawKey"]);
    checkKey(manifest.currentKey, ["currentKey"]);
    checkKey(manifest.manifestKey, ["manifestKey"]);

    if (manifest.bonds.length !== manifest.bondCount) {
      ctx.addIssue({
        code: "custom",
        path: ["bondCount"],
        message: "bondCount must match bonds.length",
      });
    }

    let sumRows = 0;
    let maxObservedDate = "";
    const bondById = new Map<string, TesouroBondManifestEntry>();
    for (let i = 0; i < manifest.bonds.length; i++) {
      const bond = manifest.bonds[i]!;
      checkKey(bond.historyKey, ["bonds", i, "historyKey"]);
      if (bondById.has(bond.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["bonds", i, "id"],
          message: `Duplicate bond id ${bond.id} in manifest`,
        });
      }
      bondById.set(bond.id, bond);
      sumRows += bond.rowCount;
      if (bond.maxBaseDate > maxObservedDate) {
        maxObservedDate = bond.maxBaseDate;
      }
    }

    if (sumRows !== manifest.rowCount) {
      ctx.addIssue({
        code: "custom",
        path: ["rowCount"],
        message: `Sum of bond rowCounts (${sumRows}) does not match rowCount (${manifest.rowCount})`,
      });
    }

    if (maxObservedDate !== manifest.latestBaseDate) {
      ctx.addIssue({
        code: "custom",
        path: ["latestBaseDate"],
        message: `latestBaseDate (${manifest.latestBaseDate}) does not match max bond date (${maxObservedDate})`,
      });
    }

    if (manifest.missingCurrentBonds) {
      const seenMissingIds = new Set<string>();
      for (let i = 0; i < manifest.missingCurrentBonds.length; i++) {
        const missing = manifest.missingCurrentBonds[i]!;
        if (seenMissingIds.has(missing.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "id"],
            message: `Duplicate missing bond id ${missing.id} in manifest`,
          });
        }
        seenMissingIds.add(missing.id);

        const bond = bondById.get(missing.id);
        if (!bond) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "id"],
            message: `Missing bond id ${missing.id} does not exist in manifest bonds`,
          });
          continue;
        }
        if (missing.type !== bond.type || missing.maturityDate !== bond.maturityDate) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i],
            message: `Missing bond ${missing.id} metadata does not match manifest bond entry`,
          });
        }
        if (missing.maturityDate <= manifest.latestBaseDate) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "maturityDate"],
            message: `Matured bond ${missing.id} must not appear in missingCurrentBonds`,
          });
        }
        if (bond.maxBaseDate >= manifest.latestBaseDate) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "id"],
            message: `Bond ${missing.id} has a quote on latestBaseDate and must not appear in missingCurrentBonds`,
          });
        }
        if (missing.lastBaseDate !== bond.maxBaseDate) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "lastBaseDate"],
            message: `Missing bond ${missing.id} lastBaseDate (${missing.lastBaseDate}) must match bond maxBaseDate (${bond.maxBaseDate})`,
          });
        }
        if (missing.firstMissingDate > manifest.latestBaseDate) {
          ctx.addIssue({
            code: "custom",
            path: ["missingCurrentBonds", i, "firstMissingDate"],
            message: `Missing bond ${missing.id} firstMissingDate (${missing.firstMissingDate}) cannot exceed latestBaseDate (${manifest.latestBaseDate})`,
          });
        }
      }
    }
  });

export type TesouroManifest = z.infer<typeof tesouroManifestSchema>;

/**
 * Deliberate, one-time operator override stored privately at
 * `overrides/history-correction.json` in `TESOURO_BUCKET`.
 *
 * Scoped strictly to a single active version, source URL, file SHA-256 digest,
 * latest base date, and short expiration window (<= 72h). Consumed and deleted
 * upon promotion so it can never act as a persistent bypass.
 */
export const tesouroHistoryCorrectionOverrideSchema = z.object({
  schemaVersion: z.literal(TESOURO_MANIFEST_SCHEMA_VERSION),
  expectedActiveVersionId: z
    .string()
    .regex(/^[A-Za-z0-9._-]+$/)
    .nullable(),
  expectedRawSha256: z.string().regex(/^[a-f0-9]{64}$/),
  expectedLatestBaseDate: isoDateSchema,
  expectedSourceUrl: z.string().trim().min(1),
  expiresAt: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(10).max(500),
  operator: z.string().trim().min(1).max(120),
  allowHistoryReduction: z.boolean().optional(),
  allowMissingCurrentQuotes: z.boolean().optional(),
  acknowledgeMissingBondIds: z.array(z.string().min(1)).optional(),
});

export type TesouroHistoryCorrectionOverride = z.infer<
  typeof tesouroHistoryCorrectionOverrideSchema
>;

/**
 * Compares two releases by recency:
 * 1. `latestBaseDate` (source market date, YYYY-MM-DD) takes strict precedence
 * 2. `publishedAt` (UTC ISO timestamp)
 * 3. `versionId` (deterministic tie-breaker)
 */
export function compareReleaseOrder(
  candidate: Pick<TesouroManifest, "latestBaseDate" | "publishedAt" | "versionId">,
  current: Pick<TesouroManifest, "latestBaseDate" | "publishedAt" | "versionId">,
): number {
  const byBaseDate = candidate.latestBaseDate.localeCompare(
    current.latestBaseDate,
  );
  if (byBaseDate !== 0) return byBaseDate;

  const byPublishedAt =
    Date.parse(candidate.publishedAt) - Date.parse(current.publishedAt);
  if (byPublishedAt !== 0) return byPublishedAt;

  return candidate.versionId.localeCompare(current.versionId);
}

// ---------------------------------------------------------------------------
// Publication timezone (America/Sao_Paulo) & Brazilian national holidays
// ---------------------------------------------------------------------------

export interface SaoPauloDateParts {
  isoDate: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const saoPauloFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Extracts wall-clock date/time components in `America/Sao_Paulo`. */
export function getSaoPauloDateParts(now: Date): SaoPauloDateParts {
  const parts = saoPauloFormatter.formatToParts(now);
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "00";

  const yearStr = read("year");
  const monthStr = read("month");
  const dayStr = read("day");
  const hourStr = read("hour");
  const minuteStr = read("minute");
  const hour = Number(hourStr) % 24;

  return {
    isoDate: `${yearStr}-${monthStr}-${dayStr}`,
    year: Number(yearStr),
    month: Number(monthStr),
    day: Number(dayStr),
    hour,
    minute: Number(minuteStr),
  };
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Gregorian Easter Sunday (Meeus/Jones/Butcher algorithm) as YYYY-MM-DD. */
function computeEasterSundayIso(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const holidayCache = new Map<number, Set<string>>();

/**
 * Returns Brazilian national / ANBIMA bank holidays (non-publication days for
 * Tesouro Direto) for a given Gregorian year.
 */
export function getBrazilNationalHolidays(year: number): ReadonlySet<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;

  const easter = computeEasterSundayIso(year);
  const holidays = new Set<string>([
    `${year}-01-01`, // Confraternização Universal
    `${year}-04-21`, // Tiradentes
    `${year}-05-01`, // Dia do Trabalho
    `${year}-09-07`, // Independência do Brasil
    `${year}-10-12`, // Nossa Senhora Aparecida
    `${year}-11-02`, // Finados
    `${year}-11-15`, // Proclamação da República
    `${year}-12-25`, // Natal
    addDaysIso(easter, -48), // Segunda-feira de Carnaval
    addDaysIso(easter, -47), // Terça-feira de Carnaval
    addDaysIso(easter, -2), // Sexta-Feira Santa (Paixão de Cristo)
    addDaysIso(easter, 60), // Corpus Christi
  ]);
  if (year >= 2024) {
    holidays.add(`${year}-11-20`); // Dia Nacional de Zumbi e da Consciência Negra
  }

  holidayCache.set(year, holidays);
  return holidays;
}

/** True when `isoDate` (YYYY-MM-DD) is a Brazilian Tesouro Direto business day. */
export function isBrazilBusinessDay(isoDate: string): boolean {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !getBrazilNationalHolidays(y!).has(isoDate);
}

/** Returns the strictly preceding Brazilian business day before `isoDate`. */
export function previousBrazilBusinessDay(isoDate: string): string {
  let candidate = addDaysIso(isoDate, -1);
  while (!isBrazilBusinessDay(candidate)) {
    candidate = addDaysIso(candidate, -1);
  }
  return candidate;
}

/**
 * Latest Tesouro quote `baseDate` expected to be published as of `now`
 * (in `America/Sao_Paulo`). On weekends, Brazilian national holidays, or on
 * business days prior to `publicationCutoffHourBrt`, the previous Brazilian
 * business day is expected so normal publication timing is never flagged stale.
 */
export function expectedTesouroBaseDate(
  now: Date = new Date(),
  publicationCutoffHourBrt: number = DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
): string {
  const { isoDate, hour } = getSaoPauloDateParts(now);
  if (!isBrazilBusinessDay(isoDate)) {
    return previousBrazilBusinessDay(isoDate);
  }
  if (hour < publicationCutoffHourBrt) {
    return previousBrazilBusinessDay(isoDate);
  }
  return isoDate;
}

/**
 * Target date that the ingestion worker attempts to fetch on `now`.
 * Unlike reader staleness, on a Brazilian business day the worker tries to
 * fetch today's release even before noon BRT (matching the sibling 2h retry
 * cadence); on weekends/holidays it targets the previous business day.
 */
export function targetIngestionBaseDate(now: Date = new Date()): string {
  const { isoDate } = getSaoPauloDateParts(now);
  return isBrazilBusinessDay(isoDate)
    ? isoDate
    : previousBrazilBusinessDay(isoDate);
}

export interface TesouroFreshness {
  status: "current" | "partial" | "stale";
  stale: boolean;
  incomplete: boolean;
  latestBaseDate: string;
  expectedBaseDate: string;
  staleReason: string | null;
  missingCurrentBonds: TesouroMissingBond[];
  warning: string | null;
}

/** Formats a concise, human-readable warning for missing latest-day unmatured bond quotes. */
export function formatTesouroMissingBondsWarning(
  missingCurrentBonds: readonly TesouroMissingBond[],
  latestBaseDate: string,
): string | null {
  if (missingCurrentBonds.length === 0) return null;
  const maxListed = 3;
  const listed = missingCurrentBonds
    .slice(0, maxListed)
    .map((bond) => bond.type);
  const overflow = missingCurrentBonds.length - listed.length;
  const summary =
    overflow > 0 ? `${listed.join(", ")}, +${overflow} more` : listed.join(", ");
  const noun = missingCurrentBonds.length === 1 ? "bond" : "bonds";
  return `Tesouro Direto release for ${latestBaseDate} is missing latest quotes for ${missingCurrentBonds.length} unmatured ${noun} (${summary}).`;
}

export function evaluateTesouroFreshness(
  latestBaseDate: string,
  now: Date = new Date(),
  publicationCutoffHourBrt: number = DEFAULT_PUBLICATION_CUTOFF_HOUR_BRT,
  missingCurrentBonds: readonly TesouroMissingBond[] = [],
): TesouroFreshness {
  const expectedBaseDate = expectedTesouroBaseDate(
    now,
    publicationCutoffHourBrt,
  );
  const stale = latestBaseDate < expectedBaseDate;
  const missing = [...missingCurrentBonds];
  const incomplete = missing.length > 0;
  const staleReason = stale
    ? `Tesouro Direto data is stale (latest quote date: ${latestBaseDate}; expected at least ${expectedBaseDate}).`
    : null;
  const missingWarning = formatTesouroMissingBondsWarning(
    missing,
    latestBaseDate,
  );
  const warning =
    [staleReason, missingWarning].filter(Boolean).join(" ") || null;
  const status: TesouroFreshness["status"] = stale
    ? "stale"
    : incomplete
      ? "partial"
      : "current";
  return {
    status,
    stale,
    incomplete,
    latestBaseDate,
    expectedBaseDate,
    staleReason,
    missingCurrentBonds: missing,
    warning,
  };
}
