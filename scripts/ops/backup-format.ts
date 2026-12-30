/**
 * The encrypted D1 backup: a `wrangler d1 export` dump, gzipped and sealed with
 * AES-256-GCM, plus a plaintext manifest that the seal authenticates.
 *
 * Format 2, the one written, seals the per-table counts and hashes with the
 * dump: an unkeyed hash of a small table can be guessed offline. Format 1 kept
 * them in the manifest and is still read.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { canonicalizeJson } from "../parity/compare";
import { MIGRATION_TABLES, MigrationError } from "../migration/shared";

/** Every data table, parents first. A new migration must extend this list. */
export const BACKUP_TABLES = [...MIGRATION_TABLES, "dividend_import_events"] as const;
export type BackupTable = (typeof BACKUP_TABLES)[number];
export type BackupRow = Record<string, string | number | null>;

export interface Snapshot {
  migrations: string[];
  /** Highest `transactions.sequence` ever issued, which deletes do not lower. */
  sequence: number | null;
  tables: Record<BackupTable, BackupRow[]>;
}

const tablesSchema = z.record(
  z.string(),
  z.strictObject({ count: z.number().int().nonnegative(), sha256: z.string() }),
);
export type TableDigests = z.infer<typeof tablesSchema>;

const fields = {
  environment: z.enum(["staging", "production", "local"]),
  databaseName: z.string().min(1),
  databaseId: z.string().nullable(),
  /** Taken before the export started: the last surely recoverable instant. */
  createdAt: z.iso.datetime(),
  bookmark: z.string().nullable(),
  migrations: z.array(z.string()),
  file: z.string().regex(/^[A-Za-z0-9-]+\.sql\.gz\.enc$/),
  cipherSha256: z.string().regex(/^[a-f0-9]{64}$/),
};
const manifestSchema = z.discriminatedUnion("format", [
  z.strictObject({ format: z.literal(1), ...fields, tables: tablesSchema }),
  z.strictObject({ format: z.literal(2), ...fields }),
]);
const contentsSchema = z.strictObject({ sql: z.string(), tables: tablesSchema });
export type BackupContents = z.infer<typeof contentsSchema>;
export type BackupManifest = z.infer<typeof manifestSchema>;
export type BackupHeader = Omit<Extract<BackupManifest, { format: 2 }>, "cipherSha256">;

const MAGIC = Buffer.from("SFBK1");

export function parseKey(value: string | undefined): Buffer {
  if (!value || !/^[0-9a-fA-F]{64}$/.test(value) || /^0+$/.test(value)) {
    throw new MigrationError(
      "Set BACKUP_ENCRYPTION_KEY to 64 hex characters (openssl rand -hex 32).",
      2,
    );
  }
  return Buffer.from(value, "hex");
}

export const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}

/** Loads a dump into memory. Its statement order breaks foreign keys, so they are checked afterwards. */
export function readDump(sql: string): Snapshot {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string, options: object) => SqliteDatabase;
  };
  const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  try {
    database.exec(sql);
    const all = (query: string) =>
      database.prepare(query).all().map((row) => ({ ...row }) as BackupRow);
    const found = all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`,
    ).map((row) => String(row.name));
    const expected = [...BACKUP_TABLES, "d1_migrations"];
    if ([...found].sort().join() !== [...expected].sort().join()) {
      throw new MigrationError("The dump's tables are not the ones this release knows.");
    }
    if (all("PRAGMA foreign_key_check").length > 0) {
      throw new MigrationError("The dump has orphaned rows.");
    }
    const sequence = all("SELECT seq FROM sqlite_sequence WHERE name = 'transactions'")[0];
    return {
      migrations: all("SELECT name FROM d1_migrations ORDER BY name").map((row) => String(row.name)),
      sequence: sequence ? Number(sequence.seq) : null,
      tables: Object.fromEntries(
        BACKUP_TABLES.map((name) => [name, all(`SELECT * FROM "${name}"`)]),
      ) as Snapshot["tables"],
    };
  } finally {
    database.close();
  }
}

export function digest(rows: readonly BackupRow[]) {
  const values = rows.map((row) => JSON.stringify(canonicalizeJson(row))).sort();
  return { count: rows.length, sha256: sha256(JSON.stringify(values)) };
}

export function digests(tables: Snapshot["tables"]): TableDigests {
  return Object.fromEntries(BACKUP_TABLES.map((name) => [name, digest(tables[name])]));
}

const aad = (header: object) => Buffer.from(JSON.stringify(canonicalizeJson(header)));

export function seal(contents: BackupContents, header: BackupHeader, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(header));
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(contents))), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

function unseal(sealed: Buffer, header: object, key: Buffer): string {
  try {
    if (!sealed.subarray(0, 5).equals(MAGIC)) throw new Error("magic");
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(5, 17));
    decipher.setAAD(aad(header));
    decipher.setAuthTag(sealed.subarray(-16));
    const body = Buffer.concat([decipher.update(sealed.subarray(17, -16)), decipher.final()]);
    return gunzipSync(body).toString("utf8");
  } catch {
    throw new MigrationError(
      "The backup cannot be decrypted: wrong key, or the file or manifest was altered.",
    );
  }
}

/** Reads, authenticates and re-checks one backup, of either format. */
export function openBackup(
  manifestPath: string,
  key: Buffer,
): { manifest: BackupManifest; snapshot: Snapshot; tables: TableDigests } {
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  const sealed = readFileSync(join(dirname(manifestPath), manifest.file));
  if (sha256(sealed) !== manifest.cipherSha256) {
    throw new MigrationError("The backup file does not match its manifest.");
  }
  const header: Record<string, unknown> = { ...manifest };
  delete header.cipherSha256;
  const text = unseal(sealed, header, key);
  const { sql, tables } =
    manifest.format === 1
      ? { sql: text, tables: manifest.tables }
      : contentsSchema.parse(JSON.parse(text));
  const snapshot = readDump(sql);
  if (JSON.stringify(digests(snapshot.tables)) !== JSON.stringify(tables)) {
    throw new MigrationError("The backup's rows do not match its recorded hashes.");
  }
  return { manifest, snapshot, tables };
}

export function backupStem(environment: string, createdAt: Date): string {
  return `${environment}-${createdAt.toISOString().replace(/[-:.]/g, "")}`;
}

/**
 * Keeps the newest copy of each of the latest `daily` days and `monthly`
 * months that have one, and returns the rest.
 */
export function expiredBackups(
  stems: readonly string[],
  { daily, monthly }: { daily: number; monthly: number },
): string[] {
  const stamp = (stem: string) => stem.slice(stem.lastIndexOf("-") + 1);
  const newestFirst = [...stems].sort((a, b) => stamp(b).localeCompare(stamp(a)));
  const keep = new Set<string>();
  for (const [length, limit] of [[8, daily], [6, monthly]]) {
    const periods = new Set<string>();
    for (const stem of newestFirst) {
      const period = stamp(stem).slice(0, length);
      if (periods.has(period)) continue;
      if (periods.size === limit) break;
      periods.add(period);
      keep.add(stem);
    }
  }
  return newestFirst.filter((stem) => !keep.has(stem));
}

/** Backup stems of one environment in a directory; other files are ignored. */
export function listBackups(dir: string, environment: string): string[] {
  const pattern = new RegExp(`^(${environment}-\\d{8}T\\d{9}Z)\\.manifest\\.json$`);
  return readdirSync(dir).flatMap((name) => pattern.exec(basename(name))?.[1] ?? []);
}
