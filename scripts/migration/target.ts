/**
 * Resolves and opens the D1 destination. Local is a Miniflare state directory;
 * remote needs an explicit environment and a matching database UUID.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { MigrationError, REPO_ROOT } from "./shared";
import { createIsolatedProject, d1Binding, withSanitizedEnv } from "./wrangler";

export const WRANGLER_CONFIG_PATH = resolve(REPO_ROOT, "wrangler.jsonc");
/** Where `wrangler d1 ... --local` keeps its state by default. */
export const DEFAULT_PERSIST_DIR = resolve(REPO_ROOT, ".wrangler/state");

export interface TargetArgs {
  target?: string;
  from?: string;
  persistTo?: string;
  env?: string;
  databaseId?: string;
  confirmInactive: boolean;
  tieOrder?: string;
}

export type Target =
  | { kind: "local"; persistTo: string; databaseName: string; databaseId?: string }
  | { kind: "remote"; env: string; databaseName: string; databaseId: string };

const VALUE_FLAGS: Record<string, keyof TargetArgs> = {
  "--target": "target",
  "--from": "from",
  "--persist-to": "persistTo",
  "--env": "env",
  "--database-id": "databaseId",
  "--tie-order": "tieOrder",
};

export function parseTargetArgs(
  argv: readonly string[],
  { requireFrom = true } = {},
): TargetArgs & { from: string } {
  const args: Record<string, string | boolean> = { confirmInactive: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--confirm-inactive") {
      args.confirmInactive = true;
      continue;
    }
    const key = VALUE_FLAGS[argv[i]];
    const value = argv[++i];
    if (!key || !value || value.startsWith("--")) {
      throw new MigrationError("Unknown argument or missing value.", 2);
    }
    args[key] = value;
  }
  if (args.target !== "local" && args.target !== "remote") {
    throw new MigrationError("Pass --target local or --target remote.", 2);
  }
  if (requireFrom && !args.from) throw new MigrationError("Pass --from <export dir>.", 2);
  return args as unknown as TargetArgs & { from: string };
}

interface D1Entry {
  binding?: string;
  database_name?: string;
  database_id?: string;
}

/** Loaded natively: `jiti` cannot transpile Miniflare's bundle. */
function wrangler(): typeof import("wrangler") {
  return createRequire(import.meta.url)("wrangler");
}

export function readConfig(configPath: string) {
  return wrangler().experimental_readRawConfig({ config: configPath })
    .rawConfig;
}

export async function resolveTarget(
  args: TargetArgs,
  configPath: string = WRANGLER_CONFIG_PATH,
): Promise<Target> {
  const dbOf = (entries: D1Entry[] | undefined) =>
    entries?.find((entry) => entry.binding === "DB");

  if (args.target === "local") {
    if (args.env || args.databaseId) {
      throw new MigrationError("--env and --database-id are remote only.", 2);
    }
    const db = dbOf(readConfig(configPath).d1_databases);
    if (!db?.database_name) {
      throw new MigrationError('The config has no "DB" D1 binding.', 2);
    }
    return {
      kind: "local",
      persistTo: resolve(args.persistTo ?? DEFAULT_PERSIST_DIR),
      databaseName: db.database_name,
      databaseId: db.database_id,
    };
  }

  if (args.persistTo) {
    throw new MigrationError("--persist-to is local only.", 2);
  }
  if (!args.env) {
    throw new MigrationError("A remote target requires --env <name>.", 2);
  }
  if (!args.databaseId) {
    throw new MigrationError("A remote target requires --database-id <uuid>.", 2);
  }
  const environment = readConfig(configPath).env?.[args.env];
  const db = dbOf(environment?.d1_databases);
  if (!db?.database_name || !db.database_id) {
    throw new MigrationError(
      'That environment has no "DB" D1 database with a database_id.',
      2,
    );
  }
  if (db.database_id !== args.databaseId) {
    throw new MigrationError(
      "--database-id does not match the environment's database.",
      2,
    );
  }
  return {
    kind: "remote",
    env: args.env,
    databaseName: db.database_name,
    databaseId: db.database_id,
  };
}

export interface OpenedD1 {
  binding: D1Database;
  dispose: () => Promise<void>;
}

/**
 * Opens the target through a minimal temporary config, so no `.env` or
 * `.dev.vars` next to the real config is ever read.
 */
export async function openD1(target: Target): Promise<OpenedD1> {
  if (target.kind === "local" && !existsSync(join(target.persistTo, "v3/d1"))) {
    throw new MigrationError(
      "No local D1 state there. Run npm run migration:prepare first.",
      2,
    );
  }
  const remote = target.kind === "remote";
  const project = createIsolatedProject(d1Binding({ ...target, remote }));
  try {
    const proxy = await withSanitizedEnv(project.dir, remote, () =>
      wrangler().getPlatformProxy<CloudflareEnv>({
        configPath: project.configPath,
        envFiles: [],
        persist:
          target.kind === "local"
            ? { path: join(target.persistTo, "v3") }
            : false,
        remoteBindings: remote,
      }),
    );
    return {
      binding: proxy.env.DB,
      dispose: async () => {
        await proxy.dispose();
        project.dispose();
      },
    };
  } catch (error) {
    project.dispose();
    throw error;
  }
}
