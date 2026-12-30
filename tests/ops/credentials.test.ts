/**
 * Credential isolation, workflow hardening and backup confidentiality, on
 * synthetic values only.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportDump, runBackupCli } from "../../scripts/backup-d1";
import { assertVerifiedBuild, runGuardedCfBuild } from "../../scripts/cf-build-guard";
import { runDeployCli, type DeploySteps } from "../../scripts/deploy";
import { applyMigrations } from "../../scripts/migration/wrangler";
import { canonicalizeJson } from "../../scripts/parity/compare";
import { openBackup, parseKey, seal, sha256 } from "../../scripts/ops/backup-format";
import { deployToolEnv, gitEnv } from "../../scripts/ops/child-env";
import { runRestoreCli } from "../../scripts/restore-d1";

const SENTINEL = "SYNTHETIC_CREDENTIAL_SENTINEL_7f3a";
const SECRET_NAMES = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_KEY",
  "CF_API_TOKEN",
  "CF_ACCESS_CLIENT_SECRET",
  "BACKUP_ENCRYPTION_KEY",
  "CRON_SECRET",
  "DATABASE_URL",
  "MIGRATION_SOURCE_URL",
  "NODE_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_CONFIG__AUTH",
  "HTTPS_PROXY",
  "SOME_UNLISTED_SECRET",
];
const ROOT = resolve(__dirname, "../..");
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-credentials-test-"));
let output: string[] = [];

beforeEach(() => {
  output = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...a) => void output.push(a.join(" ")));
  }
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function file(path: string, content: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode) chmodSync(path, mode);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd })
    .toString()
    .trim();

/** A project whose "OpenNext" dumps the environment of a nested build process. */
function fakeProject(name: string): string {
  const dir = join(scratch, name);
  file(join(dir, ".gitignore"), "node_modules/\n.open-next/\n*.dump\n");
  file(
    join(dir, "node_modules/.bin/opennextjs-cloudflare"),
    `#!/bin/sh
env > outer.dump
sh -c 'sh -c "env > nested.dump"'
mkdir -p .open-next/cloudflare
printf 'export const production = {};\\nexport const development = {};\\nexport const test = {};\\n' > .open-next/cloudflare/next-env.mjs
`,
    0o755,
  );
  git(dir, "init", "-q");
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-qm", "one");
  return dir;
}

describe("build subprocesses", () => {
  it("never see a credential, at any depth, nor the operator's home", async () => {
    const dir = fakeProject("isolated");
    const home = join(scratch, "operator-home");
    file(join(home, ".config/.wrangler/config/default.toml"), SENTINEL);
    for (const name of SECRET_NAMES) vi.stubEnv(name, SENTINEL);
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));

    await runGuardedCfBuild(dir);

    for (const dump of ["outer.dump", "nested.dump"]) {
      const seen = readFileSync(join(dir, dump), "utf8");
      expect(seen).not.toContain(SENTINEL);
      expect(seen).not.toContain(home);
      expect(seen).toMatch(/^PATH=/m);
      expect(seen).toContain("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false");
    }
  });

  it("gives deploy tools only the Cloudflare credentials, and git none", () => {
    const source: Record<string, string> = { PATH: "/bin", HOME: "/h" };
    for (const name of SECRET_NAMES) source[name] = `${SENTINEL}-${name}`;
    source.CLOUDFLARE_ACCOUNT_ID = "account";
    const tool = deployToolEnv(scratch, source);
    expect(Object.entries(tool).filter(([, v]) => v?.includes(SENTINEL)).map(([k]) => k).sort()).toEqual(
      ["CLOUDFLARE_API_TOKEN", "HTTPS_PROXY"],
    );
    expect(tool.CLOUDFLARE_ACCOUNT_ID).toBe("account");
    expect(JSON.stringify(gitEnv(source))).not.toContain(SENTINEL);
    expect(gitEnv(source).HOME).toBe("/h");
  });

  it("accepts a prebuilt artifact only for the clean commit that produced it", async () => {
    const dir = fakeProject("stamped");
    await expect(assertVerifiedBuild(dir)).rejects.toThrow(/cf:build/);
    await runGuardedCfBuild(dir);
    await expect(assertVerifiedBuild(dir)).resolves.toBeUndefined();

    git(dir, "commit", "-qm", "two", "--allow-empty");
    await expect(assertVerifiedBuild(dir)).rejects.toThrow(/cf:build/);

    // A build from uncommitted files must not pass once they are reverted.
    file(join(dir, "stray.ts"), "");
    await runGuardedCfBuild(dir);
    rmSync(join(dir, "stray.ts"));
    await expect(assertVerifiedBuild(dir)).rejects.toThrow(/cf:build/);
  });

  it.each([
    ["--skipNextBuild"],
    ["--openNextConfigPath", "other.config.ts"],
    ["--any-future-flag"],
  ])("never accepts a build made with %s, and drops the earlier stamp", async (...args) => {
    const dir = fakeProject(`extra${args[0]}`);
    await runGuardedCfBuild(dir);
    await expect(assertVerifiedBuild(dir)).resolves.toBeUndefined();

    await runGuardedCfBuild(dir, args);
    await expect(assertVerifiedBuild(dir)).rejects.toThrow(/cf:build/);

    // The next build without arguments is accepted again.
    await runGuardedCfBuild(dir);
    await expect(assertVerifiedBuild(dir)).resolves.toBeUndefined();
  });

  it("drops the earlier stamp even when the pre-build check stops the build", async () => {
    const dir = fakeProject("stopped");
    await runGuardedCfBuild(dir);
    file(join(dir, ".env"), "");
    await expect(runGuardedCfBuild(dir, ["--skipNextBuild"])).rejects.toThrow(/\.env/);
    rmSync(join(dir, ".env"));
    await expect(assertVerifiedBuild(dir)).rejects.toThrow(/cf:build/);
  });

  it("--prebuilt verifies instead of building", async () => {
    const calls: string[] = [];
    const steps = {
      build: async () => void calls.push("build"),
      verifyBuild: async () => {
        calls.push("verify");
        throw new Error("synthetic stop");
      },
      assertCommitted: async () => {},
      liveState: async () => undefined,
    } as unknown as DeploySteps;
    const { loadConfigs, CONFIG_PATHS } = await import("../../scripts/ops/environment");
    const configs = structuredClone(loadConfigs());
    const id = "11111111-2222-4333-8444-555555555555";
    configs.app.env!.staging.d1_databases![0].database_id = id;
    const configPaths = { ...CONFIG_PATHS };
    for (const key of ["app", "sync", "publisher"] as const) {
      configPaths[key] = join(scratch, `prebuilt-${key}.json`);
      writeFileSync(configPaths[key], JSON.stringify(configs[key]));
    }
    const code = await runDeployCli(
      ["--env", "staging", "--apply", "--confirm", "simplefolio-staging", "--prebuilt"],
      { steps, configPaths, projectDir: scratch, env: { CLOUDFLARE_ACCOUNT_ID: "0".repeat(32), D1_DATABASE_ID: id } },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["verify"]);
  });
});

const workflow = readFileSync(join(ROOT, ".github/workflows/cloudflare.yml"), "utf8");

/** The text of one `- ` step, found by a string it contains. */
const steps = () => workflow.split(/^ {6}- /m).slice(1);

describe("workflow", () => {
  it("pins every action to a full commit SHA with its release noted", () => {
    const uses = workflow.match(/uses:.*$/gm)!;
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/^uses: actions\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("gives the Cloudflare token only to the freeze and prebuilt deploy steps", () => {
    const secret = steps().filter((s) => s.includes("secrets."));
    expect(secret).toHaveLength(2);
    expect(secret[0]).toContain("--freeze");
    expect(secret[1]).toContain("--prebuilt");
    expect(workflow).not.toMatch(/^ {0,4}env:\n(?: .*\n)*? +.*secrets\./m);
    const deploy = workflow.slice(workflow.indexOf("\n  deploy:"));
    expect(deploy.indexOf("npm run cf:build")).toBeGreaterThan(0);
    expect(deploy.indexOf("npm run cf:build")).toBeLessThan(deploy.indexOf("secrets."));
  });

  it.each<[string, number, string, boolean]>([
    ["the expected refusal", 2, "app: the configured database_id is not the expected one.", true],
    ["a crash", 1, "app: the configured database_id is not the expected one.", false],
    ["a different refusal", 2, "Unknown argument.", false],
    ["acceptance", 0, "Configuration for staging is consistent.", false],
  ])("negative step on %s", (_name, status, message, passes) => {
    const step = steps().find((s) => s.startsWith("name: An unprovisioned"))!;
    const script = step
      .slice(step.indexOf("run: |\n") + 7)
      .split("\n")
      .filter((line) => line.startsWith("          "))
      .join("\n");
    const bin = join(scratch, `npm-${status}-${message.length}`);
    file(join(bin, "npm"), `#!/bin/sh\necho "Migration failed: Refusing to deploy:"\necho "  - ${message}"\nexit ${status}\n`, 0o755);
    const run = spawnSync("bash", ["-e", "-c", script], { env: { PATH: `${bin}:${process.env.PATH}` } as never });
    expect(run.status === 0).toBe(passes);
  });
});

const KEY = "ab".repeat(32);
const env = { BACKUP_ENCRYPTION_KEY: KEY };

describe("backup contents", () => {
  const source = join(scratch, "d1");
  const out = join(scratch, "backups");
  let manifestPath: string;

  beforeAll(async () => {
    await applyMigrations({ persistTo: source, databaseName: "simplefolio" });
    const code = await runBackupCli(["--env", "local", "--persist-to", source, "--out", out], {
      env,
      now: () => new Date("2026-03-01T00:00:00.000Z"),
      dump: async (from) => {
        const dumped = await exportDump(from);
        return { ...dumped, sql: `${dumped.sql}\nINSERT INTO users (id, name, created_at) VALUES ('u1', 'synthetic-owner-name', 0);\n` };
      },
    });
    expect(code).toBe(0);
    manifestPath = join(out, "local-20260301T000000000Z.manifest.json");
  }, 90_000);

  async function userDump() {
    const dumped = await exportDump({ environment: "local", persistTo: source, databaseName: "simplefolio", databaseId: null });
    return `${dumped.sql}\nINSERT INTO users (id, name, created_at) VALUES ('u1', 'synthetic-owner-name', 0);\n`;
  }

  const read = () => JSON.parse(readFileSync(manifestPath, "utf8"));

  /** Writes a variant next to the original and returns its manifest path. */
  function variant(name: string, manifest: object, sealed?: Buffer): string {
    const dir = join(scratch, name);
    const original = read();
    const bytes = sealed ?? readFileSync(join(out, original.file));
    file(join(dir, original.file), "");
    writeFileSync(join(dir, original.file), bytes);
    const path = join(dir, "m.manifest.json");
    writeFileSync(path, JSON.stringify(manifest));
    return path;
  }

  it("keeps row counts and hashes out of the plaintext manifest", () => {
    const manifest = read();
    expect(manifest.format).toBe(2);
    expect(manifest).not.toHaveProperty("tables");
    const { tables } = openBackup(manifestPath, parseKey(KEY));
    expect(tables.users.count).toBe(1);
    expect(readFileSync(manifestPath, "utf8")).not.toContain(tables.users.sha256);
  });

  it("fails closed on any alteration, without saying what the file holds", () => {
    const manifest = read();
    const sealed = readFileSync(join(out, manifest.file));
    const flipped = Buffer.from(sealed);
    flipped[20] ^= 1;
    const cases: [object, Buffer?][] = [
      [{ ...manifest, cipherSha256: sha256(flipped) }, flipped],
      [{ ...manifest, cipherSha256: sha256(sealed.subarray(0, 20)) }, sealed.subarray(0, 20)],
      [{ ...manifest, createdAt: "2026-03-02T00:00:00.000Z" }],
      [{ ...manifest, environment: "production" }],
      [{ ...manifest, format: 1, tables: {} }],
      [{ ...manifest, format: 3 }],
      [{ ...manifest, tables: {} }],
    ];
    for (const [index, [altered, bytes]] of cases.entries()) {
      const path = variant(`altered-${index}`, altered, bytes);
      expect(() => openBackup(path, parseKey(KEY))).toThrow();
    }
    expect(() => openBackup(manifestPath, parseKey("cd".repeat(32)))).toThrow(/cannot be decrypted/);
  });

  it("rejects authenticated contents whose hashes do not describe the rows", async () => {
    const header = read();
    delete header.cipherSha256;
    const { tables } = openBackup(manifestPath, parseKey(KEY));
    const forged = { ...tables, users: { count: 0, sha256: "0".repeat(64) } };
    const sealed = seal({ sql: await userDump(), tables: forged }, header, parseKey(KEY));
    const path = variant("mismatch", { ...header, cipherSha256: sha256(sealed) }, sealed);
    expect(() => openBackup(path, parseKey(KEY))).toThrow(/rows do not match/);
  }, 90_000);

  it("still restores a format 1 backup, and refuses one with altered hashes", async () => {
    const { tables } = openBackup(manifestPath, parseKey(KEY));
    // The format 1 writer, kept here so that old backups stay readable.
    const current = openBackup(manifestPath, parseKey(KEY));
    const sql = await userDump();
    const header: Record<string, unknown> = { ...current.manifest, format: 1, tables };
    delete header.cipherSha256;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", parseKey(KEY), iv);
    cipher.setAAD(Buffer.from(JSON.stringify(canonicalizeJson(header))));
    const body = Buffer.concat([cipher.update(gzipSync(sql)), cipher.final()]);
    const sealed = Buffer.concat([Buffer.from("SFBK1"), iv, body, cipher.getAuthTag()]);
    const legacy = variant("legacy", { ...header, cipherSha256: sha256(sealed) }, sealed);

    expect(openBackup(legacy, parseKey(KEY)).tables).toEqual(tables);
    const target = join(scratch, "legacy-restored");
    const restore = (from: string, to: string) =>
      runRestoreCli(["--target", "local", "--persist-to", to, "--from", from], { env });
    expect(await restore(legacy, target)).toBe(0);
    expect(output).toContain("users: 1 rows restored and matched");

    const forged = { ...header, tables: { ...tables, users: { count: 0, sha256: "0" } }, cipherSha256: sha256(sealed) };
    const refused = join(scratch, "never-written");
    expect(await restore(variant("forged", forged, sealed), refused)).toBe(1);
    expect(existsSync(refused)).toBe(false);
    expect(output.join("\n")).not.toContain("synthetic-owner-name");
  }, 90_000);
});
