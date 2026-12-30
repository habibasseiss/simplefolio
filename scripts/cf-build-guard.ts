import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { MigrationError } from "./migration/shared";
import { buildEnv, gitEnv } from "./ops/child-env";

const ALLOWED_ENV_FILENAMES = new Set([".env.example", ".dev.vars.example"]);
const NEXT_ENV_REQUIRED_MODES = ["production", "development", "test"] as const;
const EXTRA_CHECK_DIRS = ["workers/sync", "workers/tesouro"] as const;
/** Inside `.open-next` but outside what is uploaded. */
const BUILD_STAMP = "simplefolio-build.json";

export function isDisallowedEnvFilename(filename: string): boolean {
  if (ALLOWED_ENV_FILENAMES.has(filename)) return false;
  return (
    /^\.env(\..+)?$/i.test(filename) ||
    /^\.dev\.vars(\..+)?$/i.test(filename)
  );
}

/**
 * Verifies that no local `.env*` or `.dev.vars*` files exist in the project
 * root or worker directories before running an OpenNext Cloudflare build.
 *
 * Only checks directory entries by filename — never opens or reads secret file
 * contents.
 */
export async function assertNoLocalEnvFiles(projectDir: string): Promise<void> {
  const dirsToCheck = [
    projectDir,
    ...EXTRA_CHECK_DIRS.map((sub) => join(projectDir, sub)),
  ];
  const found: string[] = [];

  for (const dir of dirsToCheck) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (isDisallowedEnvFilename(entry.name)) {
        found.push(relative(projectDir, join(dir, entry.name)));
      }
    }
  }

  if (found.length > 0) {
    found.sort();
    throw new Error(
      `Refusing Cloudflare build: local env/secret files present (${found.join(", ")}). ` +
        "OpenNext embeds .env* files into .open-next/cloudflare/next-env.mjs and copies them into server output. " +
        "Build from a clean checkout without local .env* or .dev.vars* files and provision runtime secrets via `wrangler secret put`.",
    );
  }
}

async function findDisallowedEnvFilesRecursive(
  rootDir: string,
  currentDir: string,
  found: string[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await findDisallowedEnvFilesRecursive(rootDir, fullPath, found);
    } else if (
      (entry.isFile() || entry.isSymbolicLink()) &&
      isDisallowedEnvFilename(entry.name)
    ) {
      found.push(relative(rootDir, fullPath));
    }
  }
}

/**
 * Verifies that `.open-next` output contains:
 * 1. Zero copied `.env*` or `.dev.vars*` files anywhere in the build tree.
 * 2. A valid `.open-next/cloudflare/next-env.mjs` exporting ONLY empty `{}`
 *    objects for `production`, `development`, and `test` (no embedded values).
 *
 * Never includes any secret value in error messages.
 */
export async function assertCleanOpenNextOutput(
  openNextDir: string,
): Promise<void> {
  try {
    const info = await stat(openNextDir);
    if (!info.isDirectory()) {
      throw new Error(`OpenNext output path is not a directory: ${openNextDir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `OpenNext output directory not found: ${openNextDir}. Run a clean cf:build first.`,
      );
    }
    throw error;
  }

  // 1. Ensure no `.env*` or `.dev.vars*` files were copied into `.open-next/`.
  const copiedEnvFiles: string[] = [];
  await findDisallowedEnvFilesRecursive(openNextDir, openNextDir, copiedEnvFiles);
  if (copiedEnvFiles.length > 0) {
    copiedEnvFiles.sort();
    throw new Error(
      `Refusing contaminated OpenNext output: env files found inside .open-next (${copiedEnvFiles.join(", ")}). ` +
        "Discard .open-next and rebuild from a clean directory without local .env* files.",
    );
  }

  // 2. Ensure `.open-next/cloudflare/next-env.mjs` exists and embeds zero env keys.
  const nextEnvPath = join(openNextDir, "cloudflare", "next-env.mjs");
  let nextEnvSource: string;
  try {
    nextEnvSource = await readFile(nextEnvPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "Refusing OpenNext output: missing .open-next/cloudflare/next-env.mjs (cannot verify zero embedded env values).",
      );
    }
    throw error;
  }

  const lines = nextEnvSource
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const seenModes = new Set<string>();
  const nonEmptyDetails: string[] = [];

  for (const line of lines) {
    const match = line.match(
      /^export\s+const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\{[\s\S]*\})\s*;?$/,
    );
    if (!match) {
      throw new Error(
        "Refusing OpenNext output: unexpected syntax in .open-next/cloudflare/next-env.mjs; expected only empty mode exports.",
      );
    }
    const mode = match[1]!;
    const rawJson = match[2]!;
    seenModes.add(mode);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error(
        `Refusing OpenNext output: unparseable ${mode} object in .open-next/cloudflare/next-env.mjs.`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Refusing OpenNext output: invalid ${mode} export in .open-next/cloudflare/next-env.mjs.`,
      );
    }
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length > 0) {
      // Report ONLY mode and key names (NEVER values!).
      nonEmptyDetails.push(`${mode}: [${keys.sort().join(", ")}]`);
    }
  }

  if (nonEmptyDetails.length > 0) {
    throw new Error(
      `Refusing contaminated OpenNext output: .open-next/cloudflare/next-env.mjs embeds env keys (${nonEmptyDetails.join("; ")}). ` +
        "Discard .open-next and rebuild from a clean directory without local .env* files.",
    );
  }

  const missingModes = NEXT_ENV_REQUIRED_MODES.filter((m) => !seenModes.has(m));
  if (missingModes.length > 0) {
    throw new Error(
      `Refusing OpenNext output: .open-next/cloudflare/next-env.mjs is missing expected exports (${missingModes.join(", ")}).`,
    );
  }
}

/** The checked-out commit, or nothing if the tree differs from it. */
function committedHead(projectDir: string): string | undefined {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: projectDir, env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  try {
    return git("status", "--porcelain") ? undefined : git("rev-parse", "HEAD");
  } catch {
    return undefined;
  }
}

export async function runGuardedCfBuild(
  projectDir: string,
  extraArgs: readonly string[] = [],
): Promise<void> {
  const stampPath = join(projectDir, ".open-next", BUILD_STAMP);
  await rm(stampPath, { force: true });
  await assertNoLocalEnvFiles(projectDir);
  // Extra arguments can package an older `.next` or another configuration, so
  // such a build is never stamped for --prebuilt.
  const commit = extraArgs.length === 0 ? committedHead(projectDir) : undefined;

  const openNextBin = resolve(
    projectDir,
    "node_modules/.bin/opennextjs-cloudflare",
  );
  const home = await mkdtemp(join(tmpdir(), "simplefolio-build-home-"));
  let result;
  try {
    result = spawnSync(openNextBin, ["build", ...extraArgs], {
      cwd: projectDir,
      stdio: "inherit",
      env: buildEnv(home),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `opennextjs-cloudflare build failed with exit code ${result.status ?? 1}`,
    );
  }

  await assertCleanOpenNextOutput(join(projectDir, ".open-next"));
  if (commit && committedHead(projectDir) === commit) {
    await writeFile(stampPath, JSON.stringify({ commit }));
  }
}

/**
 * For a deploy that does not build: `.open-next` must be a verified build of
 * the clean commit that is checked out.
 */
export async function assertVerifiedBuild(projectDir: string): Promise<void> {
  const openNextDir = join(projectDir, ".open-next");
  let built: unknown;
  try {
    built = JSON.parse(await readFile(join(openNextDir, BUILD_STAMP), "utf8")).commit;
  } catch {
    built = undefined;
  }
  if (!built || built !== committedHead(projectDir)) {
    throw new MigrationError(
      ".open-next is not a build of this clean commit. Run npm run cf:build, then deploy again.",
      2,
    );
  }
  await assertCleanOpenNextOutput(openNextDir);
}

async function main() {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const precheckOnly = args.includes("--precheck-only");
  const passthroughArgs = args.filter(
    (arg) => arg !== "--verify-only" && arg !== "--precheck-only",
  );
  const projectDir = process.cwd();

  if (precheckOnly) {
    await assertNoLocalEnvFiles(projectDir);
    console.log("[cf-build-guard] Clean pre-build check passed (no local .env* or .dev.vars* files).");
    return;
  }

  if (verifyOnly) {
    await assertCleanOpenNextOutput(join(projectDir, ".open-next"));
    console.log("[cf-build-guard] Clean .open-next artifact check passed (zero embedded env files or values).");
    return;
  }

  await runGuardedCfBuild(projectDir, passthroughArgs);
  console.log("[cf-build-guard] Clean Cloudflare build verified (zero embedded env files or values).");
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath.endsWith("cf-build-guard.ts")) {
  main().catch((error) => {
    console.error(
      `[cf-build-guard] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
