/**
 * Reads the six legacy tables from one read-only PostgreSQL snapshot.
 * Usage: MIGRATION_SOURCE_URL=... npm run migration:export -- --out <dir>
 *
 * This module is the only PostgreSQL reader. Never import it from `src/`.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  checksum,
  describeError,
  isMainModule,
  isValidValue,
  MANIFEST_SCHEMA_VERSION,
  MIGRATION_TABLES,
  MigrationError,
  REPO_ROOT,
  runCli,
  sortByKey,
  TABLE_SPECS,
  writePrivateFile,
  type Column,
  type ColumnKind,
  type Dataset,
  type ExportBundle,
  type Manifest,
  type Row,
  type Value,
} from "./shared";
import { findTieGroups, TIE_TEMPLATE_FILENAME } from "./transform";

/** Satisfied by both `pg.Client` and PGlite. */
export interface QueryClient {
  query(sql: string): Promise<{ rows: unknown[] }>;
}

export const PG_TYPES: Record<ColumnKind, string> = {
  text: "text",
  float: "double precision",
  timestamp: "timestamp without time zone",
  boolean: "boolean",
  fx: "jsonb",
};

async function select<T>(client: QueryClient, sql: string): Promise<T[]> {
  return (await client.query(sql)).rows as T[];
}

async function assertSourceSchema(client: QueryClient): Promise<void> {
  const tables = await select<{ table_name: string }>(
    client,
    `SELECT table_name::text FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
  );
  const known = new Set([
    ...MIGRATION_TABLES.map((name) => TABLE_SPECS[name].source),
    "_prisma_migrations",
  ]);
  const unknown = tables.filter((row) => !known.has(row.table_name));
  if (unknown.length > 0) {
    throw new MigrationError(
      `Source has ${unknown.length} unknown table(s); nothing was exported.`,
    );
  }

  const columns = await select<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    client,
    `SELECT table_name::text, column_name::text, data_type::text
     FROM information_schema.columns WHERE table_schema = current_schema()`,
  );
  for (const name of MIGRATION_TABLES) {
    const spec = TABLE_SPECS[name];
    const found = new Map(
      columns
        .filter((row) => row.table_name === spec.source)
        .map((row) => [row.column_name, row.data_type]),
    );
    const matches =
      found.size === spec.columns.length &&
      spec.columns.every(
        (column) => found.get(column.name) === PG_TYPES[column.kind],
      );
    if (!matches) {
      throw new MigrationError(
        `Source table ${spec.source} does not have the expected columns.`,
      );
    }
  }
}

function parseTimestamp(text: string): number {
  const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?$/.exec(
    text,
  );
  if (!match) throw new MigrationError("is not a representable timestamp");
  const micros = (match[3] ?? "").padEnd(6, "0");
  if (!micros.endsWith("000")) {
    throw new MigrationError("cannot round-trip to millisecond precision");
  }
  const iso = `${match[1]}T${match[2]}.${micros.slice(0, 3)}Z`;
  const time = Date.parse(iso);
  if (Number.isNaN(time) || new Date(time).toISOString() !== iso) {
    throw new MigrationError("is not a representable timestamp");
  }
  return time;
}

/** The exact decimal value of a number literal, independent of its spelling. */
function decimalValue(literal: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!match) return literal;
  const [, sign, integer, fraction = "", exponent = "0"] = match;
  const all = `${integer}${fraction}`.replace(/^0+/, "");
  const digits = all.replace(/0+$/, "");
  if (!digits) return "0";
  const scale = Number(exponent) - fraction.length + all.length - digits.length;
  return `${sign}${digits}e${scale}`;
}

type SourceReviver = (
  key: string,
  value: unknown,
  context?: { source: string },
) => unknown;

/** Parses jsonb text, refusing numbers that a double cannot hold exactly. */
function parseJson(text: string): unknown {
  const parse = JSON.parse as (text: string, reviver: SourceReviver) => unknown;
  return parse(text, (_key, value, context) => {
    if (typeof value !== "number") return value;
    if (!context) {
      throw new MigrationError("needs Node 24 or newer to verify precision");
    }
    if (decimalValue(context.source) !== decimalValue(String(value))) {
      throw new MigrationError("holds a number beyond double precision");
    }
    return value;
  });
}

function convert(column: Column, text: string | null): Value {
  if (text === null) return null;
  switch (column.kind) {
    case "text":
      return text;
    case "float":
      return Number(text);
    case "timestamp":
      return parseTimestamp(text);
    case "boolean":
      return text === "true";
    case "fx": {
      const value = parseJson(text);
      // SQL NULL is handled above, so this is a JSON `null` literal.
      if (value === null) throw new MigrationError("holds a JSON null literal");
      return value as Record<string, unknown>;
    }
  }
}

async function readTables(client: QueryClient): Promise<Dataset> {
  const tables = {} as Dataset;
  for (const name of MIGRATION_TABLES) {
    const spec = TABLE_SPECS[name];
    const list = spec.columns
      .map((column) => `"${column.name}"::text AS "${column.name}"`)
      .join(", ");
    const sourceRows = await select<Record<string, string | null>>(
      client,
      `SELECT ${list} FROM "${spec.source}"`,
    );
    const rows = sourceRows.map((source, index) => {
      const row: Row = {};
      for (const column of spec.columns) {
        const where = `${spec.source}.${column.name} (row ${index + 1})`;
        try {
          row[column.name] = convert(column, source[column.name]);
        } catch (error) {
          throw new MigrationError(`${where} ${describeError(error)}.`);
        }
        if (!isValidValue(column, row[column.name])) {
          throw new MigrationError(`${where} has an unsupported value.`);
        }
      }
      return row;
    });
    // Sorted here: `ORDER BY` would follow the server's collation.
    tables[name] = sortByKey(name, rows);
  }
  return tables;
}

/** Reads the six tables inside the caller's open transaction. */
export async function readInTransaction(client: QueryClient): Promise<Dataset> {
  await client.query("SET LOCAL TimeZone = 'UTC'");
  await client.query("SET LOCAL DateStyle = 'ISO, MDY'");
  await client.query("SET LOCAL extra_float_digits = 1");
  await assertSourceSchema(client);
  return readTables(client);
}

export async function exportSnapshot(
  client: QueryClient,
): Promise<ExportBundle> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const tables = await readInTransaction(client);
    await client.query("COMMIT");

    const manifest: Manifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      tables: Object.fromEntries(
        MIGRATION_TABLES.map((name) => [
          name,
          {
            count: tables[name].length,
            checksum: checksum(name, tables[name]),
          },
        ]),
      ) as Manifest["tables"],
    };
    return { manifest, tables };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** Writes owner-only files. The manifest goes last, so a partial export fails. */
export function writeExport(outDir: string, bundle: ExportBundle): void {
  const dir = resolve(outDir);
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new MigrationError("The export directory is not empty.", 2);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const name of MIGRATION_TABLES) {
    writePrivateFile(join(dir, `${name}.json`), bundle.tables[name]);
  }
  const ties = findTieGroups(bundle.tables.transactions);
  if (ties.length > 0) {
    writePrivateFile(join(dir, TIE_TEMPLATE_FILENAME), {
      schemaVersion: 1,
      groups: ties.map((tie) => ({ ...tie, ids: [] })),
    });
  }
  writePrivateFile(join(dir, "manifest.json"), bundle.manifest);
}

/** Inside the checkout, only the git-ignored private folders are allowed. */
export function assertPrivateLocation(outDir: string): void {
  const inside = relative(REPO_ROOT, resolve(outDir));
  const top = inside.split(sep)[0];
  if (top !== ".." && !["private", "backups"].includes(top)) {
    throw new MigrationError(
      "Inside the repository, export only under private/ or backups/.",
      2,
    );
  }
}

export async function runExportCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  return runCli(async () => {
    const [flag, outDir, ...rest] = argv;
    if (flag !== "--out" || !outDir || rest.length > 0) {
      throw new MigrationError("Usage: migration:export -- --out <dir>", 2);
    }
    assertPrivateLocation(outDir);
    const connectionString = env.MIGRATION_SOURCE_URL;
    if (!connectionString) {
      throw new MigrationError(
        "Set MIGRATION_SOURCE_URL to the PostgreSQL database to export.",
        2,
      );
    }

    const { Client } = await import("pg");
    const client = new Client({ connectionString });
    await client.connect();
    try {
      const bundle = await exportSnapshot(client);
      writeExport(outDir, bundle);
      for (const name of MIGRATION_TABLES) {
        const { count, checksum: hash } = bundle.manifest.tables[name];
        console.log(`${name}: ${count} rows, sha256 ${hash}`);
      }
      const ties = findTieGroups(bundle.tables.transactions).length;
      if (ties > 0) {
        console.log(
          `${ties} timestamp tie group(s): copy ${TIE_TEMPLATE_FILENAME} to tie-order.json and list each group's ids in verified recorded order.`,
        );
      }
    } finally {
      await client.end();
    }
  });
}

if (isMainModule(import.meta.url)) {
  void runExportCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
