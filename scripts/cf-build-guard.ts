/**
 * Builds for Cloudflare only from a checkout without local env files, because
 * OpenNext copies `.env*` values into what gets uploaded.
 *
 * Usage: npm run cf:build | npm run cf:build:verify (checks without building)
 */
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export function isDisallowedEnvFilename(name: string): boolean {
  return /^\.(env|dev\.vars)(\..+)?$/i.test(name) && !/\.example$/.test(name);
}

/** Looks at file names only, so no secret is ever read. */
export async function assertNoLocalEnvFiles(projectDir: string): Promise<void> {
  const found = (await readdir(projectDir)).filter(isDisallowedEnvFilename);
  if (found.length > 0) {
    throw new Error(
      `Refusing Cloudflare build: local env files present (${found.sort().join(", ")}). ` +
        "Build from a checkout without them and set secrets with `wrangler secret put`.",
    );
  }
}

/** Errors name files and modes, never values. */
export async function assertCleanOpenNextOutput(
  openNextDir: string,
): Promise<void> {
  const files = await readdir(openNextDir, { recursive: true });
  const copied = files.filter((path) =>
    isDisallowedEnvFilename(path.split(/[\\/]/).pop() ?? ""),
  );
  if (copied.length > 0) {
    throw new Error(`Refusing .open-next: it contains ${copied.join(", ")}.`);
  }
  const source = await readFile(
    join(openNextDir, "cloudflare", "next-env.mjs"),
    "utf8",
  );
  const lines = source.split("\n").map((line) => line.trim()).filter(Boolean);
  const empty = lines.map(
    (line) => /^export const (\w+) = \{\};?$/.exec(line)?.[1],
  );
  const isClean =
    empty.every(Boolean) &&
    ["production", "development", "test"].every((mode) => empty.includes(mode));
  if (!isClean) {
    throw new Error(
      "Refusing .open-next: cloudflare/next-env.mjs must export only empty objects.",
    );
  }
}

async function main(): Promise<void> {
  await assertNoLocalEnvFiles(process.cwd());
  if (!process.argv.includes("--verify-only")) {
    execFileSync("npx", ["opennextjs-cloudflare", "build"], {
      stdio: "inherit",
    });
  }
  await assertCleanOpenNextOutput(join(process.cwd(), ".open-next"));
  console.log("[cf-build-guard] No env files or values in .open-next.");
}

if (process.argv[1]?.endsWith("cf-build-guard.ts")) {
  main().catch((error: unknown) => {
    console.error(`[cf-build-guard] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
