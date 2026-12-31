/**
 * Deploys one named environment. Without --apply it only checks the
 * configuration and prints the steps; nothing remote is contacted.
 *
 * Usage: npm run deploy:staging -- --database-id <uuid>
 *        [--apply --confirm simplefolio-staging [--prebuilt]]
 *
 * --prebuilt deploys what `npm run cf:build` made from this commit, so the
 * build can run where no Cloudflare token exists.
 *
 * Incident mode, with no build, migration, R2 or checkout requirement:
 *        ... --apply --confirm simplefolio-staging --rollback <version id>
 *            --external-freeze-verified
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { tesouroManifestSchema } from "../src/integrations/tesouro/manifest";
import { assertNoLocalEnvFiles, assertVerifiedBuild, runGuardedCfBuild } from "./cf-build-guard";
import {
  isMainModule,
  OpsError,
  REPO_ROOT,
  runCli,
} from "./ops/shared";
import { applyMigrations, createIsolatedProject, runWrangler } from "./ops/wrangler";
import { deployToolEnv, gitEnv } from "./ops/child-env";
import { createCloudflareApi, type LiveState } from "./ops/cloudflare-api";
import {
  checkEnvironment,
  CONFIG_PATHS,
  isDatabaseName,
  isEnvironmentName,
  isRealDatabaseId,
  loadConfigs,
  remoteDatabaseId,
  remoteDatabaseName,
  type ConfigPaths,
  type EnvironmentTarget,
} from "./ops/environment";

export interface DeploySteps {
  build(): Promise<void>;
  verifyBuild(): Promise<void>;
  assertCommitted(): Promise<void>;
  databaseId(target: EnvironmentTarget): Promise<string | undefined>;
  migrate(target: EnvironmentTarget): Promise<void>;
  deployPublisher(target: EnvironmentTarget): Promise<void>;
  activeRelease(target: EnvironmentTarget): Promise<unknown>;
  deployApp(target: EnvironmentTarget): Promise<void>;
  deploySync(target: EnvironmentTarget): Promise<void>;
  liveState(worker: string): Promise<LiveState | undefined>;
  rollback(worker: string, versionId: string): Promise<void>;
  rollbackDatabases(worker: string, versionId: string): Promise<{ deployed: string; target: string }>;
  databaseName(databaseId: string): Promise<string | undefined>;
}

const RECHECK =
  "Stop other deploys, check which version serves (npx wrangler deployments list --env <env>), then deploy again.";

/**
 * Uploads the app, then requires that the upload is the only change since
 * `before`. A rollback or deploy made meanwhile would otherwise go unnoticed.
 */
async function deployAppChecked(
  steps: DeploySteps,
  target: EnvironmentTarget,
  before: LiveState | undefined,
): Promise<void> {
  await steps.deployApp(target);
  const after = await steps.liveState(target.appName).catch(() => undefined);
  const added = after?.deploymentIds.filter((id) => !before?.deploymentIds.includes(id)).length;
  if (!after?.latestIsDeployed || added !== 1) {
    throw new OpsError(
      `${target.appName}: another deployment or rollback may have happened during the upload, or the result cannot be verified. ` +
        `The sync Worker was not deployed. ${RECHECK}`,
    );
  }
}

function api() {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!accountId || !token) {
    throw new OpsError("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.", 2);
  }
  return createCloudflareApi({ accountId, token });
}

/** Runs a deploy tool with only the Cloudflare credentials. */
async function withToolEnv<T>(action: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const logs = mkdtempSync(join(tmpdir(), "simplefolio-deploy-logs-"));
  try {
    return await action(deployToolEnv(logs));
  } finally {
    rmSync(logs, { recursive: true, force: true });
  }
}

function run(bin: string, args: string[]): Promise<void> {
  return withToolEnv(
    (env) =>
      new Promise((done, fail) => {
        const child = spawn(resolve(REPO_ROOT, "node_modules/.bin", bin), args, {
          cwd: REPO_ROOT,
          stdio: "inherit",
          // Stops `wrangler deploy` from handing a private Worker to OpenNext.
          env: { ...env, ...(bin === "wrangler" ? { OPEN_NEXT_DEPLOY: "true" } : {}) },
        });
        child.once("error", fail);
        child.once("close", (code) =>
          code === 0
            ? done()
            : fail(new OpsError(`${bin} ${args[0]} failed.`)),
        );
      }),
  );
}

async function output(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await promisify(execFile)(command, args, { cwd: REPO_ROOT, env });
  return stdout;
}

const wranglerBin = resolve(REPO_ROOT, "node_modules/.bin/wrangler");

const realSteps: DeploySteps = {
  build: () => runGuardedCfBuild(REPO_ROOT),
  verifyBuild: () => assertVerifiedBuild(REPO_ROOT),
  async assertCommitted() {
    if ((await output("git", ["status", "--porcelain"], gitEnv())).trim()) {
      throw new OpsError("Deploy only from a clean, committed checkout.", 2);
    }
  },
  databaseId: (target) => remoteDatabaseId(target.databaseName),
  async migrate(target) {
    await applyMigrations({ ...target, remote: true });
  },
  deployPublisher: (target) =>
    run("wrangler", ["deploy", "--config", CONFIG_PATHS.publisher, "--env", target.env]),
  async activeRelease(target) {
    const dir = mkdtempSync(join(tmpdir(), "simplefolio-release-"));
    try {
      const file = join(dir, "active.json");
      await withToolEnv((env) =>
        output(wranglerBin, [
          "r2", "object", "get", `${target.bucketName}/active.json`,
          "--remote", "--file", file,
          "--config", CONFIG_PATHS.publisher, "--env", target.env,
        ], env),
      );
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  deployApp: (target) => run("opennextjs-cloudflare", ["deploy", "--env", target.env]),
  deploySync: (target) =>
    run("wrangler", ["deploy", "--config", CONFIG_PATHS.sync, "--env", target.env]),
  liveState: (worker) => api().liveState(worker),
  rollbackDatabases: (worker, versionId) => api().rollbackDatabases(worker, versionId),
  databaseName: remoteDatabaseName,
  async rollback(worker, versionId) {
    const project = createIsolatedProject({});
    try {
      await runWrangler(
        project,
        ["rollback", versionId, "--name", worker, "--message", "operator rollback", "--yes"],
        true,
      );
    } finally {
      project.dispose();
    }
  },
};

interface Options {
  steps?: DeploySteps;
  configPaths?: ConfigPaths;
  env?: Record<string, string | undefined>;
  projectDir?: string;
}

function parseArgs(argv: readonly string[]) {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (["--apply", "--external-freeze-verified", "--prebuilt"].includes(arg)) {
      flags.add(arg);
    } else if (["--env", "--database-id", "--confirm", "--rollback"].includes(arg)) {
      const value = argv[++i];
      // A repeated --env would let `deploy:staging -- --env production` through.
      if (!value || value.startsWith("--") || arg in values) {
        throw new OpsError(`${arg} needs exactly one value.`, 2);
      }
      values[arg] = value;
    } else {
      throw new OpsError("Unknown argument.", 2);
    }
  }
  return { values, flags };
}

export async function runDeployCli(
  argv: readonly string[],
  {
    steps = realSteps,
    configPaths = CONFIG_PATHS,
    env = process.env,
    projectDir = REPO_ROOT,
  }: Options = {},
): Promise<number> {
  return runCli(async () => {
    const { values, flags } = parseArgs(argv);
    const rollback = values["--rollback"];
    const confirmed = (appName: string) => {
      if (values["--confirm"] !== appName) {
        throw new OpsError(`Pass --confirm ${appName} to deploy.`, 2);
      }
      if (!/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
        throw new OpsError("Set CLOUDFLARE_ACCOUNT_ID to the target account.", 2);
      }
    };

    // Rollback comes first: a broken config or release must not block it.
    if (rollback) {
      const name = values["--env"];
      if (!isEnvironmentName(name)) throw new OpsError("Pass --env staging or production.", 2);
      const appName = `simplefolio-${name}`;
      if (!flags.has("--apply")) throw new OpsError("--rollback needs --apply.", 2);
      if (!isRealDatabaseId(rollback)) {
        throw new OpsError("--rollback needs the recorded version ID.", 2);
      }
      if (!flags.has("--external-freeze-verified")) {
        throw new OpsError(
          "A rollback restores that version's code and variables. Block writes outside the Worker, then pass --external-freeze-verified.",
          2,
        );
      }
      confirmed(appName);
      // A version keeps its own bindings, so it can reconnect an old database.
      const expected = values["--database-id"] ?? env.D1_DATABASE_ID;
      if (!isRealDatabaseId(expected)) {
        throw new OpsError("--rollback needs the expected database UUID (--database-id or D1_DATABASE_ID).", 2);
      }
      const bound = await steps.rollbackDatabases(appName, rollback);
      if (bound.deployed !== expected || bound.target !== expected) {
        throw new OpsError(
          `Refusing to roll back: the deployed version binds D1 ${bound.deployed}, version ${rollback} binds ${bound.target}, ` +
            `and ${expected} was expected. A rollback restores that version's bindings.`,
          2,
        );
      }
      if (!isDatabaseName(name, await steps.databaseName(expected))) {
        throw new OpsError(`Refusing to roll back: the account has no ${name} database with that UUID.`, 2);
      }
      await steps.rollback(appName, rollback);
      console.log(`Rolled ${appName} back to ${rollback}. Keep the external write block until it is verified.`);
      return;
    }

    const configs = loadConfigs(configPaths);
    const checked = checkEnvironment(
      configs,
      values["--env"] ?? "",
      values["--database-id"] ?? env.D1_DATABASE_ID,
    );
    if (!("target" in checked)) {
      throw new OpsError(
        `Refusing to deploy:\n  - ${checked.problems.join("\n  - ")}`,
        2,
      );
    }
    const { target } = checked;
    if (!flags.has("--apply")) {
      console.log(
        `Configuration for ${target.env} is consistent. Nothing was deployed.\n` +
          `Steps with --apply --confirm ${target.appName}: clean build (or --prebuilt), verify D1 ${target.databaseName}, ` +
          `apply migrations, deploy ${target.publisherName}, require ${target.bucketName}/active.json, ` +
          `deploy ${target.appName}, deploy ${target.syncName}. Schedules stay disabled.`,
      );
      return;
    }
    confirmed(target.appName);
    await assertNoLocalEnvFiles(projectDir);
    await steps.assertCommitted();
    const atStart = await steps.liveState(target.appName);
    await (flags.has("--prebuilt") ? steps.verifyBuild() : steps.build());
    if ((await steps.databaseId(target)) !== target.databaseId) {
      throw new OpsError(
        `The account's ${target.databaseName} database does not have the expected UUID.`,
        2,
      );
    }
    await steps.migrate(target);
    await steps.deployPublisher(target);
    if (!tesouroManifestSchema.safeParse(await steps.activeRelease(target)).success) {
      throw new OpsError(
        `${target.bucketName} has no readable, valid active.json. Publish Tesouro data, then run again. The app was not deployed.`,
      );
    }
    // Read again: the app may have been deployed or rolled back during the build.
    const before = await steps.liveState(target.appName);
    if (before?.deploymentIds.join() !== atStart?.deploymentIds.join()) {
      throw new OpsError(
        `${target.appName} was deployed or rolled back while this run was in progress. The app was not uploaded. ${RECHECK}`,
        2,
      );
    }
    await deployAppChecked(steps, target, before);
    await steps.deploySync(target);
    console.log(`Deployed ${target.env}. Set secrets and run the smoke checks before use.`);
  });
}

if (isMainModule(import.meta.url)) {
  void runDeployCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
