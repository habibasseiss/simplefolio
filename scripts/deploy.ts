/**
 * Deploys one named environment. Without --apply it only checks the
 * configuration and prints the steps; nothing remote is contacted.
 *
 * Usage: npm run deploy:staging -- --database-id <uuid>
 *        [--apply --confirm simplefolio-staging [--maintenance | --unfreeze] [--prebuilt]]
 *
 * --prebuilt deploys what `npm run cf:build` made from this commit, so the
 * build can run where no Cloudflare token exists.
 *
 * Incident modes, with no build, migration, R2 or checkout requirement:
 *        ... --apply --confirm simplefolio-staging --freeze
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
  MigrationError,
  REPO_ROOT,
  runCli,
} from "./migration/shared";
import { applyMigrations, createIsolatedProject, runWrangler } from "./migration/wrangler";
import { deployToolEnv, gitEnv } from "./ops/child-env";
import { createCloudflareApi, isOn, type LiveState } from "./ops/cloudflare-api";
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
  /** `maintenance` overrides MAINTENANCE_MODE; `undefined` keeps the configured value. */
  deployApp(target: EnvironmentTarget, maintenance: boolean | undefined): Promise<void>;
  deploySync(target: EnvironmentTarget): Promise<void>;
  liveState(worker: string): Promise<LiveState | undefined>;
  freeze(worker: string): Promise<void>;
  rollback(worker: string, versionId: string): Promise<void>;
  rollbackDatabases(worker: string, versionId: string): Promise<{ deployed: string; target: string }>;
  databaseName(databaseId: string): Promise<string | undefined>;
}

const RECHECK =
  "Cancel every queued or running deploy (gh run list --workflow cloudflare.yml, then gh run cancel <run id>; stop local ones). " +
  "When they have ended, check the freeze again: rerun --freeze and confirm that an authenticated write is refused. " +
  "A sync already running is not stopped; let it finish before any backup.";

/**
 * Uploads the app, then requires that the upload is the only change since
 * `before`. A freeze made meanwhile would otherwise be silently replaced, so
 * anything else, or an unreadable result, restores maintenance and fails.
 */
async function deployAppChecked(
  steps: DeploySteps,
  target: EnvironmentTarget,
  maintenance: boolean | undefined,
  before: LiveState | undefined,
): Promise<void> {
  let failure: { error: unknown } | undefined;
  try {
    await steps.deployApp(target, maintenance);
  } catch (error) {
    failure = { error };
  }
  let clean = false;
  try {
    const after = await steps.liveState(target.appName);
    const added = after?.deploymentIds.filter((id) => !before?.deploymentIds.includes(id)).length;
    // A failed upload that deployed nothing leaves nothing to repair.
    if (failure && (added === 0 || (!before && !after))) clean = true;
    else {
      // A normal deploy is only accepted writable, like its configuration.
      clean =
        !!after && added === 1 && after.latestIsDeployed && after.frozen === (maintenance ?? false);
    }
  } catch {
    // Unverified counts as changed.
  }
  if (!clean) {
    let restored = true;
    try {
      await steps.freeze(target.appName);
    } catch {
      restored = false;
    }
    throw new MigrationError(
      `${target.appName}: another deployment or freeze may have happened during the upload, the maintenance state is not the requested one, or the result cannot be verified. ` +
        (restored
          ? "Maintenance was restored. "
          : "The app is NOT confirmed frozen: block writes outside the Worker now. ") +
        `The sync Worker was not deployed. ${RECHECK}`,
    );
  }
  if (failure) throw failure.error;
}

function api() {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!accountId || !token) {
    throw new MigrationError("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.", 2);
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
            : fail(new MigrationError(`${bin} ${args[0]} failed.`)),
        );
      }),
  );
}

async function output(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await promisify(execFile)(command, args, { cwd: REPO_ROOT, env });
  return stdout;
}

const wranglerBin = resolve(REPO_ROOT, "node_modules/.bin/wrangler");

export function appDeployArgs(env: string, maintenance: boolean | undefined): string[] {
  return [
    "deploy", "--env", env,
    ...(maintenance === undefined ? [] : ["--var", `MAINTENANCE_MODE:${maintenance}`]),
  ];
}

const realSteps: DeploySteps = {
  build: () => runGuardedCfBuild(REPO_ROOT),
  verifyBuild: () => assertVerifiedBuild(REPO_ROOT),
  async assertCommitted() {
    if ((await output("git", ["status", "--porcelain"], gitEnv())).trim()) {
      throw new MigrationError("Deploy only from a clean, committed checkout.", 2);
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
  deployApp: (target, maintenance) =>
    run("opennextjs-cloudflare", appDeployArgs(target.env, maintenance)),
  deploySync: (target) =>
    run("wrangler", ["deploy", "--config", CONFIG_PATHS.sync, "--env", target.env]),
  liveState: (worker) => api().liveState(worker),
  freeze: (worker) => api().freeze(worker),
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
    if (["--apply", "--maintenance", "--unfreeze", "--freeze", "--external-freeze-verified", "--prebuilt"].includes(arg)) {
      flags.add(arg);
    } else if (["--env", "--database-id", "--confirm", "--rollback"].includes(arg)) {
      const value = argv[++i];
      // A repeated --env would let `deploy:staging -- --env production` through.
      if (!value || value.startsWith("--") || arg in values) {
        throw new MigrationError(`${arg} needs exactly one value.`, 2);
      }
      values[arg] = value;
    } else {
      throw new MigrationError("Unknown argument.", 2);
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
    const exclusive = ["--maintenance", "--unfreeze", "--freeze"].filter((f) => flags.has(f));
    if (exclusive.length + (rollback ? 1 : 0) > 1) {
      throw new MigrationError("Choose one of --maintenance, --unfreeze, --freeze and --rollback.", 2);
    }
    const confirmed = (appName: string) => {
      if (values["--confirm"] !== appName) {
        throw new MigrationError(`Pass --confirm ${appName} to deploy.`, 2);
      }
      if (!/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
        throw new MigrationError("Set CLOUDFLARE_ACCOUNT_ID to the target account.", 2);
      }
    };

    // Incident modes come first: a broken config or release must not block them.
    if (flags.has("--freeze") || rollback) {
      const name = values["--env"];
      if (!isEnvironmentName(name)) throw new MigrationError("Pass --env staging or production.", 2);
      const appName = `simplefolio-${name}`;
      if (!flags.has("--apply")) throw new MigrationError("Incident modes need --apply.", 2);
      if (rollback && !isRealDatabaseId(rollback)) {
        throw new MigrationError("--rollback needs the recorded version ID.", 2);
      }
      if (rollback && !flags.has("--external-freeze-verified")) {
        throw new MigrationError(
          "A rollback restores that version's variables. Block writes outside the Worker, then pass --external-freeze-verified.",
          2,
        );
      }
      confirmed(appName);
      if (rollback) {
        // A version keeps its own bindings, so it can reconnect an old database.
        const expected = values["--database-id"] ?? env.D1_DATABASE_ID;
        if (!isRealDatabaseId(expected)) {
          throw new MigrationError("--rollback needs the expected database UUID (--database-id or D1_DATABASE_ID).", 2);
        }
        const bound = await steps.rollbackDatabases(appName, rollback);
        if (bound.deployed !== expected || bound.target !== expected) {
          throw new MigrationError(
            `Refusing to roll back: the deployed version binds D1 ${bound.deployed}, version ${rollback} binds ${bound.target}, ` +
              `and ${expected} was expected. A rollback restores that version's bindings.`,
            2,
          );
        }
        if (!isDatabaseName(name, await steps.databaseName(expected))) {
          throw new MigrationError(`Refusing to roll back: the account has no ${name} database with that UUID.`, 2);
        }
        await steps.rollback(appName, rollback);
        console.log(`Rolled ${appName} back to ${rollback}. Keep the external write freeze until it is verified.`);
      } else {
        await steps.freeze(appName);
        console.log(`${appName} is in maintenance. Its schedules and other writers are not changed. ${RECHECK}`);
      }
      return;
    }

    const configs = loadConfigs(configPaths);
    const checked = checkEnvironment(
      configs,
      values["--env"] ?? "",
      values["--database-id"] ?? env.D1_DATABASE_ID,
    );
    if (!("target" in checked)) {
      throw new MigrationError(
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
    const maintenance = flags.has("--maintenance") ? true : flags.has("--unfreeze") ? false : undefined;
    // A normal deploy uploads the configured value, which would freeze a live app.
    if (maintenance === undefined && isOn(String(configs.app.env?.[target.env]?.vars?.MAINTENANCE_MODE))) {
      throw new MigrationError(
        `env.${target.env} configures MAINTENANCE_MODE on. Pass --maintenance to deploy frozen, or --unfreeze.`,
        2,
      );
    }
    const assertNotHeld = async () => {
      const live = await steps.liveState(target.appName);
      if (maintenance === undefined && live && (live.frozen || !live.latestIsDeployed)) {
        throw new MigrationError(
          `${target.appName} is frozen or rolled back. Pass --maintenance to stay frozen, or --unfreeze.`,
          2,
        );
      }
      return live;
    };
    await assertNoLocalEnvFiles(projectDir);
    await steps.assertCommitted();
    const atStart = await assertNotHeld();
    await (flags.has("--prebuilt") ? steps.verifyBuild() : steps.build());
    if ((await steps.databaseId(target)) !== target.databaseId) {
      throw new MigrationError(
        `The account's ${target.databaseName} database does not have the expected UUID.`,
        2,
      );
    }
    await steps.migrate(target);
    await steps.deployPublisher(target);
    if (!tesouroManifestSchema.safeParse(await steps.activeRelease(target)).success) {
      throw new MigrationError(
        `${target.bucketName} has no readable, valid active.json. Publish Tesouro data, then run again. The app was not deployed.`,
      );
    }
    // Again, since a freeze may have started during the build. This also stops
    // --unfreeze from lifting a freeze that is newer than the run.
    const before = await assertNotHeld();
    if (before?.deploymentIds.join() !== atStart?.deploymentIds.join()) {
      throw new MigrationError(
        `${target.appName} was deployed or frozen while this run was in progress. The app was not uploaded. ${RECHECK}`,
        2,
      );
    }
    await deployAppChecked(steps, target, maintenance, before);
    await steps.deploySync(target);
    console.log(`Deployed ${target.env}. Set secrets and run the smoke checks before use.`);
  });
}

if (isMainModule(import.meta.url)) {
  void runDeployCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
