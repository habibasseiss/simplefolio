import { existsSync } from "node:fs";
import {
  execFile,
  spawn,
  type ChildProcess,
} from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertCleanOpenNextOutput,
  isDisallowedEnvFilename,
} from "../../scripts/cf-build-guard";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(__dirname, "../..");
const SYNTHETIC_SENTINEL = "SYNTHETIC_ENV_SENTINEL_MUST_NOT_SHIP";

const SAFE_UNTRACKED_PREFIXES = [
  "src/",
  "worker.ts",
  "scripts/",
  "migrations/",
  "tests/",
] as const;

function filteredEnv(
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    WRANGLER_HIDE_BANNER: "true",
    WRANGLER_SEND_METRICS: "false",
    NEXT_TELEMETRY_DISABLED: "1",
    ...extra,
  } as unknown as NodeJS.ProcessEnv;
}

function isAllowedCopyPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("..")) {
    return false;
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (
      seg === ".open-next" ||
      seg === ".next" ||
      seg === ".wrangler" ||
      seg === "node_modules" ||
      isDisallowedEnvFilename(seg)
    ) {
      return false;
    }
  }
  return !isDisallowedEnvFilename(basename(relPath));
}

async function copyNodeModulesHermetically(destDir: string): Promise<void> {
  await new Promise<void>((resolveCopy, rejectCopy) => {
    const pack = spawn("tar", ["-cf", "-", "-C", REPO_ROOT, "node_modules"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unpack = spawn("tar", ["-xf", "-", "-C", destDir], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    pack.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    unpack.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    pack.stdout?.pipe(unpack.stdin!);

    let packCode: number | null = null;
    let unpackCode: number | null = null;
    const maybeDone = () => {
      if (packCode === null || unpackCode === null) return;
      if (packCode === 0 && unpackCode === 0) {
        resolveCopy();
      } else {
        rejectCopy(
          new Error(
            `tar copy failed (pack=${packCode}, unpack=${unpackCode}): ${stderr.slice(0, 500)}`,
          ),
        );
      }
    };
    pack.once("error", rejectCopy);
    unpack.once("error", rejectCopy);
    pack.once("close", (code) => {
      packCode = code ?? 1;
      maybeDone();
    });
    unpack.once("close", (code) => {
      unpackCode = code ?? 1;
      maybeDone();
    });
  });
}

/**
 * Builds a clean disposable checkout copy from git-tracked files plus explicit
 * safe untracked source files (never touching `.env*`, `.dev.vars*`,
 * `.open-next`, `.next`, or real secrets in the shared checkout).
 */
async function createCleanDisposableCopy(
  prefix: string,
  options: { copyNodeModules?: boolean } = {},
): Promise<string> {
  const baseTmpDir = process.env.WORKERD_TEST_TMPDIR || tmpdir();
  await mkdir(baseTmpDir, { recursive: true });
  const destDir = await mkdtemp(join(baseTmpDir, prefix));

  const [{ stdout: trackedRaw }, { stdout: untrackedRaw }] = await Promise.all([
    execFileAsync("git", ["ls-files", "-z"], { cwd: REPO_ROOT }),
    execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: REPO_ROOT,
    }),
  ]);

  const files = new Set<string>();
  for (const rel of trackedRaw.split("\0")) {
    if (rel && isAllowedCopyPath(rel)) {
      files.add(rel);
    }
  }
  for (const rel of untrackedRaw.split("\0")) {
    if (
      rel &&
      SAFE_UNTRACKED_PREFIXES.some((p) => rel.startsWith(p)) &&
      isAllowedCopyPath(rel)
    ) {
      files.add(rel);
    }
  }

  for (const rel of files) {
    const src = join(REPO_ROOT, rel);
    // Tracked files deleted but not yet committed are still listed.
    if (!existsSync(src)) continue;
    const dst = join(destDir, rel);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }

  if (options.copyNodeModules) {
    // Copy node_modules hermetically via tar stream so Next.js 16 Turbopack
    // resolves `next/package.json` strictly inside the disposable workspace root.
    await copyNodeModulesHermetically(destDir);
  } else {
    await symlink(join(REPO_ROOT, "node_modules"), join(destDir, "node_modules"));
  }
  return destDir;
}

async function allocatePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForHttpReady(
  url: string,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Process exited early with code ${child.exitCode}.\nLogs:\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status > 0) return;
    } catch {
      // Still starting up
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}.\nLogs:\n${getLogs()}`);
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolveStop();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
}

interface StartedServer {
  baseUrl: string;
  stop: () => Promise<void>;
  getLogs: () => string;
}

async function startWranglerDev(options: {
  cwd: string;
  configs: string[];
  persistDir: string;
  xdgDir: string;
  readyPath: string;
  vars?: Record<string, string>;
}): Promise<StartedServer> {
  const port = await allocatePort();
  const wranglerBin = join(options.cwd, "node_modules/.bin/wrangler");
  const args = [
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--persist-to",
    options.persistDir,
    "--test-scheduled",
  ];
  for (const cfg of options.configs) {
    args.push("--config", cfg);
  }
  for (const [key, value] of Object.entries(options.vars ?? {})) {
    args.push("--var", `${key}:${value}`);
  }

  let logs = "";
  const child = spawn(wranglerBin, args, {
    cwd: options.cwd,
    env: filteredEnv({ XDG_CONFIG_HOME: options.xdgDir }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    logs += chunk.toString("utf8");
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHttpReady(`${baseUrl}${options.readyPath}`, child, () => logs);
  } catch (error) {
    await stopChild(child);
    throw error;
  }

  return {
    baseUrl,
    stop: () => stopChild(child),
    getLogs: () => logs,
  };
}

/** The source CSV as a `data:` URL: one quote of yesterday, without network. */
function tesouroCsvUrl(): string {
  const [year, month, day] = new Date(Date.now() - 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
    .split("-");
  const csv = [
    "Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha",
    `Tesouro Selic;01/03/2029;${day}/${month}/${year};0,10;0,11;15000,00;14990,00;14990,00`,
    "",
  ].join("\n");
  return `data:text/csv;base64,${Buffer.from(csv).toString("base64")}`;
}

/** A BRL bond only, so the sync needs no network: the CSV is inline. */
const SEED_SQL = `
  INSERT INTO users (id, name, created_at) VALUES ('default', 'Synthetic', 0);
  INSERT INTO accounts (id, name, currency, user_id, created_at, updated_at)
    VALUES ('a1', 'Synthetic BR', 'BRL', 'default', 0, 0);
  INSERT INTO transactions (id, type, symbol, instrument_type, instrument_provider,
      date, quantity, unit_price, account_id, created_at, updated_at)
    VALUES ('t1', 'BUY', 'TESOURO_SELIC_2029', 'BOND', 'TESOURO',
      1767571200000, 1, 14000, 'a1', 0, 0);
`;

describe("Built OpenNext workerd runtime: clean build guard and scheduled sync", () => {
  let cleanDir = "";
  let persistDir = "";
  let xdgDir = "";

  const wrangler = (...args: string[]) =>
    execFileAsync(
      join(cleanDir, "node_modules/.bin/wrangler"),
      [...args, "--local", "--persist-to", persistDir, "--config", join(cleanDir, "wrangler.jsonc")],
      { cwd: cleanDir, env: filteredEnv({ XDG_CONFIG_HOME: xdgDir }) },
    );

  beforeAll(async () => {
    cleanDir = await createCleanDisposableCopy("simplefolio-workerd-clean-", {
      copyNodeModules: true,
    });
    persistDir = join(cleanDir, ".tmp-persist");
    xdgDir = join(cleanDir, ".tmp-xdg");
    await mkdir(persistDir, { recursive: true });
    await mkdir(xdgDir, { recursive: true });

    // Run the real guarded `npm run cf:build` in the clean disposable copy.
    await execFileAsync("npm", ["run", "cf:build"], {
      cwd: cleanDir,
      env: filteredEnv({ XDG_CONFIG_HOME: xdgDir }),
      maxBuffer: 20 * 1024 * 1024,
    });

    // Verify `.open-next` artifact has zero embedded env files or values.
    await assertCleanOpenNextOutput(join(cleanDir, ".open-next"));

    await wrangler("d1", "migrations", "apply", "DB");
    await wrangler("d1", "execute", "DB", "--command", SEED_SQL);
  });

  afterAll(async () => {
    if (cleanDir) {
      await rm(cleanDir, { recursive: true, force: true });
    }
  });

  it("fails closed when a disposable copy is deliberately contaminated with a synthetic .env sentinel", async () => {
    const contaminatedDir = await createCleanDisposableCopy(
      "simplefolio-workerd-contaminated-",
    );
    const contaminatedXdg = join(contaminatedDir, ".tmp-xdg");
    await mkdir(contaminatedXdg, { recursive: true });
    try {
      await writeFile(
        join(contaminatedDir, ".env"),
        `API_SECRET=${SYNTHETIC_SENTINEL}\n`,
      );

      let failed = false;
      let output = "";
      try {
        await execFileAsync("npm", ["run", "cf:build"], {
          cwd: contaminatedDir,
          env: filteredEnv({ XDG_CONFIG_HOME: contaminatedXdg }),
        });
      } catch (error) {
        failed = true;
        const err = error as { stdout?: string; stderr?: string; message?: string };
        output = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`;
      }

      expect(failed).toBe(true);
      expect(output).toContain(".env");
      expect(output).not.toContain(SYNTHETIC_SENTINEL);
    } finally {
      await rm(contaminatedDir, { recursive: true, force: true });
    }
  });

  const serve = (csvUrl: string) =>
    startWranglerDev({
      cwd: cleanDir,
      configs: [join(cleanDir, "wrangler.jsonc")],
      persistDir,
      xdgDir,
      readyPath: "/api/agent/portfolio",
      vars: { TESOURO_SOURCE_URL: csvUrl },
    });

  it("serves HTTP and runs both syncs in-process on the Cron Triggers", async () => {
    const server = await serve(tesouroCsvUrl());
    try {
      const scheduled = await fetch(`${server.baseUrl}/__scheduled`);
      expect(scheduled.status, server.getLogs()).toBe(200);
      // D1 was reached without an OpenNext request context.
      await expect
        .poll(server.getLogs)
        .toContain('"event":"cron.sync.completed"');
      expect(server.getLogs()).toContain('"pricesSynced":1');

      const cron = encodeURIComponent("15 12,14,16,18,20,22 * * MON-FRI");
      const bondsOnly = await fetch(`${server.baseUrl}/__scheduled?cron=${cron}`);
      expect(bondsOnly.status, server.getLogs()).toBe(200);

      const bonds = await fetch(`${server.baseUrl}/api/tesouro/bonds?q=selic`);
      expect(await bonds.text()).toContain('"title":"Tesouro Selic 2029"');

      const read = await fetch(`${server.baseUrl}/api/agent/portfolio?currency=BRL`);
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toContain("private");
      expect(read.headers.get("cache-control")).toContain("no-store");
      expect(read.headers.get("cdn-cache-control")).toBe("no-store");
      expect(await read.text()).toContain('"price":15000,');

      const removed = await fetch(`${server.baseUrl}/api/cron/sync`, {
        method: "POST",
      });
      expect(removed.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("records a failed invocation when the source cannot be read", async () => {
    // Up-to-date prices would skip the download.
    await wrangler("d1", "execute", "DB", "--command", "DELETE FROM price_history");
    const server = await serve("data:text/csv,not-the-expected-file%0A");
    try {
      const scheduled = await fetch(`${server.baseUrl}/__scheduled`);
      expect(scheduled.status, server.getLogs()).toBe(500);
      await expect.poll(server.getLogs).toContain('"status":"error"');
      expect(server.getLogs()).toContain("Unexpected Tesouro CSV header");
    } finally {
      await server.stop();
    }
  });
});
