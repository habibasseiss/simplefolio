/** Pre-staging findings: private staging triggers and environment-safe runbooks. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readConfig } from "../../scripts/migration/target";
import type { WorkerConfig, WorkerEnvConfig } from "../../scripts/ops/environment";

const read = (path: string) => readFileSync(path, "utf8");
/** Shell commands of a Markdown file, with continuation lines joined. */
const commands = (path: string) =>
  [...read(path).matchAll(/```bash\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1].replace(/\\\n\s*/g, " ").split("\n"))
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

const RUNBOOKS = [
  "docs/cloudflare-operations.md",
  "workers/sync/README.md",
  "workers/tesouro/README.md",
];

interface Trigger {
  config: string;
  name: string;
  main: string;
  binding: string;
  target: string;
}
const TRIGGERS: Trigger[] = [
  {
    config: "workers/sync/wrangler.trigger.jsonc",
    name: "simplefolio-sync-trigger-staging",
    main: "index.ts",
    binding: "APP",
    target: "simplefolio-staging",
  },
  {
    config: "tests/smoke/wrangler.probe-trigger.jsonc",
    name: "simplefolio-probe-trigger-staging",
    main: "probe-forwarder.ts",
    binding: "PROBE",
    target: "simplefolio-provider-probe-staging",
  },
];

describe.each(TRIGGERS)("staging-only trigger $config", ({ config, name, main, binding, target }) => {
  const parsed = () => readConfig(config) as WorkerConfig & Record<string, unknown>;

  it("binds nothing without --env staging and has no other environment", () => {
    expect(Object.keys(parsed().env ?? {})).toEqual(["staging"]);
    expect(Object.keys(parsed()).filter((key) => key !== "$schema" && key !== "env").sort()).toEqual(
      ["compatibility_date", "compatibility_flags", "main", "name", "preview_urls", "workers_dev"],
    );
    expect(parsed().main).toContain(main);
  });

  it("is private, unscheduled and bound only to the staging Worker", () => {
    const staging = parsed().env!.staging as WorkerEnvConfig;
    expect(staging).toEqual({
      name,
      workers_dev: false,
      preview_urls: false,
      triggers: { crons: [] },
      services: [{ binding, service: target, remote: true }],
    });
    expect(parsed().workers_dev).toBe(false);
    expect(parsed().preview_urls).toBe(false);
    expect(JSON.stringify(parsed())).not.toContain("production");
  });
});

it("targets exactly the Workers that staging deploys", () => {
  const sync = readConfig("workers/sync/wrangler.jsonc") as WorkerConfig;
  expect(sync.env!.staging.services).toEqual([{ binding: "APP", service: "simplefolio-staging" }]);
  const probe = readConfig("tests/smoke/wrangler.probe.jsonc") as WorkerConfig;
  expect(probe.env!.staging).toEqual({
    name: "simplefolio-provider-probe-staging",
    workers_dev: false,
    preview_urls: false,
    define: { __dirname: '"/"' },
  });
  expect(probe.routes).toBeUndefined();
});

describe("runbooks name the environment's own resources", () => {
  it.each(RUNBOOKS)("%s sets every secret with --env", (path) => {
    const puts = commands(path).filter((line) => line.includes("wrangler secret put"));
    for (const line of puts) expect(line).toMatch(/--env (<env>|staging|production)(\s|$)/);
  });

  it.each(RUNBOOKS)("%s only touches suffixed R2 buckets", (path) => {
    for (const line of commands(path).filter((l) => l.includes("wrangler r2 object"))) {
      expect(line).toMatch(/ simplefolio-tesouro-<env>\//);
    }
  });

  it("checks the alternate URLs of all three Workers of the environment", () => {
    const smoke = commands("workers/sync/README.md").find((line) => line.includes("smoke:access -- ") && line.includes("--alternate-url"))!;
    for (const worker of ["simplefolio-<env>", "simplefolio-sync-<env>", "simplefolio-tesouro-ingest-<env>"]) {
      expect(smoke).toContain(`--alternate-url "https://${worker}.<subdomain>.workers.dev"`);
    }
    expect(read("workers/sync/README.md")).not.toMatch(/https:\/\/simplefolio\.<subdomain>/);
  });
});

describe("operations guide", () => {
  const guide = () => read("docs/cloudflare-operations.md");
  const at = (needle: string) => {
    const index = guide().indexOf(needle);
    expect(index, needle).toBeGreaterThanOrEqual(0);
    return index;
  };

  it("documents the two staging sync runs and the provider egress gate", () => {
    const lines = commands("docs/cloudflare-operations.md");
    const dev = (config: string) =>
      lines.find((line) => line.includes(`wrangler dev --config ${config}`) && !line.includes("--local"));
    for (const { config } of TRIGGERS) expect(dev(config)).toContain("--env staging");
    expect(dev(TRIGGERS[0].config)).toContain("--test-scheduled");
    expect(lines.filter((line) => line.includes("/__scheduled")).length).toBeGreaterThanOrEqual(2);
    expect(lines.some((line) => line.startsWith("npm run smoke:providers -- --url http://127.0.0.1:"))).toBe(true);
    expect(guide()).toContain("Local evidence");
    expect(guide()).toContain("Cloudflare evidence");
  });

  it("orders the production cutover: prepare, import, verify, then a frozen deploy", () => {
    const section = guide().slice(at("## 11. Production cutover"));
    const order = [
      "npm run migration:export -- --out",
      "npm run migration:prepare -- --target remote --env production",
      "npm run migration:import -- --target remote --env production",
      "npm run migration:verify -- --target remote --env production",
      "--confirm simplefolio-production --maintenance",
    ].map((step) => section.indexOf(step));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("makes the local freeze the emergency route and says CI cannot run yet", () => {
    expect(guide()).toMatch(/Emergency route: freeze from a local checkout/);
    expect(guide()).toMatch(/default branch/);
    expect(guide()).toMatch(/--apply --confirm simplefolio-<env> --freeze/);
  });
});
