/**
 * The exact reviewed D1 schema: a fresh in-memory SQLite database with the
 * migrations applied, compared object by object with the target.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { MigrationError } from "./shared";
import { MIGRATIONS_DIR } from "./wrangler";

/** The bookkeeping table `wrangler d1 migrations apply` creates. */
const MIGRATIONS_TABLE = `CREATE TABLE "d1_migrations"(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;

/** Every table, index, view and trigger, except D1's own `_cf_` tables. */
const OBJECTS = `SELECT type, name, tbl_name, sql FROM sqlite_master
  WHERE tbl_name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`;

/** Quoted text is kept exactly; layout and comments between tokens are not. */
const TOKEN =
  /('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|--[^\n]*|\/\*[\s\S]*?\*\/|(\w+)|(\S)/g;

function tokens(sql: string | null): string[] {
  return [...(sql ?? "").matchAll(TOKEN)].flatMap(
    ([, quoted, word, symbol]) => quoted ?? word ?? symbol ?? [],
  );
}

interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

function describeSchema(objects: readonly SchemaObject[]): string[] {
  return objects
    .map(({ type, name, tbl_name, sql }) =>
      JSON.stringify([type, name, tbl_name, tokens(sql)]),
    )
    .sort();
}

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

interface ReferenceDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(): unknown[] };
  close(): void;
}

function referenceSchema(): string[] {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (path: string) => ReferenceDatabase;
  };
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(MIGRATIONS_TABLE);
    for (const name of migrationFiles()) {
      database.exec(readFileSync(join(MIGRATIONS_DIR, name), "utf8"));
    }
    return describeSchema(database.prepare(OBJECTS).all() as SchemaObject[]);
  } finally {
    database.close();
  }
}

/**
 * Before migrating: nothing at all but SQLite's and D1's own tables, so an
 * unrelated or partly set up database is never written to.
 */
export async function assertBlankDatabase(binding: D1Database): Promise<void> {
  const { results } = await binding.prepare(OBJECTS).all<SchemaObject>();
  if (results.some(({ name }) => !name.startsWith("sqlite_"))) {
    throw new MigrationError(
      "The target database is not empty. Use a new, empty database.",
    );
  }
}

/** The schema must be exactly the reviewed one. */
export async function assertMigratedTarget(binding: D1Database): Promise<void> {
  const { results } = await binding.prepare(OBJECTS).all<SchemaObject>();
  if (describeSchema(results).join("\n") !== referenceSchema().join("\n")) {
    throw new MigrationError(
      "The target schema does not match a freshly migrated database (tables, columns, indexes, views or triggers).",
    );
  }
  const applied = await binding
    .prepare("SELECT name FROM d1_migrations")
    .all<{ name: string }>();
  const names = applied.results.map((row) => row.name).sort();
  if (names.join() !== migrationFiles().join()) {
    throw new MigrationError(
      "The target schema's applied migrations do not match.",
    );
  }
}
