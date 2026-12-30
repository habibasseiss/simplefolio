/**
 * Every Wrangler invocation of the migration tooling goes through here: a
 * temporary project holding only a config and the migrations, and an
 * environment built from an allowlist. Wrangler reads `.env` files next to its
 * working directory and config, so it never runs from the checkout.
 */
import { execFile } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { REPO_ROOT } from "./shared";

export const MIGRATIONS_DIR = resolve(REPO_ROOT, "migrations");
const WRANGLER_BIN = resolve(REPO_ROOT, "node_modules/wrangler/bin/wrangler.js");

export interface IsolatedProject {
  dir: string;
  configPath: string;
  dispose: () => void;
}

/** `bindings` is the whole config apart from its name and date. */
export function createIsolatedProject(
  bindings: Record<string, unknown>,
): IsolatedProject {
  const dir = mkdtempSync(join(tmpdir(), "simplefolio-wrangler-"));
  const configPath = join(dir, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "simplefolio-migration",
      compatibility_date: "2026-12-17",
      ...bindings,
    }),
  );
  mkdirSync(join(dir, "migrations"));
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    if (!name.endsWith(".sql")) continue;
    copyFileSync(join(MIGRATIONS_DIR, name), join(dir, "migrations", name));
  }
  return {
    dir,
    configPath,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function d1Binding(database: {
  databaseName: string;
  databaseId?: string;
  remote?: boolean;
}) {
  return {
    d1_databases: [
      {
        binding: "DB",
        database_name: database.databaseName,
        database_id: database.databaseId,
        remote: database.remote ?? false,
        migrations_dir: "migrations",
        migrations_pattern: "migrations/*.sql",
      },
    ],
  };
}

/** Only these are inherited. Remote access needs the operator's own login. */
const INHERITED = ["PATH", "TMPDIR", "LANG"];
const REMOTE_INHERITED = [
  "HOME",
  "XDG_CONFIG_HOME",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "HTTPS_PROXY",
  "NO_PROXY",
];

export function sanitizedEnv(
  dir: string,
  remote: boolean,
  source: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_HIDE_BANNER: "true",
    WRANGLER_LOG_PATH: join(dir, "logs"),
    CI: "true",
    ...(remote ? {} : { HOME: dir, XDG_CONFIG_HOME: join(dir, "xdg") }),
  };
  for (const key of [...INHERITED, ...(remote ? REMOTE_INHERITED : [])]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}

/**
 * Runs `open` with `process.env` replaced by the sanitized environment, for
 * the in-process Wrangler APIs.
 */
export async function withSanitizedEnv<T>(
  dir: string,
  remote: boolean,
  open: () => Promise<T>,
): Promise<T> {
  const previous = { ...process.env };
  const clean = sanitizedEnv(dir, remote, previous);
  const replace = (env: Record<string, string | undefined>) => {
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) delete process.env[key];
    }
    Object.assign(process.env, env);
  };
  replace(clean);
  try {
    return await open();
  } finally {
    replace(previous);
  }
}

/** Runs one Wrangler command inside an isolated project. */
export async function runWrangler(
  project: IsolatedProject,
  args: readonly string[],
  remote: boolean,
): Promise<{ stdout: string; stderr: string }> {
  return await promisify(execFile)(
    process.execPath,
    [WRANGLER_BIN, ...args, "--config", project.configPath],
    {
      cwd: project.dir,
      env: sanitizedEnv(project.dir, remote),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

/** `wrangler d1 migrations apply DB`, run inside a throwaway project. */
export async function applyMigrations(
  destination:
    | { persistTo: string; databaseName: string; databaseId?: string }
    | { remote: true; databaseName: string; databaseId: string },
): Promise<{ stdout: string; stderr: string }> {
  const remote = "remote" in destination;
  const project = createIsolatedProject(
    d1Binding({ ...destination, remote }),
  );
  try {
    return await runWrangler(
      project,
      [
        "d1",
        "migrations",
        "apply",
        "DB",
        ...(remote
          ? ["--remote"]
          : ["--local", "--persist-to", resolve(destination.persistTo)]),
      ],
      remote,
    );
  } finally {
    project.dispose();
  }
}
