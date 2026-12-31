/** Regressions for the Task 10 review: isolation, rollback and publishing. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupCli, exportDump } from "../../scripts/backup-d1";
import { runDeployCli, type DeploySteps } from "../../scripts/deploy";
import { applyMigrations } from "../../scripts/ops/wrangler";
import { readConfig } from "../../scripts/ops/target";
import { createCloudflareApi, type LiveState } from "../../scripts/ops/cloudflare-api";
import { checkEnvironment, loadConfigs, type Configs, type ConfigPaths, type WorkerConfig } from "../../scripts/ops/environment";
import { runRestoreCli } from "../../scripts/restore-d1";

const KEY = "ab".repeat(32);
const env = { BACKUP_ENCRYPTION_KEY: KEY };
const STAGING_ID = "11111111-2222-4333-8444-555555555555";
const PRODUCTION_ID = "99999999-8888-4777-8666-555555555555";
const VERSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-review-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let output: string[] = [];
beforeEach(() => {
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...a) => void output.push(a.join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

function provisioned(): Configs {
  const configs = structuredClone(loadConfigs());
  configs.app.env!.staging.d1_databases![0].database_id = STAGING_ID;
  configs.app.env!.production.d1_databases![0].database_id = PRODUCTION_ID;
  return configs;
}

function write(configs: Configs, name: string): ConfigPaths {
  const paths = {} as ConfigPaths;
  for (const key of ["app", "sync", "publisher"] as const) {
    paths[key] = join(scratch, `${name}-${key}.json`);
    writeFileSync(paths[key], JSON.stringify(configs[key]));
  }
  return paths;
}

function restored(): Configs {
  const configs = provisioned();
  configs.app.env!.production.d1_databases![0].database_name = "simplefolio-restored";
  return configs;
}

const problemsOf = (configs: Configs, name = "staging", id = STAGING_ID) =>
  checkEnvironment(configs, name, id).problems.join("\n");

const source = join(scratch, "source-d1");
const manifests: Record<string, string> = {};
let offsiteNumber = 0;

/** An off-site directory as an operator prepares it. */
function offsiteDir(marker = true) {
  const dir = join(scratch, `offsite-${offsiteNumber++}`);
  mkdirSync(dir);
  if (marker) writeFileSync(join(dir, ".simplefolio-offsite"), "");
  return dir;
}
const separateDevices = (path: string) => (path.includes("offsite-") ? 2 : 1);

async function remoteBackup(name: "staging" | "production", at: string, configs = provisioned()) {
  const out = join(scratch, `out-${name}-${offsiteNumber}`);
  const code = await runBackupCli(["--env", name, "--out", out, "--offsite", offsiteDir()], {
    env,
    now: () => new Date(at),
    configPaths: write(configs, `backup-${name}`),
    deviceOf: separateDevices,
    dump: () => exportDump({ environment: "local", persistTo: source, databaseName: "simplefolio", databaseId: null }),
  });
  expect(output.filter((l) => l.startsWith("Failed:"))).toEqual([]);
  expect(code).toBe(0);
  return join(out, `${name}-${at.replace(/[-:.]/g, "")}.manifest.json`);
}

beforeAll(async () => {
  await applyMigrations({ persistTo: source, databaseName: "simplefolio" });
  manifests.staging = await remoteBackup("staging", "2026-03-01T00:00:00.000Z");
  manifests.production = await remoteBackup("production", "2026-03-02T00:00:00.000Z");
}, 90_000);

describe("restored database names", () => {
  it("passes restore, deploy check and backup under an environment-scoped name", async () => {
    const configs = restored();
    expect(problemsOf(configs, "production", PRODUCTION_ID)).toBe("");
    const paths = write(configs, "restored");
    expect(
      await runDeployCli(["--env", "production", "--database-id", PRODUCTION_ID], { configPaths: paths }),
    ).toBe(0);
    await remoteBackup("production", "2026-03-03T00:00:00.000Z", configs);
  });

  it.each(["simplefolio-staging", "simplefolio-staging-restored", "simplefoliox", "other"])("refuses the name %s", (name) => {
    const configs = provisioned();
    configs.app.env!.production.d1_databases![0].database_name = name;
    expect(problemsOf(configs, "production", PRODUCTION_ID)).toContain("app: DB must be");
  });
});

describe("exact bindings and routes", () => {
  const prodDb = { binding: "OTHER", database_name: "simplefolio", database_id: PRODUCTION_ID };
  const prodBucket = { binding: "OTHER", bucket_name: "simplefolio-tesouro-production" };
  // The cases add keys that the typed configs do not declare.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = Record<string, any>;
  it.each<[string, (c: Loose) => void]>([
    ["a second D1 on the app", (c) => c.app.env.staging.d1_databases.push(prodDb)],
    ["a second R2 on the app", (c) => c.app.env.staging.r2_buckets.push(prodBucket)],
    ["D1 on the publisher", (c) => (c.publisher.env.staging.d1_databases = [prodDb])],
    ["a second service on sync", (c) => c.sync.env.staging.services.push({ binding: "X", service: "simplefolio" })],
    ["an unexpected binding type", (c) => (c.app.env.staging.kv_namespaces = [{ binding: "K", id: "x" }])],
    ["an inherited sync route", (c) => (c.sync.routes = [{ pattern: "x.example", custom_domain: true }])],
    ["an inherited app route", (c) => (c.app.route = "x.example/*")],
    ["a shared app hostname", (c) => {
      for (const name of ["staging", "production"]) c.app.env[name].routes = [{ pattern: "x.example", custom_domain: true }];
    }],
  ])("refuses %s", (_name, breakIt) => {
    const configs = provisioned();
    breakIt(configs as unknown as Loose);
    expect(problemsOf(configs)).not.toBe("");
  });
});

describe("rollback and live state", () => {
  const calls: string[] = [];
  let live: LiveState | undefined;
  const step = (name: string) => async () => void calls.push(name);
  const steps: DeploySteps = {
    build: step("build"),
    verifyBuild: step("verify"),
    assertCommitted: step("committed"),
    databaseId: async () => (calls.push("info"), STAGING_ID),
    migrate: step("migrate"),
    deployPublisher: step("publisher"),
    activeRelease: async () => (calls.push("release"), undefined),
    deployApp: step("app"),
    deploySync: step("sync"),
    liveState: async () => (calls.push("live"), live),
    rollbackDatabases: async () => ({ deployed: STAGING_ID, target: STAGING_ID }),
    databaseName: async () => "simplefolio-staging",
    rollback: async (name, version) => void calls.push(`rollback ${name} ${version}`),
  };
  const variables = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID };
  const confirm = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging"];
  const deploy = (argv: string[]) =>
    runDeployCli(argv, { steps, env: variables, projectDir: scratch, configPaths: write(provisioned(), "rollback") });
  beforeEach(() => {
    calls.length = 0;
    live = { latestIsDeployed: true, deploymentIds: ["d1"] };
  });

  it("requires a version and an external write block to roll back", async () => {
    expect(await deploy([...confirm, "--rollback", VERSION])).toBe(2);
    expect(await deploy([...confirm, "--rollback", "--external-freeze-verified"])).toBe(2);
    expect(await deploy([...confirm, "--rollback", "latest", "--external-freeze-verified"])).toBe(2);
    expect(calls).toEqual([]);
    expect(await deploy([...confirm, "--rollback", VERSION, "--external-freeze-verified"])).toBe(0);
    expect(calls).toEqual([`rollback simplefolio-staging ${VERSION}`]);
  });

  function fakeApi(latest: string, deployed: string) {
    const fetchImpl = async (url: string | URL | Request) => {
      const path = String(url).replace(/^.*\/workers\/scripts\/simplefolio-staging/, "");
      const result = path === "/deployments"
        ? { deployments: [{ id: "d1", versions: [{ version_id: deployed, percentage: 100 }] }] }
        // Oldest first: the order of the list is not relied on.
        : {
          items: [
            { id: "older", metadata: { created_on: "2026-01-01T00:00:00Z" } },
            { id: latest, metadata: { created_on: "2026-02-01T00:00:00Z" } },
          ],
        };
      return Response.json({ success: true, result });
    };
    return createCloudflareApi({ accountId: ACCOUNT, token: "synthetic", fetchImpl });
  }

  it.each([
    [VERSION, true],
    ["newer", false],
  ])("reports whether the latest upload %s is the deployed one", async (latest, latestIsDeployed) => {
    await expect(fakeApi(latest, VERSION).liveState("simplefolio-staging"))
      .resolves.toEqual({ latestIsDeployed, deploymentIds: ["d1"] });
  });
});

describe("a rollback or deploy during a deploy", () => {
  const variables = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID };
  const confirm = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging"];
  const manifest = { schemaVersion: 1, versionId: "v1", latestBaseDate: "2025-12-01", publishedAt: "2025-12-01T16:00:00.000Z", sourceUrl: "https://tesouro.example.test/a.csv", rawKey: "versions/v1/raw.csv", rawSha256: "a".repeat(64), rawBytes: 1, currentKey: "versions/v1/current.json", currentCount: 1, currentBytes: 1, manifestKey: "versions/v1/manifest.json", rowCount: 1, bondCount: 1, previousVersionId: null, retainedVersions: [], bonds: [{ id: "b", type: "t", maturityDate: "2030-01-01", historyKey: "versions/v1/bonds/b.json", rowCount: 1, bytes: 1, minBaseDate: "2025-12-01", maxBaseDate: "2025-12-01", hasCompra: true, hasVenda: true }] };

  /** The app as the Workers API shows it; every change adds a deployment. */
  function world() {
    const app = { latestIsDeployed: true, ids: ["d0"] };
    const calls: string[] = [];
    const change = (latestIsDeployed: boolean) => {
      app.latestIsDeployed = latestIsDeployed;
      app.ids.unshift(`d${app.ids.length}`);
    };
    const hooks: {
      build?: () => Promise<unknown>;
      beforeUpload?: () => Promise<unknown>;
      afterUpload?: () => Promise<unknown>;
      unreadable?: boolean;
    } = {};
    let uploaded = false;
    const step = (name: string) => async () => void calls.push(name);
    const steps: DeploySteps = {
      build: async () => void (await hooks.build?.()),
      verifyBuild: step("verify"),
      assertCommitted: step("committed"),
      databaseId: async () => STAGING_ID,
      migrate: step("migrate"),
      deployPublisher: step("publisher"),
      activeRelease: async () => manifest,
      deployApp: async () => {
        calls.push("app");
        await hooks.beforeUpload?.();
        change(true);
        uploaded = true;
        await hooks.afterUpload?.();
      },
      deploySync: step("sync"),
      liveState: async () => {
        if (uploaded && hooks.unreadable) throw new Error("unreadable");
        return { latestIsDeployed: app.latestIsDeployed, deploymentIds: [...app.ids] };
      },
      rollback: async () => change(false),
      rollbackDatabases: async () => ({ deployed: STAGING_ID, target: STAGING_ID }),
      databaseName: async () => "simplefolio-staging",
    };
    const run = (argv: string[]) =>
      runDeployCli(argv, { steps, env: variables, projectDir: scratch, configPaths: write(provisioned(), "race") });
    const operatorRollback = () => run([...confirm, "--rollback", VERSION, "--external-freeze-verified"]);
    return { app, calls, hooks, run, operatorRollback };
  }

  it("completes an undisturbed deploy", async () => {
    const w = world();
    expect(await w.run(confirm)).toBe(0);
    expect(w.calls).toContain("sync");
  });

  it("deploys over an earlier rollback", async () => {
    const w = world();
    await w.operatorRollback();
    expect(await w.run(confirm)).toBe(0);
    expect(w.calls).toContain("sync");
  });

  it("does not upload over a rollback made during the build", async () => {
    const w = world();
    w.hooks.build = w.operatorRollback;
    expect(await w.run(confirm)).toBe(2);
    expect(w.calls).not.toContain("app");
    expect(w.calls).not.toContain("sync");
  });

  it.each(["beforeUpload", "afterUpload"] as const)("skips sync after a rollback %s", async (when) => {
    const w = world();
    w.hooks[when] = w.operatorRollback;
    expect(await w.run(confirm)).toBe(1);
    expect(w.calls).not.toContain("sync");
    expect(output.join("\n")).toMatch(/deployments list/);
  });

  it("skips sync when the upload fails", async () => {
    const w = world();
    w.hooks.beforeUpload = async () => {
      throw new Error("upload failed");
    };
    expect(await w.run(confirm)).toBe(1);
    expect(w.calls).not.toContain("sync");
  });

  it("skips sync when the result cannot be read", async () => {
    const w = world();
    w.hooks.unreadable = true;
    expect(await w.run(confirm)).toBe(1);
    expect(w.calls).not.toContain("sync");
  });
});

describe("rollback database binding", () => {
  const RESTORED_ID = "22222222-3333-4444-8555-666666666666";
  const confirm = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging", "--rollback", VERSION, "--external-freeze-verified"];
  const db = (id: string) => ({ type: "d1", name: "DB", id });

  async function attempt({
    deployed = { deployed: STAGING_ID, target: STAGING_ID },
    name = "simplefolio-staging" as string | null,
    variables = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID } as Record<string, string>,
  }) {
    const rollback = vi.fn(async () => {});
    const unused = async () => {
      throw new Error("unused");
    };
    const code = await runDeployCli(confirm, {
      env: variables,
      projectDir: scratch,
      steps: {
        build: unused, verifyBuild: unused, assertCommitted: unused, databaseId: unused, migrate: unused, deployPublisher: unused,
        activeRelease: unused, deployApp: unused, deploySync: unused, liveState: unused,
        rollback,
        rollbackDatabases: async () => deployed,
        databaseName: async () => name ?? undefined,
      },
    });
    return { code, rolledBack: rollback.mock.calls.length };
  }

  it("rolls back when both versions bind the expected database of the environment", async () => {
    expect(await attempt({})).toEqual({ code: 0, rolledBack: 1 });
    expect(await attempt({ name: "simplefolio-staging-restored" })).toEqual({ code: 0, rolledBack: 1 });
  });

  it.each<[string, Parameters<typeof attempt>[0]]>([
    ["the target binds the damaged database", { deployed: { deployed: RESTORED_ID, target: STAGING_ID }, variables: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: RESTORED_ID } }],
    ["the deployed version binds another database", { deployed: { deployed: RESTORED_ID, target: STAGING_ID } }],
    ["both bind a database that was not expected", { deployed: { deployed: RESTORED_ID, target: RESTORED_ID } }],
    ["no expected database is given", { variables: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT } }],
    ["the database is another environment's", { name: "simplefolio" }],
    ["the account does not know the database", { name: null }],
  ])("refuses when %s", async (_case, options) => {
    expect(await attempt(options)).toEqual({ code: 2, rolledBack: 0 });
  });

  function api(versions: Record<string, unknown>, deployed: unknown[] = [{ version_id: "now" }]) {
    return createCloudflareApi({
      accountId: ACCOUNT,
      token: "synthetic",
      fetchImpl: async (url) => {
        const path = String(url).replace(/^.*\/workers\/scripts\/simplefolio-staging/, "");
        const result = path === "/deployments"
          ? { deployments: [{ id: "d1", versions: deployed }] }
          : versions[path.replace("/versions/", "")];
        return Response.json({ success: true, result });
      },
    });
  }
  const version = (id: string, bindings: unknown) => ({ id, resources: { bindings } });
  const now = version("now", [db(STAGING_ID)]);
  const read = (old: unknown, deployed?: unknown[]) =>
    api({ now, old }, deployed).rollbackDatabases("simplefolio-staging", "old");

  it("reads the DB binding of the deployed and target versions", async () => {
    await expect(read(version("old", [db(RESTORED_ID)]))).resolves.toEqual({ deployed: STAGING_ID, target: RESTORED_ID });
  });

  it.each<[string, unknown]>([
    ["no version", undefined],
    ["another version", version("else", [db(STAGING_ID)])],
    ["no bindings", { id: "old", resources: {} }],
    ["no DB binding", version("old", [])],
    ["two DB bindings", version("old", [db(STAGING_ID), db(STAGING_ID)])],
    ["a DB that is not D1", version("old", [{ type: "kv_namespace", name: "DB", id: STAGING_ID }])],
    ["no database ID", version("old", [{ type: "d1", name: "DB" }])],
    ["two different IDs", version("old", [{ ...db(STAGING_ID), database_id: RESTORED_ID }])],
  ])("refuses a response with %s", async (_case, old) => {
    await expect(read(old)).rejects.toThrow();
  });

  it("refuses a split deployment", async () => {
    await expect(read(version("old", [db(STAGING_ID)]), [{ version_id: "now" }, { version_id: "old" }])).rejects.toThrow(/exactly one/);
  });
});

describe("recovery runbook", () => {
  const runbook = () => readFileSync("docs/cloudflare-operations.md", "utf8");

  it("covers binding rollback and draining the sync", () => {
    const text = runbook();
    expect(text).toMatch(/bindings, including `DB`/);
    expect(text).toMatch(/15 minutes to propagate/);
    expect(text).toMatch(/drain/i);
  });
});

describe("backup environment identity", () => {
  it("refuses to restore one environment's backup into another", async () => {
    const paths = write(provisioned(), "cross-restore");
    const remoteId = vi.fn(async () => STAGING_ID);
    const code = await runRestoreCli(
      ["--target", "remote", "--env", "staging", "--database-id", STAGING_ID, "--confirm-inactive", "--from", manifests.production],
      { env, configPath: paths.app, remoteId },
    );
    expect(code).toBe(2);
    expect(remoteId).not.toHaveBeenCalled();
  });

  it("refuses a remote restore when the account disagrees about the UUID", async () => {
    const paths = write(provisioned(), "uuid-restore");
    const code = await runRestoreCli(
      ["--target", "remote", "--env", "staging", "--database-id", STAGING_ID, "--confirm-inactive", "--from", manifests.staging],
      { env, configPath: paths.app, remoteId: async () => PRODUCTION_ID },
    );
    expect(code).toBe(2);
  });
});

describe("off-site storage", () => {
  const attempt = async (offsite: string, deviceOf = separateDevices) => {
    const dump = vi.fn(async () => {
      throw new Error("unreached");
    });
    const out = join(scratch, "offsite-check-out");
    const code = await runBackupCli(["--env", "local", "--persist-to", source, "--out", out, "--offsite", offsite], {
      env, dump, deviceOf,
    });
    expect(dump).not.toHaveBeenCalled();
    return code;
  };

  it("refuses a missing directory and does not create it", async () => {
    const missing = join(scratch, "offsite-missing");
    expect(await attempt(missing)).toBe(2);
    expect(existsSync(missing)).toBe(false);
  });

  it("refuses an unmarked directory, the same device and a link back", async () => {
    expect(await attempt(offsiteDir(false))).toBe(2);
    expect(await attempt(offsiteDir(), () => 1)).toBe(2);
    mkdirSync(join(scratch, "offsite-check-out"), { recursive: true });
    writeFileSync(join(scratch, "offsite-check-out", ".simplefolio-offsite"), "");
    const link = join(scratch, "offsite-link");
    symlinkSync(join(scratch, "offsite-check-out"), link);
    expect(await attempt(link)).toBe(2);
  });
});

describe("first Tesouro publication", () => {
  it("has a committed config that binds the real bucket of each environment", () => {
    const main = readConfig("workers/tesouro/wrangler.jsonc") as WorkerConfig;
    const publish = readConfig("workers/tesouro/wrangler.publish.jsonc") as WorkerConfig;
    // Without --env there is no bucket to write to.
    expect(publish.r2_buckets).toBeUndefined();
    for (const name of ["staging", "production"]) {
      const expected = structuredClone(main.env![name]);
      Object.assign(expected.r2_buckets![0], { remote: true });
      expect(publish.env![name]).toEqual(expected);
    }
  });

  it("documents a runbook that uses it, reads back and rolls back by version", () => {
    const runbook = readFileSync("docs/cloudflare-operations.md", "utf8");
    expect(runbook).toContain("--config workers/tesouro/wrangler.publish.jsonc");
    expect(runbook).toMatch(/r2 object get simplefolio-tesouro-<env>\/active\.json --remote/);
    expect(runbook).not.toContain("wrangler rollback --env");
    expect(runbook).toContain("--external-freeze-verified");
  });
});
