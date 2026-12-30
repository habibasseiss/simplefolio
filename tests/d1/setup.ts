import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import {
  createDatabase,
  seedDefaultUser,
  setTestDbResolver,
  type Database,
} from "@/data/db";
import {
  applyMigrations,
  createIsolatedProject,
  d1Binding,
  withSanitizedEnv,
} from "../../scripts/migration/wrangler";

export const REPO_ROOT = resolve(__dirname, "../..");
export const MIGRATIONS_DIR = resolve(REPO_ROOT, "migrations");

/**
 * Lists top-level `*.sql` migration files in deterministic Wrangler order,
 * excluding Drizzle metadata under `migrations/meta/`.
 */
export async function listMigrationFiles(
  migrationsDir: string = MIGRATIONS_DIR,
): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Splits a Drizzle-generated SQLite migration into individual statements.
 * Drizzle separates DDL statements with `--> statement-breakpoint` markers.
 */
function splitMigrationStatements(sqlText: string): string[] {
  return sqlText
    .split(/-->\s*statement-breakpoint/g)
    .map((chunk) =>
      chunk
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((statement) => statement.length > 0);
}

/**
 * Applies unapplied SQL migration files from `migrations/` against a real
 * isolated D1 binding, tracking applied filenames in `d1_migrations` just like
 * `wrangler d1 migrations apply`.
 */
export async function applyLocalMigrations(
  binding: D1Database,
  migrationsDir: string = MIGRATIONS_DIR,
): Promise<string[]> {
  await binding
    .prepare(
      `CREATE TABLE IF NOT EXISTS "d1_migrations" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
    )
    .run();

  const existing = await binding
    .prepare("SELECT name FROM d1_migrations")
    .all<{ name: string }>();
  const applied = new Set(existing.results.map((row) => row.name));

  const files = await listMigrationFiles(migrationsDir);
  if (files.length === 0) {
    throw new Error(`No *.sql migration files found in ${migrationsDir}`);
  }

  const newlyApplied: string[] = [];
  for (const filename of files) {
    if (applied.has(filename)) continue;

    const sqlText = await readFile(join(migrationsDir, filename), "utf8");
    const statements = splitMigrationStatements(sqlText);
    if (statements.length > 0) {
      await binding.batch([
        ...statements.map((stmt) => binding.prepare(stmt)),
        binding
          .prepare("INSERT INTO d1_migrations (name) VALUES (?)")
          .bind(filename),
      ]);
    } else {
      await binding
        .prepare("INSERT INTO d1_migrations (name) VALUES (?)")
        .bind(filename)
        .run();
    }
    newlyApplied.push(filename);
  }

  return newlyApplied;
}

export interface LocalD1Options {
  /** Apply `migrations/*.sql` immediately on creation. Defaults to `true`. */
  migrate?: boolean;
  /** Seed the fresh-install `default` user after migrations. Defaults to `false`. */
  seed?: boolean;
  /** Register this binding with `setTestDbResolver` so `getDb()` uses it. */
  bindGlobal?: boolean;
  /** Optional persistence path (defaults to in-memory isolated Miniflare D1). */
  persistPath?: string;
}

export interface LocalD1Handle {
  binding: D1Database;
  db: Database;
  applyMigrations: () => Promise<string[]>;
  seedDefaultUser: (now?: Date) => Promise<boolean>;
  dispose: () => Promise<void>;
}

/**
 * Creates a real, isolated local Miniflare D1 database using Wrangler's
 * `getPlatformProxy` without reading `.env` secrets.
 */
export async function createLocalD1(
  options: LocalD1Options = {},
): Promise<LocalD1Handle> {
  const {
    migrate = true,
    seed = false,
    bindGlobal = false,
    persistPath,
  } = options;

  // A temporary config and environment, so no `.env` or `.dev.vars` is read.
  const project = createIsolatedProject(
    d1Binding({ databaseName: "simplefolio" }),
  );
  const removeProject = () => project.dispose();

  let proxy: PlatformProxy<CloudflareEnv>;
  try {
    proxy = await withSanitizedEnv(project.dir, false, () =>
      getPlatformProxy<CloudflareEnv>({
        configPath: project.configPath,
        envFiles: [],
        persist: persistPath ? { path: persistPath } : false,
      }),
    );
  } catch (error) {
    removeProject();
    throw error;
  }

  const binding = proxy.env.DB;
  if (!binding) {
    await proxy.dispose();
    removeProject();
    throw new Error('Wrangler config is missing the "DB" D1 binding.');
  }

  const db = createDatabase(binding);

  if (bindGlobal) {
    setTestDbResolver(() => binding);
  }

  try {
    if (migrate) {
      await applyLocalMigrations(binding);
    }
    if (seed) {
      await seedDefaultUser(db);
    }
  } catch (error) {
    if (bindGlobal) setTestDbResolver(null);
    await proxy.dispose();
    removeProject();
    throw error;
  }

  let disposed = false;
  return {
    binding,
    db,
    applyMigrations: () => applyLocalMigrations(binding),
    seedDefaultUser: (now?: Date) => seedDefaultUser(db, now),
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      if (bindGlobal) setTestDbResolver(null);
      try {
        await proxy.dispose();
      } finally {
        removeProject();
      }
    },
  };
}

export interface WranglerMigrationRunResult {
  stdout: string;
  stderr: string;
}

/**
 * Runs the real `wrangler d1 migrations apply DB --local` CLI against an
 * isolated disposable persistence directory.
 */
export async function runWranglerMigrationsLocal(
  persistDir: string,
): Promise<WranglerMigrationRunResult> {
  return applyMigrations({
    persistTo: persistDir,
    databaseName: "simplefolio",
  });
}

/**
 * Returns the Miniflare state directory (`<persistDir>/v3`) matching
 * `wrangler --persist-to <persistDir>`, for passing to `createLocalD1({ persistPath })`.
 */
export function wranglerPersistStatePath(persistDir: string): string {
  return join(persistDir, "v3");
}

/** Creates and cleans up a temporary directory for disposable D1 persistence. */
export async function withDisposableTempDir<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "simplefolio-d1-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
