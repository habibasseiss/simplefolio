/**
 * Lists every creation, edit and deletion between two backups (the cutover
 * snapshot and the frozen D1), and applies them to a restored PostgreSQL copy.
 *
 * Usage: BACKUP_ENCRYPTION_KEY=... npm run rollback:delta -- --before <manifest>
 *          --after <manifest> --out <private dir>
 *          [--apply --confirm-restored-copy]   (needs ROLLBACK_TARGET_URL)
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertPrivateLocation, PG_TYPES, readInTransaction, type QueryClient } from "./migration/export-pg";
import {
  checksum,
  isMainModule,
  MIGRATION_TABLES,
  MigrationError,
  runCli,
  TABLE_SPECS,
  writePrivateFile,
  type Column,
  type Row,
  type TableName,
} from "./migration/shared";
import { findTieGroups } from "./migration/transform";
import { BACKUP_TABLES, openBackup, parseKey, type BackupRow, type BackupTable, type Snapshot } from "./ops/backup-format";

export interface TableDelta {
  added: BackupRow[];
  changed: { before: BackupRow; after: BackupRow }[];
  removed: BackupRow[];
}
export type Delta = Record<BackupTable, TableDelta>;

const keyColumn = (table: BackupTable) =>
  table === "dividend_import_events" ? "event_key" : TABLE_SPECS[table].columns[0].sql;

/** `sequence` is D1 bookkeeping with no PostgreSQL column. */
const comparable = (row: BackupRow) =>
  JSON.stringify(Object.entries(row).filter(([name]) => name !== "sequence").sort());

export function computeDelta(before: Snapshot, after: Snapshot): Delta {
  return Object.fromEntries(
    BACKUP_TABLES.map((table) => {
      const key = keyColumn(table);
      const old = new Map(before.tables[table].map((row) => [row[key], row]));
      const delta: TableDelta = { added: [], changed: [], removed: [] };
      for (const row of after.tables[table]) {
        const previous = old.get(row[key]);
        if (!previous) delta.added.push(row);
        else if (comparable(previous) !== comparable(row)) {
          delta.changed.push({ before: previous, after: row });
        }
        old.delete(row[key]);
      }
      delta.removed = [...old.values()];
      return [table, delta];
    }),
  ) as Delta;
}

/** A D1 row in the shape the migration export uses. */
function toSourceRow(table: TableName, row: BackupRow): Row {
  return Object.fromEntries(
    TABLE_SPECS[table].columns.map((column) => {
      const value = row[column.sql];
      if (value === null) return [column.name, null];
      if (column.kind === "boolean") return [column.name, value === 1];
      if (column.kind === "fx") return [column.name, JSON.parse(value as string)];
      return [column.name, value];
    }),
  );
}

function parameter(column: Column, value: BackupRow[string]): unknown {
  if (value === null) return null;
  if (column.kind === "timestamp") {
    return new Date(value as number).toISOString().replace("T", " ").replace("Z", "");
  }
  if (column.kind === "boolean") return value === 1;
  return value;
}

interface Statement {
  sql: string;
  values: unknown[];
}

function statement(table: TableName, kind: "insert" | "update" | "delete", row: BackupRow, old?: BackupRow): Statement {
  const { source, columns } = TABLE_SPECS[table];
  const values: unknown[] = [];
  const bind = (column: Column, from: BackupRow) =>
    `$${values.push(parameter(column, from[column.sql]))}::${PG_TYPES[column.kind]}`;
  // Every old value must still be there, so a diverged copy is never overwritten.
  const unchanged = (from: BackupRow) =>
    columns.map((c) => `"${c.name}" IS NOT DISTINCT FROM ${bind(c, from)}`).join(" AND ");

  let sql: string;
  if (kind === "insert") {
    sql = `INSERT INTO "${source}" (${columns.map((c) => `"${c.name}"`).join(",")}) VALUES (${columns.map((c) => bind(c, row)).join(",")})`;
  } else if (kind === "update") {
    const set = columns.map((c) => `"${c.name}" = ${bind(c, row)}`).join(", ");
    sql = `UPDATE "${source}" SET ${set} WHERE ${unchanged(old!)}`;
  } else {
    sql = `DELETE FROM "${source}" WHERE ${unchanged(row)}`;
  }
  return { sql: `${sql} RETURNING 1`, values };
}

/** Referenced by others, parents first. Deleting one cascades to its rows. */
const PARENTS: readonly TableName[] = ["users", "accounts"];

/**
 * Removed children and standalone rows go first, freeing their unique keys.
 * Parents are removed last, once their rows have moved elsewhere.
 */
function statements(delta: Delta): Statement[] {
  const remove = (t: TableName) => delta[t].removed.map((r) => statement(t, "delete", r));
  return [
    ...MIGRATION_TABLES.filter((t) => !PARENTS.includes(t)).flatMap(remove),
    ...MIGRATION_TABLES.flatMap((t) => [
      ...delta[t].changed.map((c) => statement(t, "update", c.after, c.before)),
      ...delta[t].added.map((r) => statement(t, "insert", r)),
    ]),
    ...[...PARENTS].reverse().flatMap(remove),
  ];
}

export interface WritableClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** Tables whose rows in the copy differ from a D1 snapshot. */
async function differingTables(client: WritableClient, snapshot: Snapshot): Promise<TableName[]> {
  const tables = await readInTransaction(client as QueryClient);
  return MIGRATION_TABLES.filter(
    (t) => checksum(t, tables[t]) !== checksum(t, snapshot.tables[t].map((r) => toSourceRow(t, r))),
  );
}

/**
 * Applies the delta in one transaction. All six tables must equal the cutover
 * snapshot before and the frozen D1 after, or nothing is committed.
 */
export async function applyDelta(
  client: WritableClient,
  delta: Delta,
  before: Snapshot,
  after: Snapshot,
): Promise<void> {
  const mismatch = "The copy does not match the cutover snapshot. Nothing was applied.";
  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  try {
    if ((await differingTables(client, before)).length > 0) throw new MigrationError(mismatch);
    for (const { sql, values } of statements(delta)) {
      if ((await client.query(sql, values)).rows.length !== 1) throw new MigrationError(mismatch);
    }
    const differing = await differingTables(client, after);
    if (differing.length > 0) {
      throw new MigrationError(`No parity after applying: ${differing.join(", ")}. Nothing was applied.`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function runDeltaCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  return runCli(async () => {
    const values: Record<string, string> = {};
    const flags = new Set<string>();
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--apply" || argv[i] === "--confirm-restored-copy") flags.add(argv[i]);
      else if (["--before", "--after", "--out"].includes(argv[i]) && argv[i + 1]) values[argv[i]] = argv[++i];
      else throw new MigrationError("Unknown argument or missing value.", 2);
    }
    if (!values["--before"] || !values["--after"] || !values["--out"]) {
      throw new MigrationError("Pass --before, --after and --out.", 2);
    }
    const key = parseKey(env.BACKUP_ENCRYPTION_KEY);
    const before = openBackup(resolve(values["--before"]), key);
    const after = openBackup(resolve(values["--after"]), key);
    for (const [name, { manifest }] of [["--before", before], ["--after", after]] as const) {
      console.log(`${name}: ${manifest.environment} database ${manifest.databaseName}, taken ${manifest.createdAt}`);
    }
    if (before.manifest.environment !== after.manifest.environment) {
      throw new MigrationError("--before and --after must come from the same environment.", 2);
    }
    if (before.manifest.createdAt >= after.manifest.createdAt) {
      throw new MigrationError("--before must be older than --after.", 2);
    }
    const delta = computeDelta(before.snapshot, after.snapshot);
    const out = resolve(values["--out"]);
    assertPrivateLocation(out);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
    writePrivateFile(join(out, "delta.json"), delta);
    for (const table of BACKUP_TABLES) {
      const { added, changed, removed } = delta[table];
      console.log(`${table}: ${added.length} created, ${changed.length} edited, ${removed.length} deleted`);
    }
    const events = delta.dividend_import_events;
    if (events.added.length + events.changed.length + events.removed.length > 0) {
      console.log("Automatic dividend claims changed. PostgreSQL has no table for them: reconcile the old app's sync by hand.");
    }
    const transactions = after.snapshot.tables.transactions.map((r) => toSourceRow("transactions", r));
    const touched = new Set([
      ...delta.transactions.added.map((r) => r.id),
      ...delta.transactions.changed.map((c) => c.after.id),
    ]);
    const ties = findTieGroups(transactions).filter((g) => g.ids.some((id) => touched.has(id))).length;
    if (ties > 0) {
      console.log(`${ties} new timestamp tie group(s): PostgreSQL cannot keep their recorded order. Check them by hand.`);
    }
    if (!flags.has("--apply")) return;

    if (!flags.has("--confirm-restored-copy")) {
      throw new MigrationError("Pass --confirm-restored-copy: apply only to a restored copy.", 2);
    }
    if (!env.ROLLBACK_TARGET_URL) {
      throw new MigrationError("Set ROLLBACK_TARGET_URL to the restored PostgreSQL copy.", 2);
    }
    const { Client } = await import("pg");
    const client = new Client({ connectionString: env.ROLLBACK_TARGET_URL });
    await client.connect();
    try {
      await applyDelta(client, delta, before.snapshot, after.snapshot);
      console.log("Delta applied; all six tables match the frozen D1.");
    } finally {
      await client.end();
    }
  });
}

if (isMainModule(import.meta.url)) {
  void runDeltaCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
