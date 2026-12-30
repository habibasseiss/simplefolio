import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertCleanOpenNextOutput,
  assertNoLocalEnvFiles,
} from "../../scripts/cf-build-guard";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "simplefolio-cf-guard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Cloudflare clean build guard (scripts/cf-build-guard.ts)", () => {
  it("allows a clean project directory with only .env.example", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, ".env.example"), "CRON_SECRET=example\n");
    await mkdir(join(dir, "workers/sync"), { recursive: true });
    await writeFile(join(dir, "workers/sync/wrangler.jsonc"), "{}\n");

    await expect(assertNoLocalEnvFiles(dir)).resolves.toBeUndefined();
  });

  it.each([
    ".env",
    ".env.local",
    ".env.production",
    ".env.production.local",
    ".dev.vars",
    ".dev.vars.staging",
    "workers/sync/.dev.vars",
    "workers/tesouro/.env",
  ])("fails closed when local env file %s exists without reading or leaking its contents", async (relPath) => {
    const dir = await makeTempDir();
    const target = join(dir, relPath);
    await mkdir(resolve(target, ".."), { recursive: true });
    const sentinel = "SYNTHETIC_SENTINEL_SECRET_DO_NOT_LEAK_42";
    await writeFile(target, `CRON_SECRET=${sentinel}\n`);

    await expect(assertNoLocalEnvFiles(dir)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(relPath);
      expect(message).not.toContain(sentinel);
      return true;
    });
  });

  it("allows clean .open-next output with empty next-env.mjs and no .env files", async () => {
    const dir = await makeTempDir();
    const openNextDir = join(dir, ".open-next");
    await mkdir(join(openNextDir, "cloudflare"), { recursive: true });
    await mkdir(join(openNextDir, "server-functions/default"), { recursive: true });
    await writeFile(
      join(openNextDir, "cloudflare/next-env.mjs"),
      "export const production = {};\nexport const development = {};\nexport const test = {};\n",
    );

    await expect(assertCleanOpenNextOutput(openNextDir)).resolves.toBeUndefined();
  });

  it("fails closed when .open-next/cloudflare/next-env.mjs embeds any env values without leaking the value", async () => {
    const dir = await makeTempDir();
    const openNextDir = join(dir, ".open-next");
    await mkdir(join(openNextDir, "cloudflare"), { recursive: true });
    const sentinel = "SYNTHETIC_EMBEDDED_CRON_SECRET_99";
    await writeFile(
      join(openNextDir, "cloudflare/next-env.mjs"),
      `export const production = {"CRON_SECRET":"${sentinel}"};\nexport const development = {};\nexport const test = {};\n`,
    );

    await expect(assertCleanOpenNextOutput(openNextDir)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).toMatch(/next-env\.mjs/i);
        expect(message).not.toContain(sentinel);
        return true;
      },
    );
  });

  it("fails closed when .open-next contains any copied .env* or .dev.vars* file", async () => {
    const dir = await makeTempDir();
    const openNextDir = join(dir, ".open-next");
    await mkdir(join(openNextDir, "cloudflare"), { recursive: true });
    await mkdir(join(openNextDir, "server-functions/default"), { recursive: true });
    await writeFile(
      join(openNextDir, "cloudflare/next-env.mjs"),
      "export const production = {};\nexport const development = {};\nexport const test = {};\n",
    );
    const sentinel = "SYNTHETIC_COPIED_DOTENV_88";
    await writeFile(
      join(openNextDir, "server-functions/default/.env"),
      `CRON_SECRET=${sentinel}\n`,
    );

    await expect(assertCleanOpenNextOutput(openNextDir)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).toContain(".env");
        expect(message).not.toContain(sentinel);
        return true;
      },
    );
  });

  it("fails closed when .open-next/cloudflare/next-env.mjs is missing", async () => {
    const dir = await makeTempDir();
    const openNextDir = join(dir, ".open-next");
    await mkdir(openNextDir, { recursive: true });

    await expect(assertCleanOpenNextOutput(openNextDir)).rejects.toThrow(
      /next-env\.mjs/i,
    );
  });

  it("wires scripts/cf-build-guard.ts into package.json cf:build", async () => {
    const pkgRaw = await readFile(
      resolve(__dirname, "../../package.json"),
      "utf8",
    );
    const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["cf:build"]).toContain("cf-build-guard");
  });
});
