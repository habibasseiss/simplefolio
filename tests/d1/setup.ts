import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import {
  createDatabase,
  seedDefaultUser,
  setTestDbResolver,
  type Database,
} from "@/data/db";

export const REPO_ROOT = resolve(__dirname, "../..");
export const MIGRATIONS_DIR = resolve(REPO_ROOT, "migrations");

/**
 * A temporary Wrangler config for a local D1, so no `.env` or `.dev.vars` next
 * to the checkout's config is read.
 */
async function createIsolatedConfig() {
  const dir = await mkdtemp(join(tmpdir(), "simplefolio-wrangler-"));
  const configPath = join(dir, "wrangler.json");
  await writeFile(
    configPath,
    JSON.stringify({
      name: "simplefolio-test",
      compatibility_date: "2026-12-17",
      d1_databases: [
        {
          binding: "DB",
          database_name: "simplefolio",
          migrations_dir: MIGRATIONS_DIR,
        },
      ],
    }),
  );
  return {
    configPath,
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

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

  const config = await createIsolatedConfig();
  const removeProject = config.dispose;

  let proxy: PlatformProxy<CloudflareEnv>;
  try {
    proxy = await getPlatformProxy<CloudflareEnv>({
      configPath: config.configPath,
      envFiles: [],
      persist: persistPath ? { path: persistPath } : false,
    });
  } catch (error) {
    await removeProject();
    throw error;
  }

  const binding = proxy.env.DB;
  if (!binding) {
    await proxy.dispose();
    await removeProject();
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
    await removeProject();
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
        await removeProject();
      }
    },
  };
}

/**
 * Runs the real `wrangler d1 migrations apply DB --local` CLI against an
 * isolated disposable persistence directory.
 */
export async function runWranglerMigrationsLocal(
  persistDir: string,
): Promise<{ stdout: string; stderr: string }> {
  const config = await createIsolatedConfig();
  try {
    return await promisify(execFile)(
      resolve(REPO_ROOT, "node_modules/.bin/wrangler"),
      [
        "d1", "migrations", "apply", "DB", "--local",
        "--persist-to", persistDir,
        "--config", config.configPath,
      ],
      { env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" } },
    );
  } finally {
    await config.dispose();
  }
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
