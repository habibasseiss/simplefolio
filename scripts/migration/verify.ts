/**
 * Reads an imported D1 database back and compares it with the export.
 * Usage: npm run migration:verify -- --target local --from <dir>
 * Exits nonzero on any mismatch.
 */
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { assertMigratedTarget } from "./schema";
import {
  checksum,
  compareCodeUnits,
  isMainModule,
  MIGRATION_TABLES,
  MigrationError,
  runCli,
  TABLE_SPECS,
  type Column,
  type ColumnKind,
  type Dataset,
  type Row,
  type TableName,
  type Value,
} from "./shared";
import { openD1, parseTargetArgs, resolveTarget } from "./target";
import { loadExport, loadTieOrder, transform } from "./transform";

const PAGE_SIZE = 500;

const STORAGE: Record<ColumnKind, string> = {
  text: "text",
  float: "real",
  timestamp: "integer",
  boolean: "integer",
  fx: "text",
};

/** Returns the decoded value, or `undefined` when the storage is wrong. */
function decode(column: Column, raw: unknown, type: string): Value | undefined {
  if (type === "null") return column.nullable ? null : undefined;
  if (type !== STORAGE[column.kind]) return undefined;
  if (column.kind === "boolean") {
    return raw === 0 ? false : raw === 1 ? true : undefined;
  }
  if (column.kind === "fx") {
    try {
      return JSON.parse(raw as string) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  return raw as Value;
}

async function readRows(
  binding: D1Database,
  name: TableName,
  problems: Set<string>,
): Promise<Row[]> {
  const columns: Column[] = [
    ...(name === "transactions"
      ? [
          {
            name: "sequence",
            sql: "sequence",
            kind: "timestamp" as const,
            nullable: false,
          },
        ]
      : []),
    ...TABLE_SPECS[name].columns,
  ];
  const list = columns
    .map((c, i) => `"${c.sql}" AS v${i}, typeof("${c.sql}") AS t${i}`)
    .join(", ");
  const statement = binding.prepare(
    `SELECT rowid AS _rowid, ${list} FROM "${name}" WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_SIZE}`,
  );

  const rows: Row[] = [];
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const { results } = await statement
      .bind(after)
      .all<Record<string, unknown>>();
    for (const result of results) {
      const row: Row = {};
      columns.forEach((column, i) => {
        const value = decode(column, result[`v${i}`], result[`t${i}`] as string);
        if (value === undefined) {
          problems.add(
            `${name}.${column.sql}: expected ${STORAGE[column.kind]} storage`,
          );
        }
        row[column.name] = value === undefined ? null : value;
      });
      rows.push(row);
      after = result._rowid as number;
    }
    if (results.length < PAGE_SIZE) return rows;
  }
}

const UNIQUE_KEYS: [TableName, string][] = [
  ["users", "id"],
  ["accounts", "id"],
  ["symbols", "ticker"],
  ["transactions", "id"],
  ["price_history", "id"],
  ["price_history", "symbol, instrument_provider, date"],
  ["fx_rate_history", "id"],
  ["fx_rate_history", "date, currency, source"],
];

/** Every mismatch between the database and `dataset`; empty means faithful. */
export async function verifyTarget(
  binding: D1Database,
  dataset: Dataset,
): Promise<string[]> {
  await assertMigratedTarget(binding);
  const problems = new Set<string>();

  for (const name of MIGRATION_TABLES) {
    const expected = dataset[name];
    const rows = await readRows(binding, name, problems);
    if (rows.length !== expected.length) {
      problems.add(
        `${name}: expected ${expected.length} rows, found ${rows.length}`,
      );
    }
    const key = TABLE_SPECS[name].columns[0].name;
    const keys = (list: Row[]) =>
      JSON.stringify(list.map((row) => String(row[key])).sort(compareCodeUnits));
    if (keys(rows) !== keys(expected)) {
      problems.add(`${name}: primary keys differ`);
    }
    if (checksum(name, rows) !== checksum(name, expected)) {
      problems.add(`${name}: content checksum differs`);
    }
    if (name === "transactions") {
      const order = (list: Row[]) =>
        JSON.stringify(list.map((row) => [row.sequence, row.id]));
      if (order(rows) !== order(expected)) {
        problems.add("transactions: recorded order differs");
      }
    }
  }

  for (const [table, columns] of UNIQUE_KEYS) {
    const duplicate = await binding
      .prepare(
        `SELECT 1 FROM "${table}" GROUP BY ${columns} HAVING count(*) > 1 LIMIT 1`,
      )
      .first();
    if (duplicate) problems.add(`${table}: duplicate (${columns})`);
  }
  if (
    await binding.prepare("SELECT 1 FROM dividend_import_events LIMIT 1").first()
  ) {
    problems.add("dividend_import_events: not empty");
  }

  const orphans = await binding.prepare("PRAGMA foreign_key_check").all();
  if (orphans.results.length > 0) {
    problems.add(`foreign_key_check: ${orphans.results.length} row(s)`);
  }
  // D1 does not authorize `integrity_check`; local files get it separately.
  const check = await binding
    .prepare("PRAGMA quick_check")
    .first<{ quick_check: string }>();
  if (check?.quick_check !== "ok") problems.add("quick_check: not ok");

  return [...problems];
}

interface SqliteDatabase {
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}

/**
 * Runs `PRAGMA integrity_check`, which D1 refuses, on the SQLite files behind a
 * local D1. Call only after the D1 proxy is disposed.
 */
export function checkLocalIntegrity(persistTo: string): string[] {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string) => SqliteDatabase;
  };
  const root = join(persistTo, "v3/d1");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".sqlite"),
  );
  if (files.length === 0) return ["integrity_check: no database file found"];
  const failed = files.filter((file) => {
    const database = new DatabaseSync(join(root, file));
    try {
      const rows = database.prepare("PRAGMA integrity_check").all();
      return rows.length !== 1 || rows[0].integrity_check !== "ok";
    } finally {
      database.close();
    }
  });
  return failed.length > 0 ? ["integrity_check: not ok"] : [];
}

export async function runVerifyCli(
  argv: readonly string[],
  options: { configPath?: string } = {},
): Promise<number> {
  return runCli(async () => {
    const args = parseTargetArgs(argv);
    const target = await resolveTarget(args, options.configPath);
    const dataset = transform(
      loadExport(args.from),
      loadTieOrder(args.from, args.tieOrder),
    );
    const d1 = await openD1(target);
    let problems: string[];
    try {
      problems = await verifyTarget(d1.binding, dataset);
    } finally {
      await d1.dispose();
    }
    if (target.kind === "local") {
      problems.push(...checkLocalIntegrity(target.persistTo));
    }
    if (problems.length > 0) {
      throw new MigrationError(`Verification found: ${problems.join("; ")}.`);
    }
    for (const name of MIGRATION_TABLES) {
      console.log(`${name}: ${dataset[name].length} rows verified`);
    }
    console.log(
      target.kind === "local"
        ? "foreign_key_check empty, quick_check and integrity_check ok."
        : "foreign_key_check empty, quick_check ok. integrity_check is not available on remote D1.",
    );
  });
}

if (isMainModule(import.meta.url)) {
  void runVerifyCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
