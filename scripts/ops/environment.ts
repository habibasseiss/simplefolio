/**
 * The named Cloudflare environments and the checks that must pass before any
 * remote write. A missing or placeholder value is a problem, never a default.
 */
import { resolve } from "node:path";
import { REPO_ROOT } from "../migration/shared";
import { readConfig } from "../migration/target";
import { createIsolatedProject, runWrangler } from "../migration/wrangler";

export const ENVIRONMENTS = ["staging", "production"] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

export const CONFIG_PATHS = {
  app: resolve(REPO_ROOT, "wrangler.jsonc"),
  sync: resolve(REPO_ROOT, "workers/sync/wrangler.jsonc"),
  publisher: resolve(REPO_ROOT, "workers/tesouro/wrangler.jsonc"),
};
export type ConfigPaths = typeof CONFIG_PATHS;

/** The parts of a Wrangler environment that the checks read. */
export interface WorkerEnvConfig {
  name?: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  triggers?: { crons?: string[] };
  route?: unknown;
  routes?: unknown[];
  vars?: Record<string, unknown>;
  services?: { binding?: string; service?: string }[];
  d1_databases?: {
    binding?: string;
    database_name?: string;
    database_id?: string;
  }[];
  r2_buckets?: { binding?: string; bucket_name?: string }[];
}
export interface WorkerConfig extends WorkerEnvConfig {
  env?: Record<string, WorkerEnvConfig>;
}
export type Configs = Record<keyof ConfigPaths, WorkerConfig>;

export interface EnvironmentTarget {
  env: EnvironmentName;
  appName: string;
  syncName: string;
  publisherName: string;
  databaseName: string;
  databaseId: string;
  bucketName: string;
}

export function loadConfigs(paths: ConfigPaths = CONFIG_PATHS): Configs {
  return {
    app: readConfig(paths.app) as WorkerConfig,
    sync: readConfig(paths.sync) as WorkerConfig,
    publisher: readConfig(paths.publisher) as WorkerConfig,
  };
}

export function isEnvironmentName(value: unknown): value is EnvironmentName {
  return ENVIRONMENTS.includes(value as EnvironmentName);
}

/** A restored database needs a new name, such as `simplefolio-restored`. */
export function isDatabaseName(env: EnvironmentName, value: unknown): value is string {
  const name = String(value);
  if (env === "production") {
    return /^simplefolio(-[a-z0-9]+)*$/.test(name) && !/^simplefolio-staging(-|$)/.test(name);
  }
  return new RegExp(`^simplefolio-${env}(-[a-z0-9]+)*$`).test(name);
}

export function isRealDatabaseId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value,
    ) &&
    new Set(value.replaceAll("-", "")).size > 1
  );
}

/**
 * Every top-level or environment key a Worker may use. Anything else, such as
 * another binding type or an inheritable route, needs a reviewed change here.
 */
const SHARED_KEYS = ["name", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls", "triggers"];
const ROLES = {
  app: {
    keys: ["main", "assets", "services", "d1_databases", "r2_buckets", "vars"],
    services: ["WORKER_SELF_REFERENCE"],
    d1_databases: ["DB"],
    r2_buckets: ["TESOURO_BUCKET"],
    vars: /^(CURRENCIES|NRA_TAX|MAINTENANCE_MODE|CRON_INTERNAL_ONLY)$/,
  },
  sync: {
    keys: ["main", "services"],
    services: ["APP"],
    d1_databases: [],
    r2_buckets: [],
    vars: /(?!)/,
  },
  publisher: {
    keys: ["main", "r2_buckets", "vars"],
    services: [],
    d1_databases: [],
    r2_buckets: ["TESOURO_BUCKET"],
    vars: /^TESOURO_[A-Z_]+$/,
  },
};

/** Checks what Wrangler would resolve: the environment over the inherited top level. */
function isolationProblems(role: keyof typeof ROLES, config: WorkerConfig, env: EnvironmentName): string[] {
  const rules = ROLES[role];
  const problems: string[] = [];
  const block = config.env?.[env];
  if (!block) return problems;
  const top = Object.keys(config).filter((key) => key !== "$schema" && key !== "env");
  const allowed = new Set([...SHARED_KEYS, ...rules.keys]);
  // Routes are per environment, so an inherited one is never acceptable.
  for (const key of top.filter((k) => !allowed.has(k))) {
    problems.push(`${role}: top-level ${key} is not allowed.`);
  }
  if (role === "app") allowed.add("routes");
  for (const key of Object.keys(block).filter((k) => !allowed.has(k))) {
    problems.push(`${role}: env.${env}.${key} is not allowed.`);
  }
  for (const kind of ["services", "d1_databases", "r2_buckets"] as const) {
    const found = (block[kind] ?? []).map((entry) => entry.binding).join();
    if (found !== rules[kind].join()) {
      problems.push(`${role}: ${kind} must bind exactly [${rules[kind].join()}].`);
    }
  }
  for (const key of Object.keys(block.vars ?? {}).filter((k) => !rules.vars.test(k))) {
    problems.push(`${role}: var ${key} is not allowed.`);
  }
  return problems;
}

const hostnames = (config: WorkerEnvConfig | undefined) =>
  (config?.routes ?? []).map((route) => (route as { pattern?: unknown }).pattern);

const database = (config?: WorkerEnvConfig) =>
  config?.d1_databases?.find((entry) => entry.binding === "DB");
const bucket = (config?: WorkerEnvConfig) =>
  config?.r2_buckets?.find((entry) => entry.binding === "TESOURO_BUCKET")
    ?.bucket_name;
const service = (config: WorkerEnvConfig | undefined, binding: string) =>
  config?.services?.find((entry) => entry.binding === binding)?.service;

export function checkEnvironment(
  configs: Configs,
  env: string,
  expectedDatabaseId: string | undefined,
): { target: EnvironmentTarget; problems: [] } | { problems: string[] } {
  if (!isEnvironmentName(env)) {
    return { problems: [`Unknown environment; use ${ENVIRONMENTS.join(" or ")}.`] };
  }
  const problems: string[] = [];
  const need = (ok: boolean, message: string) => {
    if (!ok) problems.push(message);
  };
  const app = configs.app.env?.[env];
  const sync = configs.sync.env?.[env];
  const publisher = configs.publisher.env?.[env];
  const names = {
    app: env === "production" ? "simplefolio" : `simplefolio-${env}`,
    sync: `simplefolio-sync-${env}`,
    publisher: `simplefolio-tesouro-ingest-${env}`,
  };
  const bucketName = `simplefolio-tesouro-${env}`;

  for (const [key, config] of Object.entries({ app, sync, publisher })) {
    const role = key as keyof typeof names;
    if (!config) {
      problems.push(`${role}: env.${env} is not defined.`);
      continue;
    }
    need(config.name === names[role], `${role}: name must be ${names[role]}.`);
    need(config.workers_dev === false, `${role}: workers_dev must be false.`);
    need(config.preview_urls === false, `${role}: preview_urls must be false.`);
    need(
      Array.isArray(config.triggers?.crons) && config.triggers.crons.length === 0,
      `${role}: triggers.crons must be empty. Schedules stay disabled until cutover.`,
    );
    need(!("CRON_SECRET" in (config.vars ?? {})), `${role}: CRON_SECRET belongs in the secret store.`);
    need(!config.route, `${role}: route is not allowed.`);
    const routes = config.routes ?? [];
    need(
      role === "app"
        ? routes.every((r) => (r as { custom_domain?: unknown }).custom_domain === true)
        : routes.length === 0,
      `${role}: only the app may have routes, and only custom domains.`,
    );
  }

  for (const role of ["app", "sync", "publisher"] as const) {
    problems.push(...isolationProblems(role, configs[role], env));
  }
  const otherHosts = ENVIRONMENTS.filter((name) => name !== env).flatMap((name) =>
    hostnames(configs.app.env?.[name]),
  );
  need(
    !hostnames(app).some((host) => otherHosts.includes(host)),
    "app: environments must not share a route.",
  );
  const db = database(app);
  need(
    isDatabaseName(env, db?.database_name),
    env === "production"
      ? "app: DB must be simplefolio or simplefolio-<suffix> (not staging)."
      : `app: DB must be simplefolio-${env} or simplefolio-${env}-<suffix>.`,
  );
  need(
    isRealDatabaseId(db?.database_id),
    "app: DB has no real database_id. Provision the database and add its UUID.",
  );
  need(
    isRealDatabaseId(expectedDatabaseId),
    "Pass the expected database UUID (--database-id or D1_DATABASE_ID).",
  );
  need(
    db?.database_id === expectedDatabaseId,
    "app: the configured database_id is not the expected one.",
  );
  const others = ENVIRONMENTS.filter((name) => name !== env).map(
    (name) => database(configs.app.env?.[name])?.database_id,
  );
  need(
    !db?.database_id || !others.includes(db.database_id),
    "app: environments must not share a database.",
  );
  need(bucket(app) === bucketName, `app: TESOURO_BUCKET must be ${bucketName}.`);
  need(bucket(publisher) === bucketName, `publisher: TESOURO_BUCKET must be ${bucketName}.`);
  need(
    service(app, "WORKER_SELF_REFERENCE") === names.app,
    `app: WORKER_SELF_REFERENCE must be ${names.app}.`,
  );
  need(service(sync, "APP") === names.app, `sync: APP must be ${names.app}.`);
  need(!sync?.d1_databases && !sync?.r2_buckets, "sync: must not bind D1 or R2.");
  need(app?.vars?.CRON_INTERNAL_ONLY === "true", 'app: CRON_INTERNAL_ONLY must be "true".');
  need(typeof app?.vars?.MAINTENANCE_MODE === "string", "app: MAINTENANCE_MODE must be set.");

  if (problems.length > 0) return { problems };
  return {
    problems: [],
    target: {
      env,
      appName: names.app,
      syncName: names.sync,
      publisherName: names.publisher,
      databaseName: db!.database_name!,
      databaseId: db!.database_id!,
      bucketName,
    },
  };
}

/**
 * The account's UUID for a database name. No binding is configured: with one,
 * Wrangler would resolve the name to the configured UUID and confirm itself.
 */
export async function remoteDatabaseId(name: string): Promise<string | undefined> {
  return (await remoteDatabases()).find((database) => database.name === name)?.uuid;
}

/** The account's name for a D1 UUID, if exactly one database has it. */
export async function remoteDatabaseName(uuid: string): Promise<string | undefined> {
  const found = (await remoteDatabases()).filter((database) => database.uuid === uuid);
  return found.length === 1 ? found[0].name : undefined;
}

async function remoteDatabases(): Promise<{ name: string; uuid: string }[]> {
  const project = createIsolatedProject({});
  try {
    const { stdout } = await runWrangler(project, ["d1", "list", "--json"], true);
    return JSON.parse(stdout) as { name: string; uuid: string }[];
  } finally {
    project.dispose();
  }
}
