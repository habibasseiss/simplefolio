/**
 * Restores an encrypted backup into a new, empty D1 database. The schema and
 * migration ledger come from this checkout's migrations, the rows from the
 * backup: the raw export lists child tables before their parents.
 *
 * Usage: BACKUP_ENCRYPTION_KEY=... npm run restore:d1 -- --target local
 *          --persist-to <new dir> --from <backup.manifest.json>
 *        ... --target remote --env <name> --database-id <uuid> --confirm-inactive --from <...>
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertBlankDatabase, assertMigratedTarget } from "./migration/schema";
import { isMainModule, MigrationError, runCli } from "./migration/shared";
import { openD1, parseTargetArgs, resolveTarget, type Target } from "./migration/target";
import { checkLocalIntegrity } from "./migration/verify";
import { applyMigrations, MIGRATIONS_DIR } from "./migration/wrangler";
import {
  BACKUP_TABLES,
  digests,
  openBackup,
  parseKey,
  type BackupRow,
  type BackupTable,
  type Snapshot,
} from "./ops/backup-format";
import { isDatabaseName, isEnvironmentName, remoteDatabaseId } from "./ops/environment";

const BATCH = 100;
const PAGE = 500;

export async function writeSnapshot(binding: D1Database, snapshot: Snapshot): Promise<void> {
  for (const table of BACKUP_TABLES) {
    const rows = snapshot.tables[table];
    for (let start = 0; start < rows.length; start += BATCH) {
      await binding.batch(
        rows.slice(start, start + BATCH).map((row) => {
          const columns = Object.keys(row);
          return binding
            .prepare(
              `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
            )
            .bind(...columns.map((c) => row[c]));
        }),
      );
    }
  }
  if (snapshot.sequence !== null) {
    await binding.batch([
      binding.prepare("DELETE FROM sqlite_sequence WHERE name = 'transactions'"),
      binding
        .prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('transactions', ?)")
        .bind(snapshot.sequence),
    ]);
  }
}

export async function readTables(binding: D1Database): Promise<Snapshot["tables"]> {
  const tables = {} as Record<BackupTable, BackupRow[]>;
  for (const table of BACKUP_TABLES) {
    tables[table] = [];
    for (let offset = 0; ; offset += PAGE) {
      const { results } = await binding
        .prepare(`SELECT * FROM "${table}" ORDER BY rowid LIMIT ${PAGE} OFFSET ${offset}`)
        .all<BackupRow>();
      tables[table].push(...results);
      if (results.length < PAGE) break;
    }
  }
  return tables;
}

async function assertBlankTarget(target: Target): Promise<void> {
  if (target.kind === "local" && !existsSync(join(target.persistTo, "v3/d1"))) return;
  const d1 = await openD1(target);
  try {
    await assertBlankDatabase(d1.binding);
  } finally {
    await d1.dispose();
  }
}

export async function runRestoreCli(
  argv: readonly string[],
  options: {
    configPath?: string;
    env?: Record<string, string | undefined>;
    remoteId?: (name: string) => Promise<string | undefined>;
  } = {},
): Promise<number> {
  return runCli(async () => {
    const started = Date.now();
    const args = parseTargetArgs(argv);
    if (args.target === "local" && !args.persistTo) {
      throw new MigrationError("A restore needs an explicit --persist-to.", 2);
    }
    const key = parseKey((options.env ?? process.env).BACKUP_ENCRYPTION_KEY);
    const target = await resolveTarget(args, options.configPath);
    if (target.kind === "remote" && !args.confirmInactive) {
      throw new MigrationError("Pass --confirm-inactive once nothing serves or writes to this database.", 2);
    }
    const { manifest, snapshot } = openBackup(resolve(args.from), key);
    console.log(
      `Backup of ${manifest.environment} database ${manifest.databaseName}, taken ${manifest.createdAt}.`,
    );
    // A local target is a rehearsal; a remote one is a real environment.
    if (target.kind === "remote") {
      if (!isEnvironmentName(target.env) || manifest.environment !== target.env) {
        throw new MigrationError(`A ${manifest.environment} backup cannot be restored into ${target.env}.`, 2);
      }
      const lookUp = options.remoteId ?? remoteDatabaseId;
      if (
        !isDatabaseName(target.env, target.databaseName) ||
        (await lookUp(target.databaseName)) !== target.databaseId
      ) {
        throw new MigrationError(
          `The account has no ${target.env} database ${target.databaseName} with that UUID.`,
          2,
        );
      }
    }
    const migrations = readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql")).sort();
    if (snapshot.migrations.join() !== migrations.join()) {
      throw new MigrationError(
        "The backup's migration ledger differs from this checkout. Restore with the release that wrote it.",
      );
    }
    await assertBlankTarget(target);
    await applyMigrations(target.kind === "local" ? target : { ...target, remote: true });

    const d1 = await openD1(target);
    try {
      await assertMigratedTarget(d1.binding);
      await writeSnapshot(d1.binding, snapshot);
      const restored = digests(await readTables(d1.binding));
      if (JSON.stringify(restored) !== JSON.stringify(manifest.tables)) {
        throw new MigrationError("Restored rows differ from the backup. Discard this database.");
      }
      const orphans = await d1.binding.prepare("PRAGMA foreign_key_check").all();
      const quick = await d1.binding.prepare("PRAGMA quick_check").first<{ quick_check: string }>();
      if (orphans.results.length > 0 || quick?.quick_check !== "ok") {
        throw new MigrationError("The restored database failed its integrity checks.");
      }
    } finally {
      await d1.dispose();
    }
    if (target.kind === "local" && checkLocalIntegrity(target.persistTo).length > 0) {
      throw new MigrationError("integrity_check failed on the restored database.");
    }
    for (const table of BACKUP_TABLES) {
      console.log(`${table}: ${manifest.tables[table].count} rows restored and matched`);
    }
    console.log(
      `Recoverable to ${manifest.createdAt}. Restore took ${((Date.now() - started) / 1000).toFixed(1)} s.`,
    );
  });
}

if (isMainModule(import.meta.url)) {
  void runRestoreCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
