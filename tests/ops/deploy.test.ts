import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appDeployArgs, runDeployCli, type DeploySteps } from "../../scripts/deploy";
import {
  checkEnvironment,
  CONFIG_PATHS,
  loadConfigs,
  type Configs,
  type ConfigPaths,
} from "../../scripts/ops/environment";

const scratch = mkdtempSync(join(tmpdir(), "simplefolio-deploy-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Synthetic identifiers that the tests put in place of the real ones.
const STAGING_ID = "11111111-2222-4333-8444-555555555555";
const PRODUCTION_ID = "99999999-8888-4777-8666-555555555555";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
// The provisioned simplefolio-production database. An identifier, not a secret.
const COMMITTED_PRODUCTION_ID = "cdf30eab-a4f1-460b-831e-00d6423713bd";

/** The reviewed configuration plus the UUIDs an operator adds. */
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

const problemsOf = (configs: Configs, env = "staging", id: string | undefined = STAGING_ID) =>
  checkEnvironment(configs, env, id).problems.join("\n");

describe("named environments", () => {
  it("commits a real database for production only", () => {
    expect(problemsOf(loadConfigs(), "staging")).toContain("no real database_id");
    expect(problemsOf(loadConfigs(), "production", COMMITTED_PRODUCTION_ID)).toBe("");
  });

  it("refuses the committed production database when another UUID is expected", () => {
    expect(problemsOf(loadConfigs(), "production", PRODUCTION_ID)).toContain("not the expected one");
  });

  it("starts production frozen, with no route", () => {
    const production = loadConfigs().app.env!.production;
    expect(production.vars?.MAINTENANCE_MODE).toBe("true");
    expect(production.route).toBeUndefined();
    expect(production.routes).toBeUndefined();
  });

  it("accepts a provisioned environment whose UUID is confirmed", () => {
    expect(problemsOf(provisioned())).toBe("");
    expect(problemsOf(provisioned(), "production", PRODUCTION_ID)).toBe("");
  });

  it("keeps both schedules disabled and alternate hostnames off in every config", () => {
    const configs = loadConfigs();
    for (const config of Object.values(configs)) {
      for (const block of [config, ...Object.values(config.env!)]) {
        expect(block.workers_dev).toBe(false);
        expect(block.preview_urls).toBe(false);
      }
      for (const block of Object.values(config.env!)) {
        expect(block.triggers?.crons).toEqual([]);
      }
    }
    expect(configs.sync.triggers?.crons).toEqual([]);
    expect(configs.publisher.triggers?.crons).toEqual([]);
  });

  it.each<[string, (configs: Configs) => void, string]>([
    ["sync bound to production", (c) => (c.sync.env!.staging.services![0].service = "simplefolio-production"), "sync: APP"],
    ["publisher bucket of production", (c) => (c.publisher.env!.staging.r2_buckets![0].bucket_name = "simplefolio-tesouro-production"), "publisher: TESOURO_BUCKET"],
    ["app bucket of production", (c) => (c.app.env!.staging.r2_buckets![0].bucket_name = "simplefolio-tesouro-production"), "app: TESOURO_BUCKET"],
    ["shared database", (c) => (c.app.env!.production.d1_databases![0].database_id = STAGING_ID), "must not share"],
    ["a cron", (c) => (c.sync.env!.staging.triggers = { crons: ["0 0 * * *"] }), "crons must be empty"],
    ["inherited triggers", (c) => delete c.publisher.env!.staging.triggers, "crons must be empty"],
    ["workers.dev", (c) => (c.app.env!.staging.workers_dev = true), "workers_dev"],
    ["a private route", (c) => (c.sync.env!.staging.routes = [{ pattern: "x.example", custom_domain: true }]), "only the app"],
    ["a committed secret", (c) => (c.app.env!.staging.vars!.CRON_SECRET = "x"), "CRON_SECRET"],
    ["a missing environment", (c) => delete c.sync.env!.staging, "env.staging is not defined"],
    ["a placeholder UUID", (c) => (c.app.env!.staging.d1_databases![0].database_id = "00000000-0000-0000-0000-000000000000"), "no real database_id"],
  ])("refuses %s", (_name, breakIt, message) => {
    const configs = provisioned();
    breakIt(configs);
    expect(problemsOf(configs)).toContain(message);
  });

  it("refuses an unconfirmed, different or unknown target", () => {
    expect(checkEnvironment(provisioned(), "staging", undefined).problems).not.toHaveLength(0);
    expect(problemsOf(provisioned(), "staging", PRODUCTION_ID)).toContain("not the expected one");
    expect(problemsOf(provisioned(), "prod")).toContain("Unknown environment");
  });
});

describe("app upload arguments", () => {
  it.each<[boolean | undefined, string[]]>([
    [true, ["--var", "MAINTENANCE_MODE:true"]],
    [false, ["--var", "MAINTENANCE_MODE:false"]],
    [undefined, []],
  ])("sets maintenance %s explicitly or leaves the configured value", (maintenance, extra) => {
    expect(appDeployArgs("production", maintenance)).toEqual(["deploy", "--env", "production", ...extra]);
  });
});

describe("deploy CLI", () => {
  const calls: string[] = [];
  let release: unknown;
  let remoteId: string;
  const step = (name: string) => async () => {
    calls.push(name);
  };
  const steps: DeploySteps = {
    build: step("build"),
    verifyBuild: step("verify"),
    assertCommitted: step("committed"),
    databaseId: async () => (calls.push("info"), remoteId),
    migrate: step("migrate"),
    deployPublisher: step("publisher"),
    activeRelease: async () => (calls.push("release"), release),
    deployApp: step("app"),
    deploySync: step("sync"),
    // No Worker until the app is uploaded; then the one deployment it made.
    liveState: async () => {
      const deployed = calls.includes("app");
      calls.push("live");
      return deployed ? { frozen: false, latestIsDeployed: true, deploymentIds: ["d1"] } : undefined;
    },
    freeze: step("freeze"),
    rollback: step("rollback"),
    rollbackDatabases: async () => ({ deployed: STAGING_ID, target: STAGING_ID }),
    databaseName: async () => "simplefolio-staging",
  };
  const manifest = {
    schemaVersion: 1,
    versionId: "v1",
    latestBaseDate: "2025-12-01",
    publishedAt: "2025-12-01T16:00:00.000Z",
    sourceUrl: "https://tesouro.example.test/a.csv",
    rawKey: "versions/v1/raw.csv",
    rawSha256: "a".repeat(64),
    rawBytes: 1,
    currentKey: "versions/v1/current.json",
    currentCount: 1,
    currentBytes: 1,
    manifestKey: "versions/v1/manifest.json",
    rowCount: 1,
    bondCount: 1,
    previousVersionId: null,
    retainedVersions: [],
    bonds: [
      {
        id: "b", type: "t", maturityDate: "2030-01-01", historyKey: "versions/v1/bonds/b.json",
        rowCount: 1, bytes: 1, minBaseDate: "2025-12-01", maxBaseDate: "2025-12-01",
        hasCompra: true, hasVenda: true,
      },
    ],
  };
  let paths: ConfigPaths;
  let errors: string[];
  const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, D1_DATABASE_ID: STAGING_ID };
  const apply = ["--env", "staging", "--apply", "--confirm", "simplefolio-staging"];
  const deploy = (argv: string[], overrides: Record<string, unknown> = {}) =>
    runDeployCli(argv, { steps, configPaths: paths, env, projectDir: scratch, ...overrides });

  beforeEach(() => {
    calls.length = 0;
    release = manifest;
    remoteId = STAGING_ID;
    paths = write(provisioned(), "ok");
    errors = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  });
  afterEach(() => vi.restoreAllMocks());

  it("only checks without --apply", async () => {
    expect(await deploy(["--env", "staging"])).toBe(0);
    expect(calls).toEqual([]);
  });

  it("applies in order, verifying the database before migrating", async () => {
    expect(await deploy(apply)).toBe(0);
    expect(calls).toEqual(["committed", "live", "build", "info", "migrate", "publisher", "release", "live", "app", "live", "sync"]);
  });

  it.each<[string, string[], Record<string, string>]>([
    ["no confirmation", ["--env", "staging", "--apply"], env],
    ["the wrong confirmation", ["--env", "staging", "--apply", "--confirm", "simplefolio-production"], env],
    ["no account", apply, { D1_DATABASE_ID: STAGING_ID }],
    ["no expected database", apply, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }],
    ["a mismatched database", [...apply, "--database-id", PRODUCTION_ID], env],
    ["a second --env", ["--env", "staging", "--env", "production"], env],
  ])("refuses %s before any step", async (_name, argv, variables) => {
    expect(await deploy(argv, { env: variables })).toBe(2);
    expect(calls).toEqual([]);
  });

  it("refuses the committed staging configuration, which is not provisioned", async () => {
    expect(await deploy(apply, { configPaths: CONFIG_PATHS })).toBe(2);
    expect(calls).toEqual([]);
  });

  it("refuses the committed production database under another expected UUID", async () => {
    const argv = [
      "--env", "production", "--apply", "--confirm", "simplefolio-production",
      "--database-id", PRODUCTION_ID,
    ];
    expect(await deploy(argv, { configPaths: CONFIG_PATHS })).toBe(2);
    expect(calls).toEqual([]);
  });

  it("refuses a checkout holding env files", async () => {
    const dir = mkdtempSync(join(scratch, "dirty-"));
    writeFileSync(join(dir, ".env"), "SENTINEL=1\n");
    expect(await deploy(apply, { projectDir: dir })).toBe(1);
    expect(calls).toEqual([]);
  });

  it("does not migrate when the account's database has another UUID", async () => {
    remoteId = PRODUCTION_ID;
    expect(await deploy(apply)).toBe(2);
    expect(calls).not.toContain("migrate");
  });

  it("does not deploy the app without a published Tesouro release", async () => {
    release = undefined;
    expect(await deploy(apply)).toBe(1);
    expect(calls).not.toContain("app");
    expect(calls).not.toContain("sync");
  });

  describe("with production frozen in the committed configuration", () => {
    const production = [
      "--env", "production", "--apply", "--confirm", "simplefolio-production",
      "--database-id", PRODUCTION_ID,
    ];
    let requested: (boolean | undefined)[];
    /** The app serves whatever the upload asked for, else the configured "true". */
    const frozenSteps = (): DeploySteps => ({
      ...steps,
      deployApp: async (_target, maintenance) => {
        requested.push(maintenance);
        calls.push("app");
      },
      liveState: async () =>
        requested.length
          ? { frozen: requested[0] ?? true, latestIsDeployed: true, deploymentIds: ["d1"] }
          : undefined,
    });
    beforeEach(() => {
      requested = [];
      remoteId = PRODUCTION_ID;
    });

    it.each(["true", "1", " ON "])("refuses a normal deploy of MAINTENANCE_MODE %j before any step", async (value) => {
      const configs = provisioned();
      configs.app.env!.production.vars!.MAINTENANCE_MODE = value;
      const configPaths = write(configs, "frozen");
      expect(await deploy(production, { steps: frozenSteps(), configPaths })).toBe(2);
      expect(calls).toEqual([]);
      expect(errors.join()).toMatch(/--maintenance.*--unfreeze/);
    });

    it.each<[string, boolean]>([["--maintenance", true], ["--unfreeze", false]])(
      "%s asks for that state explicitly",
      async (flag, maintenance) => {
        expect(await deploy([...production, flag], { steps: frozenSteps() })).toBe(0);
        expect(requested).toEqual([maintenance]);
        expect(calls).toContain("sync");
      },
    );

    it("still checks the configuration without --apply", async () => {
      expect(await deploy(["--env", "production", "--database-id", PRODUCTION_ID])).toBe(0);
      expect(calls).toEqual([]);
    });
  });
});
