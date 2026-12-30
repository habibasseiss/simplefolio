import { createHash, randomBytes } from "node:crypto";
import {
  compareReleaseOrder,
  DEFAULT_ROLLBACK_WINDOW_MS,
  formatTesouroMissingBondsWarning,
  generateTesouroBondId,
  getSaoPauloDateParts,
  isValidIsoDate,
  MAX_TESOURO_OVERRIDE_TTL_MS,
  targetIngestionBaseDate,
  TESOURO_ACTIVE_KEY,
  TESOURO_MANIFEST_SCHEMA_VERSION,
  TESOURO_OVERRIDE_KEY,
  TESOURO_VERSIONS_PREFIX,
  tesouroHistoryCorrectionOverrideSchema,
  tesouroManifestSchema,
  tesouroStoredBondSchema,
  type TesouroBondManifestEntry,
  type TesouroHistoryCorrectionOverride,
  type TesouroManifest,
  type TesouroMissingBond,
  type TesouroRetainedVersion,
  type TesouroStoredBond,
} from "../../src/integrations/tesouro/manifest";
import { mapWithConcurrency } from "../../src/lib/concurrency";

const DEFAULT_USER_AGENT = "TesouroDiretoAPI/1.0";
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_RETRIES = 3;
const DEFAULT_MAX_BUFFERED_ROWS = 10_000;
const DEFAULT_SPILL_BUCKETS = 8;
const DEFAULT_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (R2 minimum)
const DEFAULT_MIN_COVERAGE_RATIO = 0.9;
const DEFAULT_MIN_CURRENT_COVERAGE_RATIO = 0.9;
const DEFAULT_NEAR_MATURITY_DAYS = 7;
const DEFAULT_ORPHAN_GRACE_PERIOD_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_R2_CONCURRENCY = 6;
const MAX_VERIFY_CONCURRENCY = 4;
const MAX_PROMOTE_ATTEMPTS = 4;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const EXPECTED_HEADERS = [
  "tipo titulo",
  "data vencimento",
  "data base",
  "taxa compra manha",
  "taxa venda manha",
  "pu compra manha",
  "pu venda manha",
  "pu base manha",
] as const;

const BR_CURRENCY_RE = /^(?:\d{1,3}(?:\.\d{3})*|\d+)(?:,\d+)?$/;
const BR_PERCENT_RE = /^-?(?:\d{1,3}(?:\.\d{3})*|\d+)(?:,\d+)?$/;

export interface Env {
  TESOURO_BUCKET: R2Bucket;
  TESOURO_SOURCE_URL?: string;
  TESOURO_USER_AGENT?: string;
  TESOURO_DOWNLOAD_TIMEOUT_MS?: string;
  TESOURO_DOWNLOAD_RETRIES?: string;
  TESOURO_ROLLBACK_WINDOW_HOURS?: string;
  TESOURO_PUBLICATION_CUTOFF_HOUR_BRT?: string;
  TESOURO_MAX_BUFFERED_ROWS?: string;
  TESOURO_SPILL_BUCKETS?: string;
  TESOURO_MIN_COVERAGE_RATIO?: string;
  TESOURO_MIN_CURRENT_COVERAGE_RATIO?: string;
  TESOURO_NEAR_MATURITY_DAYS?: string;
  TESOURO_ORPHAN_GRACE_PERIOD_HOURS?: string;
}

export interface RefreshOptions {
  /** Optional fetch implementation override (for deterministic tests). */
  fetchImpl?: typeof fetch;
  /** Optional sleep override for download retry backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Override per-network-operation timeout in milliseconds. */
  downloadTimeoutMs?: number;
  /** Override max rows held in memory before spilling to R2. */
  maxBufferedRows?: number;
  /** Override number of hash buckets for spill partitioning. */
  spillBuckets?: number;
  /** Override raw multipart upload chunk size in bytes (min 5 MiB in R2). */
  multipartPartSizeBytes?: number;
  /** Override versionId for deterministic tests. */
  versionId?: string;
  /** Minimum row coverage ratio vs previous active release (default 0.9). */
  minCoverageRatio?: number;
  /** Minimum ratio of non-exempt previously-active bonds required on latestBaseDate (default 0.9). */
  minCurrentCoverageRatio?: number;
  /** Calendar-day window before maturity or semi-annual coupon where a bond may stop quoting without blocking ingestion (default 7). */
  nearMaturityDays?: number;
  /** Rollback retention window in milliseconds (default 7 days). */
  rollbackWindowMs?: number;
  /** Grace period before unreferenced orphan prefixes can be swept (default 6 hours). */
  orphanGracePeriodMs?: number;
  /** Force download even if active release already covers today (BRT). */
  force?: boolean;
  /** Optional hook executed immediately before conditional active.json promotion. */
  beforePromote?: () => Promise<void>;
}

export interface AppliedOverrideAudit {
  operator: string;
  reason: string;
  expectedActiveVersionId: string | null;
  expectedRawSha256: string;
  expectedLatestBaseDate: string;
}

export interface RefreshReport {
  status: "published" | "unchanged" | "skipped_fresh" | "rejected_older";
  versionId: string | null;
  previousVersionId: string | null;
  latestBaseDate: string | null;
  rowCount: number;
  bondCount: number;
  currentCount: number;
  missingCurrentBonds: TesouroMissingBond[];
  rawBytes: number;
  rawSha256: string | null;
  spillFlushes: number;
  spillObjectsWritten: number;
  r2PutCount: number;
  r2GetCount: number;
  r2HeadCount: number;
  r2DeleteCount: number;
  cleanedVersions: string[];
  cleanedOrphans: string[];
  overrideApplied?: AppliedOverrideAudit | null;
  elapsedMs: number;
  warning?: string;
  reason?: string;
}

class RetryableDownloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RetryableDownloadError";
  }
}

interface R2Metrics {
  put: number;
  get: number;
  head: number;
  del: number;
}

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseIsoDateUtcMs(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  return Math.round(
    (parseIsoDateUtcMs(toIso) - parseIsoDateUtcMs(fromIso)) / MS_PER_DAY,
  );
}

function isSemiAnnualCouponBond(bondType: string): boolean {
  const normalized = bondType
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return normalized.includes("juros semestrais");
}

/**
 * Returns calendar days (>= 0) from `baseDate` until the next semi-annual
 * coupon payment date derived from `maturityDate` (same month/day and 6 months offset).
 */
function daysUntilNextSemiAnnualCoupon(
  baseDate: string,
  maturityDate: string,
): number {
  const baseMs = parseIsoDateUtcMs(baseDate);
  const baseYear = Number(baseDate.slice(0, 4));
  const matMonth = Number(maturityDate.slice(5, 7)); // 1..12
  const matDay = Number(maturityDate.slice(8, 10)); // 1..31
  const otherMonth = ((matMonth - 1 + 6) % 12) + 1;
  const months = [matMonth, otherMonth];

  let best = Number.POSITIVE_INFINITY;
  for (const year of [baseYear, baseYear + 1]) {
    for (const month of months) {
      const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const clampedDay = Math.min(matDay, lastDayOfMonth);
      const couponMs = Date.UTC(year, month - 1, clampedDay);
      const diff = Math.round((couponMs - baseMs) / MS_PER_DAY);
      if (diff >= 0 && diff < best) {
        best = diff;
      }
    }
  }
  return best;
}

/**
 * True when a bond is matured, within `nearMaturityDays` of maturity, or a
 * semi-annual coupon bond (`com Juros Semestrais`) within `nearMaturityDays`
 * of a semi-annual coupon date. Exempt bonds are not required to appear on
 * `latestBaseDate`, but their complete prior history is still strictly required.
 */
function isBondExemptFromLatestQuote(
  bond: { type: string; maturityDate: string },
  latestBaseDate: string,
  nearMaturityDays: number,
): boolean {
  if (diffIsoDays(latestBaseDate, bond.maturityDate) <= nearMaturityDays) {
    return true;
  }
  if (isSemiAnnualCouponBond(bond.type)) {
    if (
      daysUntilNextSemiAnnualCoupon(latestBaseDate, bond.maturityDate) <=
      nearMaturityDays
    ) {
      return true;
    }
  }
  return false;
}

function parsePositiveFloat(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createVersionId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const suffix = randomBytes(4).toString("hex");
  return `${stamp}-${suffix}`;
}

function bucketForBondId(bondId: string, bucketCount: number): number {
  let hash = 2166136261;
  for (let i = 0; i < bondId.length; i++) {
    hash ^= bondId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % bucketCount;
}

function normalizeHeader(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function parseBrDate(value: string, label: string, lineNumber: number): string {
  const trimmed = value.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 3) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}: expected DD/MM/YYYY`,
    );
  }
  const [dayStr, monthStr, yearStr] = parts;
  if (
    dayStr!.length !== 2 ||
    monthStr!.length !== 2 ||
    yearStr!.length !== 4
  ) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}: expected DD/MM/YYYY`,
    );
  }
  const iso = `${yearStr}-${monthStr}-${dayStr}`;
  if (!isValidIsoDate(iso)) {
    throw new Error(
      `Invalid calendar ${label} "${trimmed}" at CSV line ${lineNumber}`,
    );
  }
  return iso;
}

function parseBrCurrency(
  value: string,
  label: string,
  lineNumber: number,
): number {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(
      `Missing ${label} at CSV line ${lineNumber}: blank financial values are not allowed (explicit "0,00" is required for zero).`,
    );
  }
  const cleaned = trimmed.replace(/^R\$\s?/i, "").trim();
  if (!BR_CURRENCY_RE.test(cleaned)) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}`,
    );
  }
  const num = Number(cleaned.replace(/\./g, "").replace(",", "."));
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}`,
    );
  }
  return num;
}

function parseBrPercent(
  value: string,
  label: string,
  lineNumber: number,
): number {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(
      `Missing ${label} at CSV line ${lineNumber}: blank financial values are not allowed (explicit "0,00" is required for zero).`,
    );
  }
  const cleaned = trimmed.replace(/%$/, "").trim();
  if (!BR_PERCENT_RE.test(cleaned)) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}`,
    );
  }
  const num = Number(cleaned.replace(/\./g, "").replace(",", "."));
  if (!Number.isFinite(num)) {
    throw new Error(
      `Invalid ${label} "${trimmed}" at CSV line ${lineNumber}`,
    );
  }
  return num;
}

// ---------------------------------------------------------------------------
// Streaming UTF-8 (with BOM) / Windows-1252 decoder
// ---------------------------------------------------------------------------

function concatUint8Arrays(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Splits off any trailing incomplete UTF-8 multi-byte sequence (1–3 bytes)
 * so we can test strict UTF-8 decoding on the complete prefix without losing
 * characters across arbitrary stream chunk boundaries.
 */
function splitIncompleteUtf8Tail(bytes: Uint8Array): {
  complete: Uint8Array;
  tail: Uint8Array;
} {
  const len = bytes.byteLength;
  if (len === 0) return { complete: bytes, tail: new Uint8Array(0) };

  const minStart = Math.max(0, len - 3);
  for (let i = len - 1; i >= minStart; i--) {
    const b = bytes[i]!;
    if ((b & 0x80) === 0) {
      // ASCII byte -> everything up to here is complete
      return { complete: bytes, tail: new Uint8Array(0) };
    }
    if ((b & 0xc0) !== 0x80) {
      // Leading byte of a multi-byte UTF-8 sequence
      let expected = 0;
      if ((b & 0xe0) === 0xc0) expected = 2;
      else if ((b & 0xf0) === 0xe0) expected = 3;
      else if ((b & 0xf8) === 0xf0) expected = 4;
      else return { complete: bytes, tail: new Uint8Array(0) };

      const available = len - i;
      if (available < expected) {
        return {
          complete: bytes.subarray(0, i),
          tail: bytes.slice(i),
        };
      }
      return { complete: bytes, tail: new Uint8Array(0) };
    }
  }
  return { complete: bytes, tail: new Uint8Array(0) };
}

class AdaptiveCsvTextDecoder {
  private readonly utf8Fatal = new TextDecoder("utf-8", { fatal: true });
  private readonly win1252 = new TextDecoder("windows-1252");
  private encoding: "utf-8" | "windows-1252" = "utf-8";
  private bomChecked = false;
  private carry: Uint8Array = new Uint8Array(0);

  decode(chunk: Uint8Array, isFinal = false): string {
    let data = concatUint8Arrays(this.carry, chunk);
    this.carry = new Uint8Array(0);

    if (!this.bomChecked) {
      if (!isFinal && data.byteLength < 3) {
        this.carry = data.slice();
        return "";
      }
      this.bomChecked = true;
      if (
        data.byteLength >= 3 &&
        data[0] === 0xef &&
        data[1] === 0xbb &&
        data[2] === 0xbf
      ) {
        data = data.subarray(3);
      }
    }

    if (data.byteLength === 0) return "";

    if (this.encoding === "windows-1252") {
      return this.win1252.decode(data);
    }

    let toDecode = data;
    if (!isFinal) {
      const split = splitIncompleteUtf8Tail(data);
      toDecode = split.complete;
      this.carry = split.tail;
    }

    if (toDecode.byteLength === 0) return "";

    try {
      return this.utf8Fatal.decode(toDecode);
    } catch {
      this.encoding = "windows-1252";
      const all = concatUint8Arrays(toDecode, this.carry);
      this.carry = new Uint8Array(0);
      return this.win1252.decode(all);
    }
  }
}

// ---------------------------------------------------------------------------
// Streaming delimiter-aware RFC-4180 CSV parser
// ---------------------------------------------------------------------------

class StreamingCsvParser {
  private readonly delimiter: string;
  private readonly onRecord: (fields: string[], lineNumber: number) => void;
  private inQuotes = false;
  private quoteJustClosed = false;
  private fieldQuoted = false;
  private fieldStart = true;
  private currentField = "";
  private currentRow: string[] = [];
  private lineNumber = 1;
  private recordStartLine = 1;
  private pendingCr = false;

  constructor(
    delimiter: string,
    onRecord: (fields: string[], lineNumber: number) => void,
  ) {
    this.delimiter = delimiter;
    this.onRecord = onRecord;
  }

  private pushField(): void {
    const value = this.fieldQuoted
      ? this.currentField
      : this.currentField.trim();
    this.currentRow.push(value);
    this.currentField = "";
    this.fieldQuoted = false;
    this.quoteJustClosed = false;
    this.fieldStart = true;
  }

  private emitRow(): void {
    this.pushField();
    const row = this.currentRow;
    const startLine = this.recordStartLine;
    this.currentRow = [];
    this.recordStartLine = this.lineNumber;
    const isEmpty = row.length === 1 && row[0] === "";
    if (!isEmpty) {
      this.onRecord(row, startLine);
    }
  }

  feed(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;

      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === "\n") continue;
      }

      if (this.inQuotes) {
        if (ch === '"') {
          this.inQuotes = false;
          this.quoteJustClosed = true;
        } else {
          if (ch === "\n") this.lineNumber++;
          this.currentField += ch;
        }
        continue;
      }

      if (this.quoteJustClosed) {
        if (ch === '"') {
          // Escaped quote "" inside quoted field
          this.currentField += '"';
          this.inQuotes = true;
          this.quoteJustClosed = false;
          continue;
        }
        if (ch === this.delimiter) {
          this.pushField();
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          this.lineNumber++;
          if (ch === "\r") this.pendingCr = true;
          this.emitRow();
          continue;
        }
        if (ch === " " || ch === "\t") {
          // Ignore trailing whitespace after closing quote
          continue;
        }
        throw new Error(
          `Malformed quoted field at CSV line ${this.lineNumber}: unexpected character "${ch}"`,
        );
      }

      if (this.fieldStart && ch === '"') {
        this.inQuotes = true;
        this.fieldQuoted = true;
        this.fieldStart = false;
        continue;
      }

      if (ch === this.delimiter) {
        this.pushField();
        continue;
      }

      if (ch === "\r" || ch === "\n") {
        this.lineNumber++;
        if (ch === "\r") this.pendingCr = true;
        this.emitRow();
        continue;
      }

      if (this.fieldStart && (ch === " " || ch === "\t")) {
        // Leading whitespace before potential quote or unquoted value
        continue;
      }

      this.fieldStart = false;
      this.currentField += ch;
    }
  }

  finish(): void {
    if (this.inQuotes) {
      throw new Error(
        `Malformed CSV: unclosed quoted field starting at line ${this.recordStartLine}`,
      );
    }
    if (
      this.currentRow.length > 0 ||
      this.currentField.length > 0 ||
      this.fieldQuoted
    ) {
      throw new Error(
        `Truncated or unterminated Tesouro CSV: final record starting at line ${this.recordStartLine} is missing a trailing newline.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Streaming raw R2 uploader (single PUT < 5 MiB, multipart >= 5 MiB)
// ---------------------------------------------------------------------------

class StreamingRawUploader {
  private readonly bucket: R2Bucket;
  private readonly key: string;
  private readonly partSize: number;
  private readonly metrics: R2Metrics;
  private readonly customMetadata?: Record<string, string>;
  private readonly sha256 = createHash("sha256");
  private readonly chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private totalBytes = 0;
  private multipart: R2MultipartUpload | null = null;
  private readonly uploadedParts: R2UploadedPart[] = [];
  private nextPartNumber = 1;
  private completed = false;

  constructor(
    bucket: R2Bucket,
    key: string,
    partSize: number,
    metrics: R2Metrics,
    customMetadata?: Record<string, string>,
  ) {
    this.bucket = bucket;
    this.key = key;
    this.partSize = partSize;
    this.metrics = metrics;
    this.customMetadata = customMetadata;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  private drainBuffer(byteCount: number): Uint8Array {
    const out = new Uint8Array(byteCount);
    let offset = 0;
    while (offset < byteCount && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const needed = byteCount - offset;
      if (head.byteLength <= needed) {
        out.set(head, offset);
        offset += head.byteLength;
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, needed), offset);
        this.chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.bufferedBytes -= byteCount;
    return out;
  }

  async append(chunk: Uint8Array): Promise<void> {
    if (chunk.byteLength === 0) return;
    this.sha256.update(chunk);
    this.totalBytes += chunk.byteLength;
    this.chunks.push(chunk.slice());
    this.bufferedBytes += chunk.byteLength;

    while (this.bufferedBytes >= this.partSize) {
      if (!this.multipart) {
        this.multipart = await this.bucket.createMultipartUpload(this.key, {
          httpMetadata: { contentType: "text/csv; charset=utf-8" },
          ...(this.customMetadata ? { customMetadata: this.customMetadata } : {}),
        });
      }
      const partBytes = this.drainBuffer(this.partSize);
      const part = await this.multipart.uploadPart(
        this.nextPartNumber++,
        partBytes,
      );
      this.metrics.put++;
      this.uploadedParts.push(part);
    }
  }

  async complete(): Promise<{ rawBytes: number; rawSha256: string }> {
    const rawSha256 = this.sha256.digest("hex");
    if (this.multipart) {
      if (this.bufferedBytes > 0) {
        const tail = this.drainBuffer(this.bufferedBytes);
        const part = await this.multipart.uploadPart(
          this.nextPartNumber++,
          tail,
        );
        this.metrics.put++;
        this.uploadedParts.push(part);
      }
      await this.multipart.complete(this.uploadedParts);
      this.metrics.put++;
      this.multipart = null;
    } else {
      const body = this.drainBuffer(this.bufferedBytes);
      await this.bucket.put(this.key, body, {
        httpMetadata: { contentType: "text/csv; charset=utf-8" },
        ...(this.customMetadata ? { customMetadata: this.customMetadata } : {}),
      });
      this.metrics.put++;
    }
    this.completed = true;
    return { rawBytes: this.totalBytes, rawSha256 };
  }

  async abort(): Promise<void> {
    if (this.completed) return;
    if (this.multipart) {
      try {
        await this.multipart.abort();
      } catch {
        // Best-effort multipart abort during error cleanup
      }
      this.multipart = null;
    }
  }
}

// ---------------------------------------------------------------------------
// R2 helper utilities
// ---------------------------------------------------------------------------

async function deletePrefix(
  bucket: R2Bucket,
  prefix: string,
  metrics: R2Metrics,
): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 500 });
    if (listed.objects.length > 0) {
      const keys = listed.objects.map((o) => o.key);
      await bucket.delete(keys);
      metrics.del += keys.length;
      deleted += keys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return deleted;
}

async function readExistingActive(
  bucket: R2Bucket,
  metrics: R2Metrics,
): Promise<{ manifest: TesouroManifest; etag: string } | null> {
  const object = await bucket.get(TESOURO_ACTIVE_KEY);
  metrics.get++;
  if (!object) return null;
  const parsed = tesouroManifestSchema.safeParse(JSON.parse(await object.text()));
  if (!parsed.success) {
    throw new Error(
      `Existing ${TESOURO_ACTIVE_KEY} failed schema validation: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  }
  return { manifest: parsed.data, etag: object.etag };
}

function isVersionReferencedByManifest(
  manifest: TesouroManifest,
  versionId: string,
): boolean {
  return (
    manifest.versionId === versionId ||
    manifest.previousVersionId === versionId ||
    manifest.retainedVersions.some((entry) => entry.versionId === versionId)
  );
}

/**
 * True only when a manifest's `latestBaseDate` is in the future relative to
 * both `todaySaoPaulo` AND the São Paulo date of its own `publishedAt`
 * timestamp. This distinguishes a poisoned future-dated release from a
 * legitimately newer concurrent release running on a later clock.
 */
function isManifestFuturePoisoned(
  manifest: TesouroManifest,
  todaySaoPaulo: string,
): boolean {
  if (manifest.latestBaseDate <= todaySaoPaulo) return false;
  const publishedSaoPaulo = getSaoPauloDateParts(
    new Date(manifest.publishedAt),
  ).isoDate;
  return manifest.latestBaseDate > publishedSaoPaulo;
}

/**
 * Deletes a candidate version prefix ONLY after re-reading `active.json` and
 * confirming that the candidate is neither active, previous, nor retained.
 * Fails safe on unreadable/ambiguous `active.json` reads by keeping objects.
 */
async function safeDeleteCandidatePrefix(
  bucket: R2Bucket,
  versionId: string,
  versionPrefix: string,
  metrics: R2Metrics,
): Promise<number> {
  let active: { manifest: TesouroManifest; etag: string } | null;
  try {
    active = await readExistingActive(bucket, metrics);
  } catch {
    return 0;
  }
  if (active && isVersionReferencedByManifest(active.manifest, versionId)) {
    return 0;
  }
  return deletePrefix(bucket, versionPrefix, metrics);
}

async function cleanupExpiredVersions(
  bucket: R2Bucket,
  activeManifest: TesouroManifest,
  activeEtag: string,
  now: Date,
  metrics: R2Metrics,
): Promise<string[]> {
  const nowMs = now.getTime();
  const expired: TesouroRetainedVersion[] = [];
  const kept: TesouroRetainedVersion[] = [];

  for (const entry of activeManifest.retainedVersions) {
    const isProtected =
      entry.versionId === activeManifest.versionId ||
      entry.versionId === activeManifest.previousVersionId;
    const isExpired = Date.parse(entry.retainUntil) <= nowMs;
    if (!isProtected && isExpired) {
      expired.push(entry);
    } else {
      kept.push(entry);
    }
  }

  if (expired.length === 0) return [];

  const cleanedIds: string[] = [];
  for (const entry of expired) {
    await deletePrefix(
      bucket,
      `${TESOURO_VERSIONS_PREFIX}${entry.versionId}/`,
      metrics,
    );
    cleanedIds.push(entry.versionId);
  }

  // Conditionally prune cleaned version IDs from active.json (non-fatal on race).
  const updatedManifest: TesouroManifest = {
    ...activeManifest,
    retainedVersions: kept,
  };
  await bucket.put(TESOURO_ACTIVE_KEY, JSON.stringify(updatedManifest), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagMatches: activeEtag },
  });
  metrics.put++;

  return cleanedIds;
}

/**
 * Safely sweeps expired unreferenced `versions/<id>/` orphan prefixes left by
 * crashed/evicted Workers. Never touches active, previous, retained, current-run,
 * or recent prefixes (within `orphanGracePeriodMs`), and fails safe if
 * `active.json` cannot be read.
 */
async function sweepExpiredOrphanVersions(
  bucket: R2Bucket,
  now: Date,
  orphanGracePeriodMs: number,
  excludeVersionId: string | null,
  metrics: R2Metrics,
): Promise<string[]> {
  let initialActive: { manifest: TesouroManifest; etag: string } | null;
  try {
    initialActive = await readExistingActive(bucket, metrics);
  } catch {
    return [];
  }
  if (!initialActive) return [];

  const latestTimestampByVersion = new Map<string, number>();
  const nowMs = now.getTime();
  const isRealWallClock = Math.abs(nowMs - Date.now()) < 60_000;
  let cursor: string | undefined;

  do {
    const listed = await bucket.list({
      prefix: TESOURO_VERSIONS_PREFIX,
      cursor,
      limit: 500,
      include: ["customMetadata"],
    });
    for (const obj of listed.objects) {
      const rest = obj.key.slice(TESOURO_VERSIONS_PREFIX.length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx <= 0) continue;
      const candidateId = rest.slice(0, slashIdx);

      const uploadedMs = obj.uploaded ? obj.uploaded.getTime() : nowMs;
      const metaStartedRaw = obj.customMetadata?.ingestStartedAt;
      const metaStartedMs =
        typeof metaStartedRaw === "string"
          ? Date.parse(metaStartedRaw)
          : Number.NaN;

      const objTimestampMs = Number.isFinite(metaStartedMs)
        ? isRealWallClock
          ? Math.max(metaStartedMs, uploadedMs)
          : metaStartedMs
        : uploadedMs;

      const prev = latestTimestampByVersion.get(candidateId);
      if (prev === undefined || objTimestampMs > prev) {
        latestTimestampByVersion.set(candidateId, objTimestampMs);
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  const candidates: string[] = [];
  for (const [candidateId, latestMs] of latestTimestampByVersion) {
    if (candidateId === excludeVersionId) continue;
    if (isVersionReferencedByManifest(initialActive.manifest, candidateId)) {
      continue;
    }
    if (nowMs - latestMs >= orphanGracePeriodMs) {
      candidates.push(candidateId);
    }
  }

  if (candidates.length === 0) return [];

  // Re-read active.json right before deleting to protect concurrent promotions.
  let verifiedActive: { manifest: TesouroManifest; etag: string } | null;
  try {
    verifiedActive = await readExistingActive(bucket, metrics);
  } catch {
    return [];
  }
  if (!verifiedActive) return [];

  const swept: string[] = [];
  for (const candidateId of candidates.sort()) {
    if (isVersionReferencedByManifest(verifiedActive.manifest, candidateId)) {
      continue;
    }
    await deletePrefix(
      bucket,
      `${TESOURO_VERSIONS_PREFIX}${candidateId}/`,
      metrics,
    );
    swept.push(candidateId);
  }
  return swept;
}

async function withNetworkTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  controller: AbortController,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opPromise = operation();
  // Prevent unhandled rejection if timeout wins the race before opPromise settles.
  opPromise.catch(() => {});
  try {
    return await Promise.race([
      opPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutError = new RetryableDownloadError(
            `Tesouro CSV ${label} timed out after ${timeoutMs}ms.`,
          );
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface OperatorOverrideRecord {
  override: TesouroHistoryCorrectionOverride;
  status: "active" | "expired";
}

async function readOperatorOverride(
  bucket: R2Bucket,
  now: Date,
  metrics: R2Metrics,
): Promise<OperatorOverrideRecord | null> {
  const object = await bucket.get(TESOURO_OVERRIDE_KEY);
  metrics.get++;
  if (!object) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(await object.text());
  } catch (error) {
    throw new Error(
      `Invalid JSON in operator override ${TESOURO_OVERRIDE_KEY}: ${error instanceof Error ? error.message : String(error)}. Fix or delete this object before retrying.`,
    );
  }

  const parsed = tesouroHistoryCorrectionOverrideSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(
      `Invalid operator override schema at ${TESOURO_OVERRIDE_KEY}: ${parsed.error.issues[0]?.message ?? "invalid"}. Fix or delete this object before retrying.`,
    );
  }

  const expiresMs = Date.parse(parsed.data.expiresAt);
  const nowMs = now.getTime();
  if (expiresMs <= nowMs) {
    return { override: parsed.data, status: "expired" };
  }
  if (expiresMs - nowMs > MAX_TESOURO_OVERRIDE_TTL_MS) {
    throw new Error(
      `Operator override at ${TESOURO_OVERRIDE_KEY} exceeds the maximum 72-hour one-time window (expiresAt=${parsed.data.expiresAt}). Use a short-lived expiry instead of a persistent bypass.`,
    );
  }

  return { override: parsed.data, status: "active" };
}

function doesOverrideMatchPreDownload(
  record: OperatorOverrideRecord | null,
  sourceUrl: string,
  activeVersionId: string | null,
): boolean {
  if (!record || record.status !== "active") return false;
  return (
    record.override.expectedSourceUrl === sourceUrl &&
    record.override.expectedActiveVersionId === activeVersionId
  );
}

function doesOverrideMatchCandidate(
  record: OperatorOverrideRecord | null,
  params: {
    sourceUrl: string;
    activeVersionId: string | null;
    rawSha256: string;
    latestBaseDate: string;
  },
): boolean {
  if (!record || record.status !== "active") return false;
  const o = record.override;
  return (
    o.expectedSourceUrl === params.sourceUrl &&
    o.expectedActiveVersionId === params.activeVersionId &&
    o.expectedRawSha256 === params.rawSha256 &&
    o.expectedLatestBaseDate === params.latestBaseDate
  );
}

async function deleteOperatorOverrideBestEffort(
  bucket: R2Bucket,
  metrics: R2Metrics,
): Promise<void> {
  try {
    await bucket.delete(TESOURO_OVERRIDE_KEY);
    metrics.del++;
  } catch {
    // Best-effort cleanup: expectedActiveVersionId + expiresAt prevent reuse even if delete fails.
  }
}

async function cleanupStaleOverrideIfNeeded(
  bucket: R2Bucket,
  record: OperatorOverrideRecord | null,
  currentActiveVersionId: string | null,
  metrics: R2Metrics,
): Promise<void> {
  if (!record) return;
  const isStale =
    record.status === "expired" ||
    record.override.expectedActiveVersionId !== currentActiveVersionId;
  if (isStale) {
    await deleteOperatorOverrideBestEffort(bucket, metrics);
  }
}

async function readBondBaseDates(
  bucket: R2Bucket,
  key: string,
  metrics: R2Metrics,
): Promise<Set<string>> {
  const object = await bucket.get(key);
  metrics.get++;
  if (!object) {
    throw new Error(
      `Cannot verify prior Tesouro bond history coverage: missing R2 object ${key}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await object.text());
  } catch (error) {
    throw new Error(
      `Cannot verify prior Tesouro bond history coverage: invalid JSON in ${key}: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Cannot verify prior Tesouro bond history coverage: ${key} is not a JSON array.`,
    );
  }
  const dates = new Set<string>();
  for (const row of parsed) {
    const baseDate =
      row && typeof row === "object" && "baseDate" in row
        ? (row as { baseDate?: unknown }).baseDate
        : undefined;
    if (typeof baseDate !== "string" || !isValidIsoDate(baseDate)) {
      throw new Error(
        `Cannot verify prior Tesouro bond history coverage: invalid baseDate entry in ${key}.`,
      );
    }
    dates.add(baseDate);
  }
  return dates;
}

function assertExactPriorDateCoverage(
  prevBond: TesouroBondManifestEntry,
  prevDates: Set<string>,
  candDates: Set<string>,
  diagnosticSuffix: string,
): void {
  const missing: string[] = [];
  for (const d of prevDates) {
    if (!candDates.has(d)) {
      missing.push(d);
    }
  }
  if (missing.length > 0) {
    missing.sort();
    throw new Error(
      `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): missing ${missing.length} previously published baseDate(s) (first missing: ${missing[0]}). ${diagnosticSuffix}`,
    );
  }
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function evaluateCandidateLatestCoverage(
  candidate: {
    latestBaseDate: string;
    rawSha256: string;
    currentCount: number;
    bonds: readonly TesouroBondManifestEntry[];
  },
  activeManifest: TesouroManifest | null,
  previousFileBaseDate: string,
  previousFileDateBondIds: ReadonlySet<string>,
  options: {
    minCurrentCoverageRatio: number;
    nearMaturityDays: number;
    allowMissingCurrentQuotes: boolean;
    acknowledgedBondIds: ReadonlySet<string>;
  },
): TesouroMissingBond[] {
  const diagnosticSuffix = `[candidate latestBaseDate=${candidate.latestBaseDate}, rawSha256=${candidate.rawSha256}, activeVersionId=${activeManifest?.versionId ?? "none"}]`;
  const candidateById = new Map(candidate.bonds.map((b) => [b.id, b]));
  const prevMissingById = new Map(
    (activeManifest?.missingCurrentBonds ?? []).map((m) => [m.id, m]),
  );

  // Build the full set of unmatured bonds expected to have a quote on
  // candidate.latestBaseDate:
  // - Every unmatured bond quoted on activeManifest.latestBaseDate
  // - Every previously missing unmatured bond carried forward in
  //   activeManifest.missingCurrentBonds (prevents compounding losses and
  //   enforces return once coupon windows end)
  // - On initial publish (or when the CSV introduces intermediate days beyond
  //   activeManifest.latestBaseDate), every unmatured bond quoted on
  //   previousFileBaseDate
  // Minus any bond explicitly acknowledged by a scoped one-time override.
  const expectedById = new Map<
    string,
    { id: string; type: string; maturityDate: string }
  >();

  if (activeManifest) {
    for (const prevBond of activeManifest.bonds) {
      const wasExpected =
        prevBond.maxBaseDate === activeManifest.latestBaseDate ||
        prevMissingById.has(prevBond.id);
      if (!wasExpected) continue;
      if (prevBond.maturityDate <= candidate.latestBaseDate) continue;
      if (options.acknowledgedBondIds.has(prevBond.id)) continue;
      expectedById.set(prevBond.id, prevBond);
    }

    if (
      previousFileBaseDate &&
      previousFileBaseDate > activeManifest.latestBaseDate
    ) {
      for (const candBond of candidate.bonds) {
        if (!previousFileDateBondIds.has(candBond.id)) continue;
        if (candBond.maturityDate <= candidate.latestBaseDate) continue;
        if (options.acknowledgedBondIds.has(candBond.id)) continue;
        if (!expectedById.has(candBond.id)) {
          expectedById.set(candBond.id, candBond);
        }
      }
    }
  } else if (previousFileBaseDate) {
    for (const candBond of candidate.bonds) {
      if (!previousFileDateBondIds.has(candBond.id)) continue;
      if (candBond.maturityDate <= candidate.latestBaseDate) continue;
      if (options.acknowledgedBondIds.has(candBond.id)) continue;
      expectedById.set(candBond.id, candBond);
    }
  }

  // Enforce current-quote coverage against ALL expected non-exempt bonds
  // (including previously missing bonds and coupon bonds whose coupon window
  // has now passed), unless an operator override explicitly allows it.
  if (!options.allowMissingCurrentQuotes) {
    const expectedNonExempt: Array<{
      id: string;
      type: string;
      maturityDate: string;
    }> = [];
    for (const expectedBond of expectedById.values()) {
      if (
        !isBondExemptFromLatestQuote(
          expectedBond,
          candidate.latestBaseDate,
          options.nearMaturityDays,
        )
      ) {
        expectedNonExempt.push(expectedBond);
      }
    }

    if (expectedNonExempt.length > 0) {
      let covered = 0;
      for (const expectedBond of expectedNonExempt) {
        const candBond = candidateById.get(expectedBond.id);
        if (candBond && candBond.maxBaseDate === candidate.latestBaseDate) {
          covered++;
        }
      }
      const minRequiredCurrent = Math.ceil(
        expectedNonExempt.length * options.minCurrentCoverageRatio,
      );
      if (
        covered < minRequiredCurrent ||
        candidate.currentCount < minRequiredCurrent
      ) {
        throw new Error(
          `Tesouro CSV current quotes coverage regression: only ${covered}/${expectedNonExempt.length} expected non-exempt bonds quoted on ${candidate.latestBaseDate} (total current quotes: ${candidate.currentCount}, required at least ${minRequiredCurrent}). ${diagnosticSuffix}`,
        );
      }
    }
  }

  // Persist every expected unmatured bond (including coupon-window and
  // near-maturity bonds until they actually return, mature, or are operator-
  // acknowledged) that has no quote on candidate.latestBaseDate.
  const missingCurrentBonds: TesouroMissingBond[] = [];
  for (const candBond of candidate.bonds) {
    if (!expectedById.has(candBond.id)) continue;
    if (candBond.maxBaseDate === candidate.latestBaseDate) continue;
    if (candBond.maturityDate <= candidate.latestBaseDate) continue;
    const prevMissing = prevMissingById.get(candBond.id);
    const firstMissingDate =
      prevMissing && candBond.maxBaseDate < prevMissing.firstMissingDate
        ? prevMissing.firstMissingDate
        : candidate.latestBaseDate;
    missingCurrentBonds.push({
      id: candBond.id,
      type: candBond.type,
      maturityDate: candBond.maturityDate,
      lastBaseDate: candBond.maxBaseDate,
      firstMissingDate,
    });
  }

  return missingCurrentBonds;
}

function doesOverrideAcknowledgeExistingMissing(
  overrideMatched: boolean,
  overrideRecord: OperatorOverrideRecord | null,
  activeManifest: TesouroManifest,
): boolean {
  if (!overrideMatched || !overrideRecord) return false;
  const ackIds = overrideRecord.override.acknowledgeMissingBondIds;
  if (!ackIds || ackIds.length === 0) return false;
  const existingMissing = activeManifest.missingCurrentBonds ?? [];
  if (existingMissing.length === 0) return false;
  const ackSet = new Set(ackIds);
  return existingMissing.some((m) => ackSet.has(m.id));
}

async function validateReleaseAgainstActive(
  bucket: R2Bucket,
  candidate: {
    latestBaseDate: string;
    rawSha256: string;
    rowCount: number;
    currentCount: number;
    bonds: readonly TesouroBondManifestEntry[];
  },
  activeManifest: TesouroManifest,
  previousFileBaseDate: string,
  previousFileDateBondIds: ReadonlySet<string>,
  options: {
    minCoverageRatio: number;
    minCurrentCoverageRatio: number;
    nearMaturityDays: number;
    allowHistoryReduction: boolean;
    allowMissingCurrentQuotes: boolean;
    acknowledgedBondIds: ReadonlySet<string>;
    verifiedDateSetsAgainstVersionId: string | null;
  },
  metrics: R2Metrics,
): Promise<{
  verifiedDateSets: boolean;
  missingCurrentBonds: TesouroMissingBond[];
}> {
  const diagnosticSuffix = `[candidate latestBaseDate=${candidate.latestBaseDate}, rawSha256=${candidate.rawSha256}, activeVersionId=${activeManifest.versionId}]`;
  const candidateById = new Map(candidate.bonds.map((b) => [b.id, b]));
  let verifiedDateSets =
    options.verifiedDateSetsAgainstVersionId === activeManifest.versionId;

  if (!options.allowHistoryReduction) {
    const minExpectedRows = Math.max(
      activeManifest.rowCount,
      Math.floor(activeManifest.rowCount * options.minCoverageRatio),
    );
    if (candidate.rowCount < minExpectedRows) {
      throw new Error(
        `Tesouro CSV row coverage regression: parsed ${candidate.rowCount} rows, expected at least ${minExpectedRows} (previous active had ${activeManifest.rowCount}). ${diagnosticSuffix}`,
      );
    }

    for (const prevBond of activeManifest.bonds) {
      const candBond = candidateById.get(prevBond.id);
      if (!candBond) {
        throw new Error(
          `Tesouro CSV coverage regression: missing previously active bond "${prevBond.type}" (${prevBond.id}). ${diagnosticSuffix}`,
        );
      }
      if (candBond.rowCount < prevBond.rowCount) {
        throw new Error(
          `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): rowCount dropped from ${prevBond.rowCount} to ${candBond.rowCount}. ${diagnosticSuffix}`,
        );
      }
      if (candBond.minBaseDate > prevBond.minBaseDate) {
        throw new Error(
          `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): minBaseDate regressed from ${prevBond.minBaseDate} to ${candBond.minBaseDate}. ${diagnosticSuffix}`,
        );
      }
      if (candBond.maxBaseDate < prevBond.maxBaseDate) {
        throw new Error(
          `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): maxBaseDate regressed from ${prevBond.maxBaseDate} to ${candBond.maxBaseDate}. ${diagnosticSuffix}`,
        );
      }
    }

    // Verify exact per-bond prior date-set coverage in bounded-memory batches
    // whenever activeManifest differs from the version already verified during finalization.
    if (!verifiedDateSets) {
      await mapWithConcurrency(
        activeManifest.bonds,
        MAX_VERIFY_CONCURRENCY,
        async (prevBond) => {
          const candBond = candidateById.get(prevBond.id)!;
          const [prevDates, candDates] = await Promise.all([
            readBondBaseDates(bucket, prevBond.historyKey, metrics),
            readBondBaseDates(bucket, candBond.historyKey, metrics),
          ]);
          assertExactPriorDateCoverage(
            prevBond,
            prevDates,
            candDates,
            diagnosticSuffix,
          );
        },
      );
      verifiedDateSets = true;
    }
  }

  const missingCurrentBonds = evaluateCandidateLatestCoverage(
    candidate,
    activeManifest,
    previousFileBaseDate,
    previousFileDateBondIds,
    {
      minCurrentCoverageRatio: options.minCurrentCoverageRatio,
      nearMaturityDays: options.nearMaturityDays,
      allowMissingCurrentQuotes: options.allowMissingCurrentQuotes,
      acknowledgedBondIds: options.acknowledgedBondIds,
    },
  );

  return { verifiedDateSets, missingCurrentBonds };
}

type ConditionalPromoteResult =
  | { kind: "promoted"; manifest: TesouroManifest; etag: string }
  | { kind: "precondition_failed" }
  | { kind: "ambiguous_error"; error: unknown };

async function tryConditionalPromotePut(
  bucket: R2Bucket,
  candidateManifest: TesouroManifest,
  onlyIf: R2Conditional,
  versionId: string,
  metrics: R2Metrics,
): Promise<ConditionalPromoteResult> {
  try {
    const putResult = await bucket.put(
      TESOURO_ACTIVE_KEY,
      JSON.stringify(candidateManifest),
      {
        httpMetadata: { contentType: "application/json" },
        onlyIf,
      },
    );
    metrics.put++;
    if (putResult !== null) {
      return {
        kind: "promoted",
        manifest: candidateManifest,
        etag: putResult.etag,
      };
    }
    // Conditional put returned null: re-read immediately to detect commit-then-null.
    let reRead: { manifest: TesouroManifest; etag: string } | null;
    try {
      reRead = await readExistingActive(bucket, metrics);
    } catch (readError) {
      return { kind: "ambiguous_error", error: readError };
    }
    if (reRead && reRead.manifest.versionId === versionId) {
      return {
        kind: "promoted",
        manifest: reRead.manifest,
        etag: reRead.etag,
      };
    }
    return { kind: "precondition_failed" };
  } catch (putError) {
    // Conditional put threw after possible server-side or delayed commit:
    // re-read to see if it already landed, and if not, STILL treat as ambiguous
    // so candidate objects are retained for delayed orphan sweep rather than deleted.
    try {
      const reRead = await readExistingActive(bucket, metrics);
      if (reRead && reRead.manifest.versionId === versionId) {
        return {
          kind: "promoted",
          manifest: reRead.manifest,
          etag: reRead.etag,
        };
      }
    } catch {
      // Ignore re-read error; fall through to ambiguous_error below.
    }
    return { kind: "ambiguous_error", error: putError };
  }
}

// ---------------------------------------------------------------------------
// Main ingestion entry point
// ---------------------------------------------------------------------------

/**
 * Streams the Tesouro Direto CSV, validates rows and coverage, spills working
 * partitions to private R2 to bound Worker memory, verifies every referenced
 * object under `versions/<id>/`, conditionally promotes `active.json`, and
 * cleans up expired versions strictly after the rollback window.
 */
export async function refreshTesouro(
  env: Env,
  now: Date = new Date(),
  options: RefreshOptions = {},
): Promise<RefreshReport> {
  const startedAt = performance.now();
  const metrics: R2Metrics = { put: 0, get: 0, head: 0, del: 0 };

  const rawSourceUrl = env.TESOURO_SOURCE_URL?.trim();
  if (!rawSourceUrl) {
    throw new Error("TESOURO_SOURCE_URL is not configured.");
  }
  const sourceUrl: string = rawSourceUrl;

  const bucket = env.TESOURO_BUCKET;
  if (!bucket) {
    throw new Error('R2 binding "TESOURO_BUCKET" is not configured.');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const userAgent = env.TESOURO_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
  const timeoutMs =
    options.downloadTimeoutMs ??
    parsePositiveInt(
      env.TESOURO_DOWNLOAD_TIMEOUT_MS,
      DEFAULT_DOWNLOAD_TIMEOUT_MS,
    );
  const retries = parsePositiveInt(
    env.TESOURO_DOWNLOAD_RETRIES,
    DEFAULT_DOWNLOAD_RETRIES,
  );
  const maxBufferedRows =
    options.maxBufferedRows ??
    parsePositiveInt(env.TESOURO_MAX_BUFFERED_ROWS, DEFAULT_MAX_BUFFERED_ROWS);
  const spillBuckets =
    options.spillBuckets ??
    parsePositiveInt(env.TESOURO_SPILL_BUCKETS, DEFAULT_SPILL_BUCKETS);
  const multipartPartSizeBytes =
    options.multipartPartSizeBytes ?? DEFAULT_MULTIPART_PART_SIZE_BYTES;
  const minCoverageRatio =
    options.minCoverageRatio ??
    parsePositiveFloat(
      env.TESOURO_MIN_COVERAGE_RATIO,
      DEFAULT_MIN_COVERAGE_RATIO,
    );
  const minCurrentCoverageRatio =
    options.minCurrentCoverageRatio ??
    parsePositiveFloat(
      env.TESOURO_MIN_CURRENT_COVERAGE_RATIO,
      DEFAULT_MIN_CURRENT_COVERAGE_RATIO,
    );
  const nearMaturityDays =
    options.nearMaturityDays ??
    parseNonNegativeInt(
      env.TESOURO_NEAR_MATURITY_DAYS,
      DEFAULT_NEAR_MATURITY_DAYS,
    );
  const rollbackWindowMs =
    options.rollbackWindowMs ??
    parsePositiveInt(
      env.TESOURO_ROLLBACK_WINDOW_HOURS,
      DEFAULT_ROLLBACK_WINDOW_MS / (60 * 60 * 1000),
    ) *
      60 *
      60 *
      1000;
  const orphanGracePeriodMs =
    options.orphanGracePeriodMs ??
    parsePositiveInt(
      env.TESOURO_ORPHAN_GRACE_PERIOD_HOURS,
      DEFAULT_ORPHAN_GRACE_PERIOD_MS / (60 * 60 * 1000),
    ) *
      60 *
      60 *
      1000;

  const existingActive = await readExistingActive(bucket, metrics);
  const initialOverride = await readOperatorOverride(bucket, now, metrics);
  const todaySaoPaulo = getSaoPauloDateParts(now).isoDate;
  const targetBaseDate = targetIngestionBaseDate(now);
  const existingActivePoisoned = Boolean(
    existingActive &&
      isManifestFuturePoisoned(existingActive.manifest, todaySaoPaulo),
  );
  const existingActiveValidId =
    existingActive && !existingActivePoisoned
      ? existingActive.manifest.versionId
      : null;
  const overrideRequestsDownload = doesOverrideMatchPreDownload(
    initialOverride,
    sourceUrl,
    existingActiveValidId,
  );

  const existingMissingCount =
    existingActive && !existingActivePoisoned
      ? (existingActive.manifest.missingCurrentBonds?.length ?? 0)
      : 0;

  // Skip download if active release is valid (not future-poisoned), already
  // covers today's expected target date (in America/Sao_Paulo, accounting for
  // weekends and Brazilian holidays), has no missing latest-day quotes for
  // expected unmatured bonds (so later same-day runs can repair partial
  // releases), and no matching one-time operator override targets this version.
  if (
    !options.force &&
    !overrideRequestsDownload &&
    existingActive &&
    !existingActivePoisoned &&
    existingMissingCount === 0 &&
    existingActive.manifest.latestBaseDate >= targetBaseDate
  ) {
    await cleanupStaleOverrideIfNeeded(
      bucket,
      initialOverride,
      existingActive.manifest.versionId,
      metrics,
    );
    const cleanedVersions = await cleanupExpiredVersions(
      bucket,
      existingActive.manifest,
      existingActive.etag,
      now,
      metrics,
    );
    const cleanedOrphans = await sweepExpiredOrphanVersions(
      bucket,
      now,
      orphanGracePeriodMs,
      null,
      metrics,
    );
    return {
      status: "skipped_fresh",
      versionId: existingActive.manifest.versionId,
      previousVersionId: existingActive.manifest.previousVersionId,
      latestBaseDate: existingActive.manifest.latestBaseDate,
      rowCount: existingActive.manifest.rowCount,
      bondCount: existingActive.manifest.bondCount,
      currentCount: existingActive.manifest.currentCount,
      missingCurrentBonds: [],
      rawBytes: existingActive.manifest.rawBytes,
      rawSha256: existingActive.manifest.rawSha256,
      spillFlushes: 0,
      spillObjectsWritten: 0,
      r2PutCount: metrics.put,
      r2GetCount: metrics.get,
      r2HeadCount: metrics.head,
      r2DeleteCount: metrics.del,
      cleanedVersions,
      cleanedOrphans,
      overrideApplied: null,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      reason: `Active release already covers target date ${targetBaseDate}.`,
    };
  }

  const versionId = options.versionId ?? createVersionId(now);
  const versionPrefix = `${TESOURO_VERSIONS_PREFIX}${versionId}/`;
  const rawKey = `${versionPrefix}raw.csv`;
  const currentKey = `${versionPrefix}current.json`;
  const manifestKey = `${versionPrefix}manifest.json`;
  const objectCustomMetadata = { ingestStartedAt: now.toISOString() };
  const textEncoder = new TextEncoder();

  interface StreamAttemptResult {
    rawBytes: number;
    rawSha256: string;
    bucketBuffers: Map<number, Map<string, TesouroStoredBond[]>>;
    spillKeysByBucket: Map<number, string[]>;
    bondOrder: Map<string, number>;
    totalRowCount: number;
    latestBaseDate: string;
    previousFileBaseDate: string;
    spillFlushes: number;
    spillObjectsWritten: number;
  }

  let activeRawUploader: StreamingRawUploader | null = null;
  let promoted = false;
  let retainCandidateOnFailure = false;

  async function runDownloadAndParseAttempt(
    attempt: number,
  ): Promise<StreamAttemptResult> {
    const attemptSpillPrefix = `${versionPrefix}spill/a${attempt}/`;
    const rawUploader = new StreamingRawUploader(
      bucket,
      rawKey,
      multipartPartSizeBytes,
      metrics,
      objectCustomMetadata,
    );
    activeRawUploader = rawUploader;

    const bucketBuffers = new Map<number, Map<string, TesouroStoredBond[]>>();
    const spillKeysByBucket = new Map<number, string[]>();
    const bondOrder = new Map<string, number>();

    let bufferedRowCount = 0;
    let totalRowCount = 0;
    let latestBaseDate = "";
    let previousFileBaseDate = "";
    let headerValidated = false;
    let spillFlushes = 0;
    let spillObjectsWritten = 0;
    let flushSeq = 0;

    async function flushBuffersToSpill(): Promise<void> {
      const entries = [...bucketBuffers.entries()].filter(
        ([, byBond]) => byBond.size > 0,
      );
      if (entries.length === 0) return;

      const seq = ++flushSeq;
      spillFlushes++;

      await mapWithConcurrency(
        entries,
        MAX_R2_CONCURRENCY,
        async ([bucketIdx, byBond]) => {
          const lines: string[] = [];
          for (const rows of byBond.values()) {
            for (const row of rows) {
              lines.push(JSON.stringify(row));
            }
          }
          const spillKey = `${attemptSpillPrefix}b${bucketIdx}/part-${String(seq).padStart(4, "0")}.ndjson`;
          await bucket.put(spillKey, lines.join("\n"), {
            httpMetadata: { contentType: "application/x-ndjson" },
            customMetadata: objectCustomMetadata,
          });
          metrics.put++;
          spillObjectsWritten++;

          const list = spillKeysByBucket.get(bucketIdx);
          if (list) list.push(spillKey);
          else spillKeysByBucket.set(bucketIdx, [spillKey]);
        },
      );

      bucketBuffers.clear();
      bufferedRowCount = 0;
    }

    function handleRecord(fields: string[], lineNumber: number): void {
      if (!headerValidated) {
        if (fields.length < EXPECTED_HEADERS.length) {
          throw new Error(
            `Invalid Tesouro CSV header at line ${lineNumber}: expected ${EXPECTED_HEADERS.length} columns, got ${fields.length}`,
          );
        }
        for (let i = 0; i < EXPECTED_HEADERS.length; i++) {
          const normalized = normalizeHeader(fields[i]!);
          if (normalized !== EXPECTED_HEADERS[i]) {
            throw new Error(
              `Invalid Tesouro CSV header column ${i} at line ${lineNumber}: expected "${EXPECTED_HEADERS[i]}", got "${fields[i]}"`,
            );
          }
        }
        headerValidated = true;
        return;
      }

      // Reject truncated rows or unexpected trailing non-empty columns
      if (
        fields.length < EXPECTED_HEADERS.length ||
        fields
          .slice(EXPECTED_HEADERS.length)
          .some((extra) => extra.trim() !== "")
      ) {
        throw new Error(
          `Invalid column count (${fields.length}) at CSV line ${lineNumber}`,
        );
      }

      const tipoTitulo = fields[0]!.trim();
      if (!tipoTitulo) {
        throw new Error(`Missing Tipo Titulo at CSV line ${lineNumber}`);
      }

      const maturityDate = parseBrDate(
        fields[1]!,
        "Data Vencimento",
        lineNumber,
      );
      const baseDate = parseBrDate(fields[2]!, "Data Base", lineNumber);
      if (baseDate > todaySaoPaulo) {
        throw new Error(
          `Invalid future Data Base "${baseDate}" at CSV line ${lineNumber}: exceeds today in America/Sao_Paulo (${todaySaoPaulo}).`,
        );
      }

      const taxaCompra = parseBrPercent(
        fields[3]!,
        "Taxa Compra Manha",
        lineNumber,
      );
      const taxaVenda = parseBrPercent(
        fields[4]!,
        "Taxa Venda Manha",
        lineNumber,
      );
      const puCompra = parseBrCurrency(
        fields[5]!,
        "PU Compra Manha",
        lineNumber,
      );
      const puVenda = parseBrCurrency(fields[6]!, "PU Venda Manha", lineNumber);
      const puBase = parseBrCurrency(fields[7]!, "PU Base Manha", lineNumber);

      const maturityYear = maturityDate.slice(0, 4);
      const type = `${tipoTitulo} ${maturityYear}`;
      const id = generateTesouroBondId(type, maturityDate);

      const bond: TesouroStoredBond = {
        id,
        type,
        maturityDate,
        baseDate,
        taxaCompra,
        taxaVenda,
        puCompra,
        puVenda,
        puBase,
      };

      if (!bondOrder.has(id)) {
        bondOrder.set(id, bondOrder.size);
      }
      if (baseDate > latestBaseDate) {
        if (latestBaseDate) {
          previousFileBaseDate = latestBaseDate;
        }
        latestBaseDate = baseDate;
      } else if (
        baseDate < latestBaseDate &&
        baseDate > previousFileBaseDate
      ) {
        previousFileBaseDate = baseDate;
      }

      const bucketIdx = bucketForBondId(id, spillBuckets);
      let byBond = bucketBuffers.get(bucketIdx);
      if (!byBond) {
        byBond = new Map();
        bucketBuffers.set(bucketIdx, byBond);
      }
      const list = byBond.get(id);
      if (list) list.push(bond);
      else byBond.set(id, [bond]);

      bufferedRowCount++;
      totalRowCount++;
    }

    const controller = new AbortController();
    try {
      let response: Response;
      try {
        response = await withNetworkTimeout(
          () =>
            fetchImpl(sourceUrl, {
              method: "GET",
              headers: { "User-Agent": userAgent },
              signal: controller.signal,
            }),
          timeoutMs,
          controller,
          "download request",
        );
      } catch (error) {
        if (error instanceof RetryableDownloadError) throw error;
        throw new RetryableDownloadError(
          `Tesouro CSV download failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new RetryableDownloadError(
          `Tesouro CSV download failed with HTTP ${response.status} ${response.statusText}`,
        );
      }
      if (!response.body) {
        throw new RetryableDownloadError(
          "Tesouro CSV response has no readable body stream.",
        );
      }

      // Check Content-Length ONLY when the response is not content-encoded.
      const contentEncoding =
        response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
      const isUnencoded =
        contentEncoding === "" || contentEncoding === "identity";
      const contentLengthHeader =
        response.headers.get("content-length")?.trim() ?? "";
      let expectedContentLength: number | null = null;
      if (isUnencoded && contentLengthHeader !== "") {
        if (!/^\d+$/.test(contentLengthHeader)) {
          await response.body.cancel().catch(() => {});
          throw new RetryableDownloadError(
            `Invalid Content-Length header "${contentLengthHeader}" on unencoded Tesouro CSV response.`,
          );
        }
        const parsedLength = Number(contentLengthHeader);
        if (!Number.isSafeInteger(parsedLength)) {
          await response.body.cancel().catch(() => {});
          throw new RetryableDownloadError(
            `Out-of-range Content-Length header "${contentLengthHeader}" on unencoded Tesouro CSV response.`,
          );
        }
        expectedContentLength = parsedLength;
      }

      const decoder = new AdaptiveCsvTextDecoder();
      const csvParser = new StreamingCsvParser(";", handleRecord);
      const reader = response.body.getReader();
      let streamDone = false;

      try {
        while (true) {
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await withNetworkTimeout(
              () => reader.read(),
              timeoutMs,
              controller,
              "body chunk read",
            );
          } catch (error) {
            if (error instanceof RetryableDownloadError) throw error;
            throw new RetryableDownloadError(
              `Tesouro CSV body stream failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }

          const { value, done } = readResult;
          if (done) {
            streamDone = true;
            break;
          }
          if (!value || value.byteLength === 0) continue;

          // Network timeout is cleared before raw upload, CSV parsing, and spill writes.
          await rawUploader.append(value);
          const text = decoder.decode(value, false);
          if (text.length > 0) {
            csvParser.feed(text);
          }
          if (bufferedRowCount >= maxBufferedRows) {
            await flushBuffersToSpill();
          }
        }
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // Stream already cancelled/aborted
        }
      }

      if (
        expectedContentLength !== null &&
        rawUploader.getTotalBytes() !== expectedContentLength
      ) {
        throw new RetryableDownloadError(
          `Tesouro CSV transfer length mismatch: Content-Length was ${expectedContentLength} bytes, received ${rawUploader.getTotalBytes()} bytes.`,
        );
      }

      const trailingText = decoder.decode(new Uint8Array(0), true);
      if (trailingText.length > 0) {
        csvParser.feed(trailingText);
      }
      csvParser.finish();

      const { rawBytes, rawSha256 } = await rawUploader.complete();

      if (!headerValidated || totalRowCount === 0 || !latestBaseDate) {
        throw new Error(
          "Tesouro CSV contained no valid bond quote rows after header.",
        );
      }

      return {
        rawBytes,
        rawSha256,
        bucketBuffers,
        spillKeysByBucket,
        bondOrder,
        totalRowCount,
        latestBaseDate,
        previousFileBaseDate,
        spillFlushes,
        spillObjectsWritten,
      };
    } catch (attemptError) {
      await rawUploader.abort();
      try {
        await deletePrefix(bucket, attemptSpillPrefix, metrics);
        await bucket.delete(rawKey);
        metrics.del++;
      } catch {
        // Best-effort per-attempt cleanup; outer catch also protects cleanup.
      }
      throw attemptError;
    }
  }

  try {
    let parsed: StreamAttemptResult | null = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        parsed = await runDownloadAndParseAttempt(attempt);
        break;
      } catch (error) {
        if (error instanceof RetryableDownloadError && attempt < retries) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw error;
      }
    }

    if (!parsed) {
      throw new Error("Tesouro CSV download did not complete.");
    }

    const {
      rawBytes,
      rawSha256,
      bucketBuffers,
      spillKeysByBucket,
      bondOrder,
      totalRowCount,
      latestBaseDate,
      previousFileBaseDate,
      spillFlushes,
      spillObjectsWritten,
    } = parsed;

    const initialOverrideMatched = doesOverrideMatchCandidate(initialOverride, {
      sourceUrl,
      activeVersionId: existingActiveValidId,
      rawSha256,
      latestBaseDate,
    });
    const initialAllowHistoryReduction =
      initialOverrideMatched &&
      (initialOverride!.override.allowHistoryReduction ?? true);
    const initialAllowMissingCurrentQuotes =
      initialOverrideMatched &&
      (initialOverride!.override.allowMissingCurrentQuotes ?? true);
    const initialAcknowledgedBondIds: ReadonlySet<string> =
      initialOverrideMatched &&
      initialOverride!.override.acknowledgeMissingBondIds?.length
        ? new Set(initialOverride!.override.acknowledgeMissingBondIds)
        : EMPTY_STRING_SET;

    // Early guard: reject older source data or unchanged content before finalization
    if (existingActive && !existingActivePoisoned) {
      if (
        latestBaseDate < existingActive.manifest.latestBaseDate &&
        !initialAllowHistoryReduction
      ) {
        await safeDeleteCandidatePrefix(
          bucket,
          versionId,
          versionPrefix,
          metrics,
        );
        return {
          status: "rejected_older",
          versionId: null,
          previousVersionId: existingActive.manifest.versionId,
          latestBaseDate,
          rowCount: totalRowCount,
          bondCount: bondOrder.size,
          currentCount: 0,
          missingCurrentBonds: [],
          rawBytes,
          rawSha256,
          spillFlushes,
          spillObjectsWritten,
          r2PutCount: metrics.put,
          r2GetCount: metrics.get,
          r2HeadCount: metrics.head,
          r2DeleteCount: metrics.del,
          cleanedVersions: [],
          cleanedOrphans: [],
          overrideApplied: null,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          reason: `Source latestBaseDate (${latestBaseDate}) is older than active release (${existingActive.manifest.latestBaseDate}).`,
        };
      }

      const initialOverrideAcksMissing = doesOverrideAcknowledgeExistingMissing(
        initialOverrideMatched,
        initialOverride,
        existingActive.manifest,
      );

      if (
        latestBaseDate === existingActive.manifest.latestBaseDate &&
        rawSha256 === existingActive.manifest.rawSha256 &&
        !initialOverrideAcksMissing
      ) {
        await safeDeleteCandidatePrefix(
          bucket,
          versionId,
          versionPrefix,
          metrics,
        );
        await cleanupStaleOverrideIfNeeded(
          bucket,
          initialOverride,
          existingActive.manifest.versionId,
          metrics,
        );
        const cleanedVersions = await cleanupExpiredVersions(
          bucket,
          existingActive.manifest,
          existingActive.etag,
          now,
          metrics,
        );
        const cleanedOrphans = await sweepExpiredOrphanVersions(
          bucket,
          now,
          orphanGracePeriodMs,
          null,
          metrics,
        );
        const activeMissing = existingActive.manifest.missingCurrentBonds ?? [];
        const activeWarning = formatTesouroMissingBondsWarning(
          activeMissing,
          existingActive.manifest.latestBaseDate,
        );
        return {
          status: "unchanged",
          versionId: existingActive.manifest.versionId,
          previousVersionId: existingActive.manifest.previousVersionId,
          latestBaseDate,
          rowCount: existingActive.manifest.rowCount,
          bondCount: existingActive.manifest.bondCount,
          currentCount: existingActive.manifest.currentCount,
          missingCurrentBonds: activeMissing,
          rawBytes,
          rawSha256,
          spillFlushes,
          spillObjectsWritten,
          r2PutCount: metrics.put,
          r2GetCount: metrics.get,
          r2HeadCount: metrics.head,
          r2DeleteCount: metrics.del,
          cleanedVersions,
          cleanedOrphans,
          overrideApplied: null,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          ...(activeWarning ? { warning: activeWarning } : {}),
          reason: "Source CSV SHA-256 matches the active release.",
        };
      }

      // Fast-fail missing previously-active bonds or total row coverage regression before writing derived objects
      if (!initialAllowHistoryReduction) {
        const diagnosticSuffix = `[candidate latestBaseDate=${latestBaseDate}, rawSha256=${rawSha256}, activeVersionId=${existingActive.manifest.versionId}]`;
        const minExpectedRows = Math.max(
          existingActive.manifest.rowCount,
          Math.floor(existingActive.manifest.rowCount * minCoverageRatio),
        );
        if (totalRowCount < minExpectedRows) {
          throw new Error(
            `Tesouro CSV row coverage regression: parsed ${totalRowCount} rows, expected at least ${minExpectedRows} (previous active had ${existingActive.manifest.rowCount}). ${diagnosticSuffix}`,
          );
        }
        for (const prevBond of existingActive.manifest.bonds) {
          if (!bondOrder.has(prevBond.id)) {
            throw new Error(
              `Tesouro CSV coverage regression: missing previously active bond "${prevBond.type}" (${prevBond.id}). ${diagnosticSuffix}`,
            );
          }
        }
      }
    }

    const existingActiveBondById =
      existingActive && !existingActivePoisoned && !initialAllowHistoryReduction
        ? new Map(existingActive.manifest.bonds.map((b) => [b.id, b]))
        : null;
    const initialDiagnosticSuffix = `[candidate latestBaseDate=${latestBaseDate}, rawSha256=${rawSha256}, activeVersionId=${existingActiveValidId ?? "none"}]`;

    // Finalize one bucket at a time so peak working memory stays bounded
    const bondManifestEntries: TesouroBondManifestEntry[] = [];
    const currentRowsWithOrder: Array<{
      order: number;
      row: TesouroStoredBond;
    }> = [];
    const previousFileDateBondIds = new Set<string>();

    for (let bucketIdx = 0; bucketIdx < spillBuckets; bucketIdx++) {
      const bucketMap = new Map<string, TesouroStoredBond[]>();

      // Load spilled parts for this bucket in chronological flush order
      const spillKeys = spillKeysByBucket.get(bucketIdx) ?? [];
      for (const spillKey of spillKeys) {
        const obj = await bucket.get(spillKey);
        metrics.get++;
        if (!obj) {
          throw new Error(
            `Missing spill object during finalization: ${spillKey}`,
          );
        }
        const text = await obj.text();
        for (const line of text.split("\n")) {
          if (!line) continue;
          const row = JSON.parse(line) as TesouroStoredBond;
          const list = bucketMap.get(row.id);
          if (list) list.push(row);
          else bucketMap.set(row.id, [row]);
        }
      }

      // Append any remaining unspilled rows for this bucket
      const remaining = bucketBuffers.get(bucketIdx);
      if (remaining) {
        for (const [bondId, rows] of remaining) {
          const list = bucketMap.get(bondId);
          if (list) list.push(...rows);
          else bucketMap.set(bondId, rows);
        }
        bucketBuffers.delete(bucketIdx);
      }

      if (bucketMap.size === 0) continue;

      await mapWithConcurrency(
        [...bucketMap.entries()],
        MAX_R2_CONCURRENCY,
        async ([bondId, rows]) => {
          rows.sort((a, b) => a.baseDate.localeCompare(b.baseDate));

          let minBaseDate = rows[0]!.baseDate;
          let maxBaseDate = rows[0]!.baseDate;
          let hasCompra = false;
          let hasVenda = false;
          let hadPreviousFileDate = false;
          let prevRowDate = "";
          const candDateSet = new Set<string>();

          for (const row of rows) {
            tesouroStoredBondSchema.parse(row);
            // Reject duplicate (bondId, baseDate) rows unconditionally so duplicates
            // can never inflate row counts or mask missing historical dates.
            if (row.baseDate === prevRowDate) {
              throw new Error(
                `Duplicate Tesouro CSV row for "${row.type}" (${bondId}) on Data Base ${row.baseDate}.`,
              );
            }
            prevRowDate = row.baseDate;
            candDateSet.add(row.baseDate);

            if (row.baseDate < minBaseDate) minBaseDate = row.baseDate;
            if (row.baseDate > maxBaseDate) maxBaseDate = row.baseDate;
            if (row.puCompra > 0) hasCompra = true;
            if (row.puVenda > 0) hasVenda = true;
            if (previousFileBaseDate && row.baseDate === previousFileBaseDate) {
              hadPreviousFileDate = true;
            }
            if (row.baseDate === latestBaseDate) {
              currentRowsWithOrder.push({
                order: bondOrder.get(bondId) ?? 0,
                row,
              });
            }
          }

          // Bounded-memory exact prior date-set verification against the active release
          // while this bond's sorted rows are already in memory (1 R2 GET per prior bond).
          const prevBond = existingActiveBondById?.get(bondId);
          if (prevBond) {
            if (rows.length < prevBond.rowCount) {
              throw new Error(
                `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): rowCount dropped from ${prevBond.rowCount} to ${rows.length}. ${initialDiagnosticSuffix}`,
              );
            }
            if (minBaseDate > prevBond.minBaseDate) {
              throw new Error(
                `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): minBaseDate regressed from ${prevBond.minBaseDate} to ${minBaseDate}. ${initialDiagnosticSuffix}`,
              );
            }
            if (maxBaseDate < prevBond.maxBaseDate) {
              throw new Error(
                `Tesouro CSV history regression for "${prevBond.type}" (${prevBond.id}): maxBaseDate regressed from ${prevBond.maxBaseDate} to ${maxBaseDate}. ${initialDiagnosticSuffix}`,
              );
            }
            const prevDates = await readBondBaseDates(
              bucket,
              prevBond.historyKey,
              metrics,
            );
            assertExactPriorDateCoverage(
              prevBond,
              prevDates,
              candDateSet,
              initialDiagnosticSuffix,
            );
          }

          const sample = rows[0]!;
          if (hadPreviousFileDate) {
            previousFileDateBondIds.add(bondId);
          }

          const historyKey = `${versionPrefix}bonds/${bondId}.json`;
          const payload = JSON.stringify(rows);
          const bytes = textEncoder.encode(payload).byteLength;

          await bucket.put(historyKey, payload, {
            httpMetadata: { contentType: "application/json" },
            customMetadata: objectCustomMetadata,
          });
          metrics.put++;

          bondManifestEntries.push({
            id: bondId,
            type: sample.type,
            maturityDate: sample.maturityDate,
            historyKey,
            rowCount: rows.length,
            bytes,
            minBaseDate,
            maxBaseDate,
            hasCompra,
            hasVenda,
          });
        },
      );

      // Delete processed spill objects for this bucket immediately
      if (spillKeys.length > 0) {
        await bucket.delete(spillKeys);
        metrics.del += spillKeys.length;
      }
    }

    let verifiedDateSetsAgainstVersionId: string | null =
      existingActiveBondById && existingActive
        ? existingActive.manifest.versionId
        : null;

    // Preserve deterministic original CSV encounter order for current list & manifest
    bondManifestEntries.sort(
      (a, b) => (bondOrder.get(a.id) ?? 0) - (bondOrder.get(b.id) ?? 0),
    );
    currentRowsWithOrder.sort((a, b) => a.order - b.order);
    const currentRows = currentRowsWithOrder.map((entry) => entry.row);

    if (currentRows.length === 0) {
      throw new Error(
        `No current quotes found for latestBaseDate ${latestBaseDate}.`,
      );
    }

    // Full per-bond & current-quote integrity validation against existing active
    // manifest (or intra-file previous day on initial publish / poisoned recovery)
    let initialMissingCurrentBonds: TesouroMissingBond[];
    if (existingActive && !existingActivePoisoned) {
      const validation = await validateReleaseAgainstActive(
        bucket,
        {
          latestBaseDate,
          rawSha256,
          rowCount: totalRowCount,
          currentCount: currentRows.length,
          bonds: bondManifestEntries,
        },
        existingActive.manifest,
        previousFileBaseDate,
        previousFileDateBondIds,
        {
          minCoverageRatio,
          minCurrentCoverageRatio,
          nearMaturityDays,
          allowHistoryReduction: initialAllowHistoryReduction,
          allowMissingCurrentQuotes: initialAllowMissingCurrentQuotes,
          acknowledgedBondIds: initialAcknowledgedBondIds,
          verifiedDateSetsAgainstVersionId,
        },
        metrics,
      );
      if (validation.verifiedDateSets) {
        verifiedDateSetsAgainstVersionId = existingActive.manifest.versionId;
      }
      initialMissingCurrentBonds = validation.missingCurrentBonds;
    } else {
      initialMissingCurrentBonds = evaluateCandidateLatestCoverage(
        {
          latestBaseDate,
          rawSha256,
          currentCount: currentRows.length,
          bonds: bondManifestEntries,
        },
        null,
        previousFileBaseDate,
        previousFileDateBondIds,
        {
          minCurrentCoverageRatio,
          nearMaturityDays,
          allowMissingCurrentQuotes: initialAllowMissingCurrentQuotes,
          acknowledgedBondIds: initialAcknowledgedBondIds,
        },
      );
    }

    const currentPayload = JSON.stringify(currentRows);
    const currentBytes = textEncoder.encode(currentPayload).byteLength;
    await bucket.put(currentKey, currentPayload, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: objectCustomMetadata,
    });
    metrics.put++;

    const publishedAt = now.toISOString();
    const baseManifest: TesouroManifest = tesouroManifestSchema.parse({
      schemaVersion: TESOURO_MANIFEST_SCHEMA_VERSION,
      versionId,
      latestBaseDate,
      publishedAt,
      sourceUrl,
      rawKey,
      rawSha256,
      rawBytes,
      currentKey,
      currentCount: currentRows.length,
      currentBytes,
      manifestKey,
      rowCount: totalRowCount,
      bondCount: bondManifestEntries.length,
      previousVersionId: null,
      retainedVersions: [],
      bonds: bondManifestEntries,
      missingCurrentBonds: initialMissingCurrentBonds,
    });

    const immutableManifestPayload = JSON.stringify(baseManifest);
    const immutableManifestBytes = textEncoder.encode(
      immutableManifestPayload,
    ).byteLength;
    await bucket.put(manifestKey, immutableManifestPayload, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: objectCustomMetadata,
    });
    metrics.put++;

    // Verify EVERY referenced object exists in R2 with expected byte size BEFORE promotion
    const objectsToVerify: Array<{ key: string; expectedBytes: number }> = [
      { key: rawKey, expectedBytes: rawBytes },
      { key: currentKey, expectedBytes: currentBytes },
      { key: manifestKey, expectedBytes: immutableManifestBytes },
      ...bondManifestEntries.map((entry) => ({
        key: entry.historyKey,
        expectedBytes: entry.bytes,
      })),
    ];

    await mapWithConcurrency(
      objectsToVerify,
      MAX_R2_CONCURRENCY,
      async ({ key, expectedBytes }) => {
        const head = await bucket.head(key);
        metrics.head++;
        if (!head) {
          throw new Error(
            `Pre-promotion verification failed: missing R2 object ${key}`,
          );
        }
        if (head.size !== expectedBytes) {
          throw new Error(
            `Pre-promotion verification failed: size mismatch for ${key} (expected ${expectedBytes}, got ${head.size})`,
          );
        }
      },
    );

    if (options.beforePromote) {
      await options.beforePromote();
    }

    // Conditionally promote active.json so concurrent older jobs can NEVER overwrite newer data
    let promotedManifest: TesouroManifest | null = null;
    let promotedEtag: string | null = null;
    let appliedOverride: AppliedOverrideAudit | null = null;

    for (let attempt = 1; attempt <= MAX_PROMOTE_ATTEMPTS; attempt++) {
      const latestActive = await readExistingActive(bucket, metrics);

      // Recognize our own commit if a prior attempt committed before returning null
      if (latestActive && latestActive.manifest.versionId === versionId) {
        promotedManifest = latestActive.manifest;
        promotedEtag = latestActive.etag;
        break;
      }

      const activeOverrideRecord =
        initialOverride !== null
          ? await readOperatorOverride(bucket, now, metrics)
          : null;

      if (!latestActive) {
        const overrideMatchesInitial = doesOverrideMatchCandidate(
          activeOverrideRecord,
          {
            sourceUrl,
            activeVersionId: null,
            rawSha256,
            latestBaseDate,
          },
        );
        const initialPublishManifest: TesouroManifest =
          existingActive && !existingActivePoisoned
            ? tesouroManifestSchema.parse({
                ...baseManifest,
                missingCurrentBonds: evaluateCandidateLatestCoverage(
                  {
                    latestBaseDate,
                    rawSha256,
                    currentCount: currentRows.length,
                    bonds: bondManifestEntries,
                  },
                  null,
                  previousFileBaseDate,
                  previousFileDateBondIds,
                  {
                    minCurrentCoverageRatio,
                    nearMaturityDays,
                    allowMissingCurrentQuotes:
                      overrideMatchesInitial &&
                      (activeOverrideRecord!.override
                        .allowMissingCurrentQuotes ??
                        true),
                    acknowledgedBondIds:
                      overrideMatchesInitial &&
                      activeOverrideRecord!.override.acknowledgeMissingBondIds
                        ?.length
                        ? new Set(
                            activeOverrideRecord!.override
                              .acknowledgeMissingBondIds,
                          )
                        : EMPTY_STRING_SET,
                  },
                ),
              })
            : baseManifest;
        const promoteResult = await tryConditionalPromotePut(
          bucket,
          initialPublishManifest,
          { etagDoesNotMatch: "*" },
          versionId,
          metrics,
        );
        if (promoteResult.kind === "promoted") {
          promotedManifest = promoteResult.manifest;
          promotedEtag = promoteResult.etag;
          if (overrideMatchesInitial && activeOverrideRecord) {
            appliedOverride = {
              operator: activeOverrideRecord.override.operator,
              reason: activeOverrideRecord.override.reason,
              expectedActiveVersionId:
                activeOverrideRecord.override.expectedActiveVersionId,
              expectedRawSha256:
                activeOverrideRecord.override.expectedRawSha256,
              expectedLatestBaseDate:
                activeOverrideRecord.override.expectedLatestBaseDate,
            };
          }
          break;
        }
        if (promoteResult.kind === "ambiguous_error") {
          retainCandidateOnFailure = true;
          throw promoteResult.error;
        }
        continue;
      }

      const activeManifest = latestActive.manifest;
      const latestActivePoisoned = isManifestFuturePoisoned(
        activeManifest,
        todaySaoPaulo,
      );

      // If this version was already committed and superseded/retained by a newer concurrent job,
      // never delete its objects!
      if (isVersionReferencedByManifest(activeManifest, versionId)) {
        return {
          status: "rejected_older",
          versionId: null,
          previousVersionId: activeManifest.versionId,
          latestBaseDate: baseManifest.latestBaseDate,
          rowCount: totalRowCount,
          bondCount: bondManifestEntries.length,
          currentCount: currentRows.length,
          missingCurrentBonds: [],
          rawBytes,
          rawSha256,
          spillFlushes,
          spillObjectsWritten,
          r2PutCount: metrics.put,
          r2GetCount: metrics.get,
          r2HeadCount: metrics.head,
          r2DeleteCount: metrics.del,
          cleanedVersions: [],
          cleanedOrphans: [],
          overrideApplied: null,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          reason: `Release ${versionId} was already superseded and retained by ${activeManifest.versionId}.`,
        };
      }

      const overrideMatchesActive =
        !latestActivePoisoned &&
        doesOverrideMatchCandidate(activeOverrideRecord, {
          sourceUrl,
          activeVersionId: activeManifest.versionId,
          rawSha256,
          latestBaseDate,
        });
      const promoteAllowHistoryReduction =
        overrideMatchesActive &&
        (activeOverrideRecord!.override.allowHistoryReduction ?? true);
      const promoteAllowMissingCurrentQuotes =
        overrideMatchesActive &&
        (activeOverrideRecord!.override.allowMissingCurrentQuotes ?? true);
      const promoteAcknowledgedBondIds: ReadonlySet<string> =
        overrideMatchesActive &&
        activeOverrideRecord!.override.acknowledgeMissingBondIds?.length
          ? new Set(activeOverrideRecord!.override.acknowledgeMissingBondIds)
          : EMPTY_STRING_SET;
      const promoteOverrideAcksMissing = doesOverrideAcknowledgeExistingMissing(
        overrideMatchesActive,
        activeOverrideRecord,
        activeManifest,
      );

      if (
        !latestActivePoisoned &&
        baseManifest.latestBaseDate === activeManifest.latestBaseDate &&
        baseManifest.rawSha256 === activeManifest.rawSha256 &&
        !promoteOverrideAcksMissing
      ) {
        await safeDeleteCandidatePrefix(
          bucket,
          versionId,
          versionPrefix,
          metrics,
        );
        const activeMissing = activeManifest.missingCurrentBonds ?? [];
        const activeWarning = formatTesouroMissingBondsWarning(
          activeMissing,
          activeManifest.latestBaseDate,
        );
        return {
          status: "unchanged",
          versionId: activeManifest.versionId,
          previousVersionId: activeManifest.previousVersionId,
          latestBaseDate: activeManifest.latestBaseDate,
          rowCount: activeManifest.rowCount,
          bondCount: activeManifest.bondCount,
          currentCount: activeManifest.currentCount,
          missingCurrentBonds: activeMissing,
          rawBytes,
          rawSha256,
          spillFlushes,
          spillObjectsWritten,
          r2PutCount: metrics.put,
          r2GetCount: metrics.get,
          r2HeadCount: metrics.head,
          r2DeleteCount: metrics.del,
          cleanedVersions: [],
          cleanedOrphans: [],
          overrideApplied: null,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          ...(activeWarning ? { warning: activeWarning } : {}),
          reason:
            "Concurrent release already promoted identical CSV content.",
        };
      }

      if (
        !latestActivePoisoned &&
        !promoteAllowHistoryReduction &&
        !promoteOverrideAcksMissing &&
        compareReleaseOrder(baseManifest, activeManifest) <= 0
      ) {
        await safeDeleteCandidatePrefix(
          bucket,
          versionId,
          versionPrefix,
          metrics,
        );
        return {
          status: "rejected_older",
          versionId: null,
          previousVersionId: activeManifest.versionId,
          latestBaseDate: baseManifest.latestBaseDate,
          rowCount: totalRowCount,
          bondCount: bondManifestEntries.length,
          currentCount: currentRows.length,
          missingCurrentBonds: [],
          rawBytes,
          rawSha256,
          spillFlushes,
          spillObjectsWritten,
          r2PutCount: metrics.put,
          r2GetCount: metrics.get,
          r2HeadCount: metrics.head,
          r2DeleteCount: metrics.del,
          cleanedVersions: [],
          cleanedOrphans: [],
          overrideApplied: null,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          reason: `Concurrent promotion blocked: candidate (${baseManifest.latestBaseDate}, ${baseManifest.publishedAt}) is not newer than active (${activeManifest.latestBaseDate}, ${activeManifest.publishedAt}).`,
        };
      }

      // Re-verify full per-bond exact date-set & current-quote integrity against newly observed active manifest
      let promoteMissingCurrentBonds: TesouroMissingBond[];
      if (!latestActivePoisoned) {
        const validation = await validateReleaseAgainstActive(
          bucket,
          {
            latestBaseDate,
            rawSha256,
            rowCount: totalRowCount,
            currentCount: currentRows.length,
            bonds: bondManifestEntries,
          },
          activeManifest,
          previousFileBaseDate,
          previousFileDateBondIds,
          {
            minCoverageRatio,
            minCurrentCoverageRatio,
            nearMaturityDays,
            allowHistoryReduction: promoteAllowHistoryReduction,
            allowMissingCurrentQuotes: promoteAllowMissingCurrentQuotes,
            acknowledgedBondIds: promoteAcknowledgedBondIds,
            verifiedDateSetsAgainstVersionId,
          },
          metrics,
        );
        if (validation.verifiedDateSets) {
          verifiedDateSetsAgainstVersionId = activeManifest.versionId;
        }
        promoteMissingCurrentBonds = validation.missingCurrentBonds;
      } else {
        promoteMissingCurrentBonds = evaluateCandidateLatestCoverage(
          {
            latestBaseDate,
            rawSha256,
            currentCount: currentRows.length,
            bonds: bondManifestEntries,
          },
          null,
          previousFileBaseDate,
          previousFileDateBondIds,
          {
            minCurrentCoverageRatio,
            nearMaturityDays,
            allowMissingCurrentQuotes: false,
            acknowledgedBondIds: EMPTY_STRING_SET,
          },
        );
      }

      const retainedVersions: TesouroRetainedVersion[] = [
        ...activeManifest.retainedVersions.filter(
          (entry) => entry.versionId !== activeManifest.versionId,
        ),
        {
          versionId: activeManifest.versionId,
          latestBaseDate: activeManifest.latestBaseDate,
          supersededAt: publishedAt,
          retainUntil: new Date(now.getTime() + rollbackWindowMs).toISOString(),
        },
      ];

      const candidateManifest: TesouroManifest = tesouroManifestSchema.parse({
        ...baseManifest,
        previousVersionId: activeManifest.versionId,
        retainedVersions,
        missingCurrentBonds: promoteMissingCurrentBonds,
      });

      const promoteResult = await tryConditionalPromotePut(
        bucket,
        candidateManifest,
        { etagMatches: latestActive.etag },
        versionId,
        metrics,
      );

      if (promoteResult.kind === "promoted") {
        promotedManifest = promoteResult.manifest;
        promotedEtag = promoteResult.etag;
        if (overrideMatchesActive && activeOverrideRecord) {
          appliedOverride = {
            operator: activeOverrideRecord.override.operator,
            reason: activeOverrideRecord.override.reason,
            expectedActiveVersionId:
              activeOverrideRecord.override.expectedActiveVersionId,
            expectedRawSha256:
              activeOverrideRecord.override.expectedRawSha256,
            expectedLatestBaseDate:
              activeOverrideRecord.override.expectedLatestBaseDate,
          };
        }
        break;
      }
      if (promoteResult.kind === "ambiguous_error") {
        retainCandidateOnFailure = true;
        throw promoteResult.error;
      }
    }

    if (!promotedManifest || !promotedEtag) {
      throw new Error(
        `Failed to conditionally promote ${TESOURO_ACTIVE_KEY} after ${MAX_PROMOTE_ATTEMPTS} attempts.`,
      );
    }

    promoted = true;

    if (appliedOverride) {
      await deleteOperatorOverrideBestEffort(bucket, metrics);
    } else {
      await cleanupStaleOverrideIfNeeded(
        bucket,
        initialOverride,
        promotedManifest.versionId,
        metrics,
      );
    }

    const cleanedVersions = await cleanupExpiredVersions(
      bucket,
      promotedManifest,
      promotedEtag,
      now,
      metrics,
    );
    const cleanedOrphans = await sweepExpiredOrphanVersions(
      bucket,
      now,
      orphanGracePeriodMs,
      promotedManifest.versionId,
      metrics,
    );

    const promotedMissing = promotedManifest.missingCurrentBonds ?? [];
    const promotedWarning = formatTesouroMissingBondsWarning(
      promotedMissing,
      promotedManifest.latestBaseDate,
    );

    return {
      status: "published",
      versionId: promotedManifest.versionId,
      previousVersionId: promotedManifest.previousVersionId,
      latestBaseDate: promotedManifest.latestBaseDate,
      rowCount: promotedManifest.rowCount,
      bondCount: promotedManifest.bondCount,
      currentCount: promotedManifest.currentCount,
      missingCurrentBonds: promotedMissing,
      rawBytes: promotedManifest.rawBytes,
      rawSha256: promotedManifest.rawSha256,
      spillFlushes,
      spillObjectsWritten,
      r2PutCount: metrics.put,
      r2GetCount: metrics.get,
      r2HeadCount: metrics.head,
      r2DeleteCount: metrics.del,
      cleanedVersions,
      cleanedOrphans,
      overrideApplied: appliedOverride,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      ...(promotedWarning ? { warning: promotedWarning } : {}),
    };
  } catch (error) {
    if (activeRawUploader) {
      await activeRawUploader.abort();
    }
    if (!promoted && !retainCandidateOnFailure) {
      try {
        await safeDeleteCandidatePrefix(
          bucket,
          versionId,
          versionPrefix,
          metrics,
        );
      } catch {
        // Never mask the original failure during best-effort cleanup
      }
    }
    throw error;
  }
}
