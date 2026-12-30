/** Regressions for the Task 10 review: isolation, freeze, rollback and publishing. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBackupCli, exportDump } from "../../scripts/backup-d1";
import { runDeployCli, type DeploySteps } from "../../scripts/deploy";
import { applyMigrations } from "../../scripts/migration/wrangler";
import { readConfig } from "../../scripts/migration/target";
import { createCloudflareApi, type LiveState } from "../../scripts/ops/cloudflare-api";
import { checkEnvironment, loadConfigs, type Configs, type ConfigPaths, type WorkerConfig } from "../../scripts/ops/environment";
import { runRestoreCli } from "../../scripts/restore-d1";
import { runDeltaCli } from "../../scripts/rollback-delta";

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
  configs.app.env!.production.d1_databases![0].database_name = "simplefolio-production-restored";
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
  expect(output.filter((l) => l.startsWith("Migration failed"))).toEqual([]);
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

  it.each(["simplefolio-staging", "simplefolio-productionx", "other"])("refuses the name %s", (name) => {
    const configs = provisioned();
    configs.app.env!.production.d1_databases![0].database_name = name;
    expect(problemsOf(configs, "production", PRODUCTION_ID)).toContain("app: DB must be");
  });
});

describe("exact bindings and routes", () => {
  const prodDb = { binding: "OTHER", database_name: "simplefolio-production", database_id: PRODUCTION_ID };
  const prodBucket = { binding: "OTHER", bucket_name: "simplefolio-tesouro-production" };
  // The cases add keys that the typed configs do not declare.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = Record<string, any>;
  it.each<[string, (c: Loose) => void]>([
    ["a second D1 on the app", (c) => c.app.env.staging.d1_databases.push(prodDb)],
    ["a second R2 on the app", (c) => c.app.env.staging.r2_buckets.push(prodBucket)],
    ["D1 on the publisher", (c) => (c.publisher.env.staging.d1_databases = [prodDb])],
    ["a second service on sync", (c) => c.sync.env.staging.services.push({ binding: "X", service: "simplefolio-production" })],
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

describe("maintenance freeze and rollback", () => {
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
    freeze: step("freeze"),
    rollbackDatabases: async () => ({ deployed: STAGING_ID, target: STAGING_ID }),
    databaseName: async () => "simplefolio-staging",
    rollback: async (name, version) => void calls.push(`rollback ${name} ${version}`),
  };
  const variables = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID };
  const confirm = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging"];
  const deploy = (argv: string[]) =>
    runDeployCli(argv, { steps, env: variables, projectDir: scratch, configPaths: write(provisioned(), "freeze") });
  beforeEach(() => {
    calls.length = 0;
    live = { frozen: false, latestIsDeployed: true, deploymentIds: ["d1"] };
  });

  it("freezes with no build, migration, R2 or checkout dependency", async () => {
    writeFileSync(join(scratch, ".env"), "SENTINEL=1\n");
    try {
      expect(
        await runDeployCli([...confirm, "--freeze"], {
          steps, env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, projectDir: scratch,
        }),
      ).toBe(0);
    } finally {
      rmSync(join(scratch, ".env"));
    }
    expect(calls).toEqual(["freeze"]);
  });

  it.each([
    ["a frozen app", { frozen: true, latestIsDeployed: true, deploymentIds: ["d1"] }],
    ["a rolled-back app", { frozen: false, latestIsDeployed: false, deploymentIds: ["d1"] }],
  ])("does not let a normal deploy replace %s", async (_name, state) => {
    live = state;
    expect(await deploy(confirm)).toBe(2);
    expect(calls).not.toContain("build");
    expect(calls).not.toContain("migrate");
    expect(calls).not.toContain("app");
  });

  it("requires a version and an independent freeze to roll back", async () => {
    expect(await deploy([...confirm, "--rollback", VERSION])).toBe(2);
    expect(await deploy([...confirm, "--rollback", "--external-freeze-verified"])).toBe(2);
    expect(await deploy([...confirm, "--rollback", "latest", "--external-freeze-verified"])).toBe(2);
    expect(calls).toEqual([]);
    expect(await deploy([...confirm, "--rollback", VERSION, "--external-freeze-verified"])).toBe(0);
    expect(calls).toEqual([`rollback simplefolio-staging ${VERSION}`]);
  });

  function fakeApi(latest: string, deployed: string) {
    const bindings = [
      { type: "d1", name: "DB", id: "x" },
      { type: "plain_text", name: "MAINTENANCE_MODE", text: "false" },
    ];
    const patches: unknown[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace(/^.*\/workers\/scripts\/simplefolio-staging/, "");
      let result: unknown;
      if (init?.method === "PATCH") {
        const settings = JSON.parse(await ((init.body as FormData).get("settings") as Blob).text());
        patches.push(settings);
        bindings[1].text = settings.bindings.at(-1).text;
        result = {};
      } else if (path === "/deployments") result = { deployments: [{ id: "d1", versions: [{ version_id: deployed, percentage: 100 }] }] };
      // Oldest first: the order of the list is not relied on.
      else if (path === "/versions?deployable=true") {
        result = {
          items: [
            { id: "older", metadata: { created_on: "2026-01-01T00:00:00Z" } },
            { id: latest, metadata: { created_on: "2026-02-01T00:00:00Z" } },
          ],
        };
      }
      else if (path === `/versions/${deployed}`) result = { resources: { bindings } };
      else if (path === "/settings") result = { bindings };
      return Response.json({ success: true, result });
    };
    return { api: createCloudflareApi({ accountId: ACCOUNT, token: "synthetic", fetchImpl }), patches };
  }

  it("patches only the maintenance var and inherits every other binding", async () => {
    const { api, patches } = fakeApi(VERSION, VERSION);
    await api.freeze("simplefolio-staging");
    expect(patches).toEqual([
      { bindings: [{ type: "inherit", name: "DB" }, { type: "plain_text", name: "MAINTENANCE_MODE", text: "true" }] },
    ]);
    expect((await api.liveState("simplefolio-staging"))?.frozen).toBe(true);
  });

  it("refuses to patch when a newer upload is not the deployed version", async () => {
    const { api, patches } = fakeApi("newer", VERSION);
    await expect(api.freeze("simplefolio-staging")).rejects.toThrow(/not the latest/);
    expect(patches).toEqual([]);
  });

  it("keeps a CI freeze independent and offers no silent unfreeze", () => {
    const workflow = readFileSync(".github/workflows/cloudflare.yml", "utf8");
    const freeze = workflow.slice(workflow.indexOf("\n  freeze:"), workflow.indexOf("\n  deploy:"));
    expect(freeze).toContain("--freeze");
    expect(freeze).not.toMatch(/needs:|cf:build|migrat/);
    expect(workflow).toContain("freeze-only");
    expect(workflow).toContain("--maintenance");
    expect(workflow).toContain("--unfreeze");
  });
});

describe("a freeze during a deploy", () => {
  const variables = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID };
  const confirm = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging"];
  const manifest = { schemaVersion: 1, versionId: "v1", latestBaseDate: "2025-12-01", publishedAt: "2025-12-01T16:00:00.000Z", sourceUrl: "https://tesouro.example.test/a.csv", rawKey: "versions/v1/raw.csv", rawSha256: "a".repeat(64), rawBytes: 1, currentKey: "versions/v1/current.json", currentCount: 1, currentBytes: 1, manifestKey: "versions/v1/manifest.json", rowCount: 1, bondCount: 1, previousVersionId: null, retainedVersions: [], bonds: [{ id: "b", type: "t", maturityDate: "2030-01-01", historyKey: "versions/v1/bonds/b.json", rowCount: 1, bytes: 1, minBaseDate: "2025-12-01", maxBaseDate: "2025-12-01", hasCompra: true, hasVenda: true }] };

  /** The app as the Workers API shows it; every change adds a deployment. */
  function world() {
    const app = { frozen: false, ids: ["d0"] };
    const calls: string[] = [];
    const change = (frozen: boolean) => {
      app.frozen = frozen;
      app.ids.unshift(`d${app.ids.length}`);
    };
    const hooks: {
      build?: () => Promise<unknown>;
      beforeUpload?: () => Promise<unknown>;
      afterUpload?: () => Promise<unknown>;
      unreadable?: boolean;
      freezeFails?: boolean;
      /** Makes the upload serve this state instead of the requested one. */
      servesFrozen?: boolean;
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
      deployApp: async (_target, maintenance) => {
        calls.push("app");
        await hooks.beforeUpload?.();
        change(hooks.servesFrozen ?? maintenance ?? false);
        uploaded = true;
        await hooks.afterUpload?.();
      },
      deploySync: step("sync"),
      liveState: async () => {
        if (uploaded && hooks.unreadable) throw new Error("unreadable");
        return { frozen: app.frozen, latestIsDeployed: true, deploymentIds: [...app.ids] };
      },
      freeze: async () => {
        calls.push("freeze");
        if (hooks.freezeFails) throw new Error("synthetic");
        change(true);
      },
      rollback: step("rollback"),
      rollbackDatabases: async () => ({ deployed: STAGING_ID, target: STAGING_ID }),
      databaseName: async () => "simplefolio-staging",
    };
    const run = (argv: string[]) =>
      runDeployCli(argv, { steps, env: variables, projectDir: scratch, configPaths: write(provisioned(), "race") });
    const operatorFreeze = () => run([...confirm, "--freeze"]);
    return { app, calls, hooks, run, operatorFreeze };
  }
  const said = () => output.join("\n");

  it.each(["beforeUpload", "afterUpload"] as const)("stays frozen and skips sync (freeze %s)", async (when) => {
    const w = world();
    w.hooks[when] = w.operatorFreeze;
    expect(await w.run(confirm)).toBe(1);
    expect(w.app.frozen).toBe(true);
    expect(w.calls).not.toContain("sync");
    expect(said()).toMatch(/gh run cancel/);
    expect(said()).toMatch(/check the freeze again/i);
  });

  it("lifts a freeze with --unfreeze and only then deploys the scheduler", async () => {
    const w = world();
    await w.operatorFreeze();
    expect(await w.run([...confirm, "--unfreeze"])).toBe(0);
    expect(w.app.frozen).toBe(false);
    expect(w.calls).toContain("sync");
  });

  it.each([
    ["--unfreeze leaves the app frozen", ["--unfreeze"], true],
    ["a normal deploy ends up frozen", [], true],
    ["--maintenance leaves the app writable", ["--maintenance"], false],
  ])("fails, restores maintenance and skips sync when %s", async (_name, mode, servesFrozen) => {
    const w = world();
    w.hooks.servesFrozen = servesFrozen;
    expect(await w.run([...confirm, ...mode])).toBe(1);
    expect(w.app.frozen).toBe(true);
    expect(w.calls).toContain("freeze");
    expect(w.calls).not.toContain("sync");
    expect(said()).not.toMatch(/Deployed staging/);
  });

  it("does not let --unfreeze lift a freeze made during the build", async () => {
    const w = world();
    w.hooks.build = w.operatorFreeze;
    expect(await w.run([...confirm, "--unfreeze"])).toBe(2);
    expect(w.app.frozen).toBe(true);
    expect(w.calls).not.toContain("app");
  });

  it("restores a freeze when the upload fails after replacing it", async () => {
    const w = world();
    w.hooks.beforeUpload = w.operatorFreeze;
    w.hooks.afterUpload = async () => {
      throw new Error("trigger update failed");
    };
    expect(await w.run(confirm)).toBe(1);
    expect(w.app.frozen).toBe(true);
    expect(w.calls).not.toContain("sync");
  });

  it("changes nothing when the upload fails without deploying", async () => {
    const w = world();
    w.hooks.beforeUpload = async () => {
      throw new Error("upload failed");
    };
    expect(await w.run(confirm)).toBe(1);
    expect(w.calls).not.toContain("freeze");
    expect(w.calls).not.toContain("sync");
  });

  it("freezes and skips sync when the result cannot be read", async () => {
    const w = world();
    w.hooks.unreadable = true;
    expect(await w.run(confirm)).toBe(1);
    expect(w.app.frozen).toBe(true);
    expect(w.calls).not.toContain("sync");
  });

  it("says to freeze outside the Worker when the freeze cannot be restored", async () => {
    const w = world();
    w.hooks.afterUpload = async () => {
      w.app.ids.unshift("other");
      w.hooks.freezeFails = true;
    };
    expect(await w.run(confirm)).toBe(1);
    expect(w.calls).not.toContain("sync");
    expect(said()).toMatch(/NOT confirmed frozen/);
  });

  it("completes an undisturbed deploy", async () => {
    const w = world();
    expect(await w.run(confirm)).toBe(0);
    expect(w.calls).toContain("sync");
    expect(w.calls).not.toContain("freeze");
  });

  it("tells the operator to cancel deploys, check again and drain the sync", async () => {
    const w = world();
    expect(await w.operatorFreeze()).toBe(0);
    expect(said()).toMatch(/gh run cancel/);
    expect(said()).toMatch(/check the freeze again/i);
    expect(said()).toMatch(/sync already running/i);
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
        activeRelease: unused, deployApp: unused, deploySync: unused, liveState: unused, freeze: unused,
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
    ["the database is another environment's", { name: "simplefolio-production" }],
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

  it("covers cancelling deploys, binding rollback and draining the sync", () => {
    const text = runbook();
    expect(text).toContain("gh run cancel");
    expect(text).toMatch(/check the freeze again/i);
    expect(text).toMatch(/bindings, including `DB`/);
    expect(text).toMatch(/15 minutes to propagate/);
    expect(text).toMatch(/drain/i);
  });
});

describe("backup environment identity", () => {
  it("refuses a delta across environments", async () => {
    const code = await runDeltaCli(
      ["--before", manifests.staging, "--after", manifests.production, "--out", join(scratch, "cross")],
      env,
    );
    expect(code).toBe(2);
    expect(existsSync(join(scratch, "cross"))).toBe(false);
  });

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
