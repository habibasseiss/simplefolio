/**
 * Writes an encrypted, dated D1 snapshot and its manifest, with an off-site
 * copy. Schedules nothing.
 *
 * Usage: BACKUP_ENCRYPTION_KEY=... npm run backup:d1 -- --env <name> --offsite <dir>
 *          [--out <dir>] [--database-id <uuid>] [--prune --keep-daily 30 --keep-monthly 12]
 *        npm run backup:d1 -- --env local --persist-to <dir> [--out <dir>]
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { assertPrivateLocation } from "./migration/export-pg";
import {
  isMainModule,
  MigrationError,
  REPO_ROOT,
  runCli,
  writePrivateFile,
} from "./migration/shared";
import { createIsolatedProject, d1Binding, runWrangler } from "./migration/wrangler";
import {
  backupStem,
  digests,
  expiredBackups,
  listBackups,
  openBackup,
  parseKey,
  readDump,
  seal,
  sha256,
  type BackupHeader,
} from "./ops/backup-format";
import {
  CONFIG_PATHS,
  isDatabaseName,
  isEnvironmentName,
  isRealDatabaseId,
  loadConfigs,
  remoteDatabaseId,
  type ConfigPaths,
} from "./ops/environment";

export type BackupSource =
  | { environment: "local"; persistTo: string; databaseName: string; databaseId: null }
  | { environment: "staging" | "production"; databaseName: string; databaseId: string };

/** Returns the SQL dump and, for remote D1, the Time Travel bookmark. */
export type ExportDump = (source: BackupSource) => Promise<{ sql: string; bookmark: string | null }>;

/** The plaintext dump exists only inside the owner-only temporary project. */
export const exportDump: ExportDump = async (source) => {
  const remote = source.environment !== "local";
  if (remote && (await remoteDatabaseId(source.databaseName)) !== source.databaseId) {
    throw new MigrationError(
      `The account's ${source.databaseName} database does not have the configured UUID.`,
      2,
    );
  }
  const project = createIsolatedProject(
    d1Binding({
      databaseName: source.databaseName,
      databaseId: source.databaseId ?? undefined,
      remote,
    }),
  );
  try {
    if (source.environment === "local") {
      // `d1 export --local` has no --persist-to; it reads the project's own state.
      if (!existsSync(join(source.persistTo, "v3/d1"))) {
        throw new MigrationError("No local D1 state there.", 2);
      }
      mkdirSync(join(project.dir, ".wrangler"));
      symlinkSync(source.persistTo, join(project.dir, ".wrangler/state"), "dir");
    }
    let bookmark: string | null = null;
    if (remote) {
      const info = await runWrangler(
        project,
        ["d1", "time-travel", "info", source.databaseName, "--json"],
        true,
      );
      bookmark = (JSON.parse(info.stdout) as { bookmark?: string }).bookmark ?? null;
    }
    const file = join(project.dir, "dump.sql");
    await runWrangler(
      project,
      ["d1", "export", source.databaseName, remote ? "--remote" : "--local", "--output", file, "--skip-confirmation"],
      remote,
    );
    return { sql: readFileSync(file, "utf8"), bookmark };
  } finally {
    project.dispose();
  }
};

function parseArgs(argv: readonly string[]) {
  const values: Record<string, string> = {};
  let prune = false;
  const known = ["--env", "--persist-to", "--out", "--offsite", "--database-id", "--keep-daily", "--keep-monthly"];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--prune") {
      prune = true;
      continue;
    }
    const value = argv[i + 1];
    if (!known.includes(argv[i]) || !value || value.startsWith("--") || argv[i] in values) {
      throw new MigrationError("Unknown, repeated or incomplete argument.", 2);
    }
    values[argv[i++]] = value;
  }
  return { values, prune };
}

function resolveSource(values: Record<string, string>, configPaths: ConfigPaths): BackupSource {
  const env = values["--env"];
  if (env === "local") {
    if (!values["--persist-to"]) throw new MigrationError("--env local needs --persist-to.", 2);
    return { environment: "local", persistTo: resolve(values["--persist-to"]), databaseName: "simplefolio", databaseId: null };
  }
  if (!isEnvironmentName(env)) {
    throw new MigrationError("Pass --env staging, production or local.", 2);
  }
  if (values["--persist-to"]) throw new MigrationError("--persist-to is local only.", 2);
  const db = loadConfigs(configPaths).app.env?.[env]?.d1_databases?.find((e) => e.binding === "DB");
  if (!isDatabaseName(env, db?.database_name) || !isRealDatabaseId(db?.database_id)) {
    throw new MigrationError(`env.${env} has no simplefolio-${env} database with a real database_id.`, 2);
  }
  if (values["--database-id"] && values["--database-id"] !== db.database_id) {
    throw new MigrationError("--database-id does not match the environment's database.", 2);
  }
  return { environment: env, databaseName: db!.database_name!, databaseId: db!.database_id! };
}

function retention(value: string | undefined, fallback: number): number {
  const count = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(count) || count < 1) {
    throw new MigrationError("Retention counts must be positive whole numbers.", 2);
  }
  return count;
}

const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`);
};

function privateDir(dir: string): string {
  assertPrivateLocation(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** The operator creates this on the off-site volume, so an unmounted one lacks it. */
export const OFFSITE_MARKER = ".simplefolio-offsite";

const deviceNumber = (path: string) => statSync(path).dev;

/** Refuses a directory that does not prove it is other storage than `out`. */
function assertOffsite(out: string, offsite: string, deviceOf: (path: string) => number): void {
  if (!existsSync(join(offsite, OFFSITE_MARKER))) {
    throw new MigrationError(
      `--offsite must be an existing directory holding ${OFFSITE_MARKER}. Is the volume mounted?`,
      2,
    );
  }
  const [local, remote] = [realpathSync(out), realpathSync(offsite)];
  if (contains(local, remote) || contains(remote, local) || deviceOf(local) === deviceOf(remote)) {
    throw new MigrationError("--offsite must be on a different device from --out.", 2);
  }
}

interface Options {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  configPaths?: ConfigPaths;
  dump?: ExportDump;
  deviceOf?: (path: string) => number;
}

export async function runBackupCli(
  argv: readonly string[],
  {
    env = process.env,
    now = () => new Date(),
    configPaths = CONFIG_PATHS,
    dump = exportDump,
    deviceOf = deviceNumber,
  }: Options = {},
): Promise<number> {
  return runCli(async () => {
    const { values, prune } = parseArgs(argv);
    const key = parseKey(env.BACKUP_ENCRYPTION_KEY);
    const source = resolveSource(values, configPaths);
    const keep = {
      daily: retention(values["--keep-daily"], 30),
      monthly: retention(values["--keep-monthly"], 12),
    };
    const out = resolve(values["--out"] ?? join(REPO_ROOT, "backups", source.environment));
    const offsite = values["--offsite"] && resolve(values["--offsite"]);
    if (source.environment !== "local" && !offsite) {
      throw new MigrationError("A remote backup needs --offsite <dir> on separate storage.", 2);
    }
    const dirs = [privateDir(out)];
    if (offsite) {
      assertPrivateLocation(offsite);
      assertOffsite(out, offsite, deviceOf);
      dirs.push(privateDir(offsite));
    }

    const createdAt = now();
    const { sql, bookmark } = await dump(source);
    const snapshot = readDump(sql);
    const stem = backupStem(source.environment, createdAt);
    const header: BackupHeader = {
      format: 1,
      environment: source.environment,
      databaseName: source.databaseName,
      databaseId: source.databaseId,
      createdAt: createdAt.toISOString(),
      bookmark,
      migrations: snapshot.migrations,
      tables: digests(snapshot.tables),
      file: `${stem}.sql.gz.enc`,
    };
    const sealed = seal(sql, header, key);
    const sealedPath = join(out, header.file);
    const manifestPath = join(out, `${stem}.manifest.json`);
    // Never overwrite; the manifest goes last, so a partial backup is not listed.
    writeFileSync(sealedPath, sealed, { mode: 0o600, flag: "wx" });
    writePrivateFile(`${manifestPath}.partial`, { ...header, cipherSha256: sha256(sealed) });
    renameSync(`${manifestPath}.partial`, manifestPath);
    openBackup(manifestPath, key);

    if (offsite) {
      const copy = join(offsite, `${stem}.manifest.json`);
      copyFileSync(sealedPath, join(offsite, header.file));
      copyFileSync(manifestPath, copy);
      chmodSync(join(offsite, header.file), 0o600);
      chmodSync(copy, 0o600);
      openBackup(copy, key);
    }
    if (prune) {
      for (const dir of dirs) {
        for (const old of expiredBackups(listBackups(dir, source.environment), keep)) {
          rmSync(join(dir, `${old}.manifest.json`), { force: true });
          rmSync(join(dir, `${old}.sql.gz.enc`), { force: true });
        }
      }
    }
    console.log(`Backup ${manifestPath}${offsite ? " and off-site copy" : ""} verified.`);
  });
}

if (isMainModule(import.meta.url)) {
  void runBackupCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
