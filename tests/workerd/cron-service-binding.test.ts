import {
  execFile,
  spawn,
  type ChildProcess,
} from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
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
const SYNTHETIC_CRON_SECRET = "workerd-synthetic-cron-secret-2026";
const SYNTHETIC_SENTINEL = "SYNTHETIC_ENV_SENTINEL_MUST_NOT_SHIP";

const SAFE_UNTRACKED_PREFIXES = [
  "src/",
  "workers/",
  "scripts/",
  "migrations/",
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
  vars?: Record<string, string>;
  readyPath: string;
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
  ];
  for (const cfg of options.configs) {
    args.push("--config", cfg);
  }
  for (const [k, v] of Object.entries(options.vars ?? {})) {
    args.push("--var", `${k}:${v}`);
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

describe("Built OpenNext workerd runtime: clean build guard, service-binding cron, ingress denial, credentials, maintenance, and loopback", () => {
  let cleanDir = "";
  let persistDir = "";
  let xdgDir = "";
  let callerConfigPath = "";
  let appConfigPath = "";
  let appMaintConfigPath = "";

  beforeAll(async () => {
    cleanDir = await createCleanDisposableCopy("simplefolio-workerd-clean-", {
      copyNodeModules: true,
    });
    persistDir = join(cleanDir, ".tmp-persist");
    xdgDir = join(cleanDir, ".tmp-xdg");
    await mkdir(persistDir, { recursive: true });
    await mkdir(xdgDir, { recursive: true });

    // 1. Run the real guarded `npm run cf:build` in the clean disposable copy.
    await execFileAsync("npm", ["run", "cf:build"], {
      cwd: cleanDir,
      env: filteredEnv({ XDG_CONFIG_HOME: xdgDir }),
      maxBuffer: 20 * 1024 * 1024,
    });

    // Verify `.open-next` artifact has zero embedded env files or values.
    await assertCleanOpenNextOutput(join(cleanDir, ".open-next"));

    // 2. Apply local D1 migrations to the disposable Miniflare state.
    const wranglerBin = join(cleanDir, "node_modules/.bin/wrangler");
    await execFileAsync(
      wranglerBin,
      [
        "d1",
        "migrations",
        "apply",
        "DB",
        "--local",
        "--force",
        "--persist-to",
        persistDir,
        "--config",
        join(cleanDir, "wrangler.jsonc"),
      ],
      {
        cwd: cleanDir,
        env: filteredEnv({ XDG_CONFIG_HOME: xdgDir }),
      },
    );

    // 3. Create disposable runtime Wrangler configs (injecting synthetic CRON_SECRET
    //    only via runtime Worker env, NEVER via `.env*`, plus a maintenance variant).
    const baseAppRaw = await readFile(join(cleanDir, "wrangler.jsonc"), "utf8");
    const stripComments = (text: string) =>
      text
        .split(/\r?\n/)
        .map((line) => (line.trimStart().startsWith("//") ? "" : line))
        .join("\n");
    const parsedAppCfg = JSON.parse(stripComments(baseAppRaw)) as Record<
      string,
      unknown
    >;
    const baseVars = (parsedAppCfg.vars as Record<string, string>) ?? {};

    appConfigPath = join(cleanDir, "wrangler.workerd-test.json");
    await writeFile(
      appConfigPath,
      JSON.stringify(
        {
          ...parsedAppCfg,
          vars: {
            ...baseVars,
            CRON_SECRET: SYNTHETIC_CRON_SECRET,
            MAINTENANCE_MODE: "false",
            CRON_INTERNAL_ONLY: "true",
          },
        },
        null,
        2,
      ),
    );

    appMaintConfigPath = join(cleanDir, "wrangler.workerd-maint-test.json");
    await writeFile(
      appMaintConfigPath,
      JSON.stringify(
        {
          ...parsedAppCfg,
          vars: {
            ...baseVars,
            CRON_SECRET: SYNTHETIC_CRON_SECRET,
            MAINTENANCE_MODE: "true",
            CRON_INTERNAL_ONLY: "true",
          },
        },
        null,
        2,
      ),
    );

    // 4. Create a disposable workerd test-harness Worker that holds the real
    //    `APP` service binding to `simplefolio` and calls the real
    //    `runScheduledSync` from `workers/sync/index.ts`.
    const callerWorkerPath = join(cleanDir, "workers/sync/test-harness-caller.ts");
    await writeFile(
      callerWorkerPath,
      `import { runScheduledSync, ScheduledSyncError } from "./index";

interface CallerEnv {
  APP: Fetcher;
  CRON_SECRET: string;
}

const worker: ExportedHandler<CallerEnv> = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    if (url.pathname === "/run-scheduled-sync") {
      const secretOverride = request.headers.get("x-test-secret");
      const secret = secretOverride !== null ? secretOverride : env.CRON_SECRET;
      try {
        const report = await runScheduledSync(env.APP, secret);
        return Response.json({ ok: true, report }, { status: 200 });
      } catch (error) {
        if (error instanceof ScheduledSyncError) {
          return Response.json(
            {
              ok: false,
              status: error.status,
              httpStatus: error.httpStatus ?? null,
              message: error.message,
            },
            { status: error.httpStatus ?? 500 },
          );
        }
        return Response.json(
          { ok: false, message: String(error) },
          { status: 500 },
        );
      }
    }
    if (url.pathname === "/proxy-binding") {
      const targetUrl = request.headers.get("x-target-url") ?? "https://cron.simplefolio.internal/api/cron/sync";
      const method = request.headers.get("x-target-method") ?? "POST";
      const forwardHeaders = new Headers();
      for (const [key, value] of request.headers.entries()) {
        if (key.startsWith("x-fwd-")) {
          forwardHeaders.set(key.slice("x-fwd-".length), value);
        }
      }
      const res = await env.APP.fetch(
        new Request(targetUrl, { method, headers: forwardHeaders }),
      );
      const body = await res.text();
      return Response.json({
        status: res.status,
        maintenanceHeader: res.headers.get("x-maintenance-mode"),
        cacheControl: res.headers.get("cache-control"),
        cdnCacheControl: res.headers.get("cdn-cache-control"),
        syncStatus: res.headers.get("x-sync-status"),
        body,
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};

export default worker;
`,
    );

    callerConfigPath = join(cleanDir, "workers/sync/wrangler.test-caller.json");
    await writeFile(
      callerConfigPath,
      JSON.stringify(
        {
          name: "simplefolio-sync-test-caller",
          main: "test-harness-caller.ts",
          compatibility_date: "2026-12-17",
          compatibility_flags: ["nodejs_compat"],
          workers_dev: false,
          preview_urls: false,
          services: [{ binding: "APP", service: "simplefolio" }],
          vars: { CRON_SECRET: SYNTHETIC_CRON_SECRET },
        },
        null,
        2,
      ),
    );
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
        `CRON_SECRET=${SYNTHETIC_SENTINEL}\n`,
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

  it("succeeds on built OpenNext workerd service binding, denies public ingress, and rejects invalid credentials", async () => {
    const server = await startWranglerDev({
      cwd: cleanDir,
      configs: [callerConfigPath, appConfigPath],
      persistDir,
      xdgDir,
      readyPath: "/health",
    });

    try {
      // 1. Real `runScheduledSync` over real workerd `APP` service binding -> 200 OK
      const okRes = await fetch(`${server.baseUrl}/run-scheduled-sync`, {
        method: "POST",
      });
      const okPayload = (await okRes.json()) as {
        ok: boolean;
        report?: {
          prices: { synced: number; errors: string[] };
          dividends: { inserted: number; skipped: number; errors: unknown[] };
          ptaxSync: { synced: number; skipped: number; errors: string[] };
          ptaxBackfill: { updated: number; skipped: number };
        };
      };
      expect(okRes.status).toBe(200);
      expect(okPayload.ok).toBe(true);
      expect(okPayload.report).toEqual({
        prices: { synced: 0, errors: [] },
        dividends: { inserted: 0, skipped: 0, errors: [] },
        ptaxSync: { synced: 0, skipped: 0, errors: [] },
        ptaxBackfill: { updated: 0, skipped: 0 },
      });

      // 2. Service binding with invalid credentials -> 401 Unauthorized
      const badCredsRes = await fetch(`${server.baseUrl}/run-scheduled-sync`, {
        method: "POST",
        headers: { "x-test-secret": "wrong-cron-secret" },
      });
      const badCredsPayload = (await badCredsRes.json()) as {
        ok: boolean;
        status: string;
        httpStatus: number;
      };
      expect(badCredsRes.status).toBe(401);
      expect(badCredsPayload.ok).toBe(false);
      expect(badCredsPayload.status).toBe("failed");
      expect(badCredsPayload.httpStatus).toBe(401);

      // 3. Service binding with missing Authorization header -> 401 Unauthorized
      const missingAuthRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://cron.simplefolio.internal/api/cron/sync",
          "x-target-method": "POST",
        },
      });
      const missingAuth = (await missingAuthRes.json()) as { status: number };
      expect(missingAuth.status).toBe(401);

      // 4. Public hostname ingress with valid Bearer -> 403 Forbidden
      const publicHostRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://portfolio.example.com/api/cron/sync",
          "x-target-method": "POST",
          "x-fwd-authorization": `Bearer ${SYNTHETIC_CRON_SECRET}`,
        },
      });
      const publicHost = (await publicHostRes.json()) as { status: number };
      expect(publicHost.status).toBe(403);

      // 5. Spoofed internal host carrying Cloudflare edge `cf-ray` -> 403 Forbidden
      const spoofedEdgeRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://cron.simplefolio.internal/api/cron/sync",
          "x-target-method": "POST",
          "x-fwd-authorization": `Bearer ${SYNTHETIC_CRON_SECRET}`,
          "x-fwd-cf-ray": "99999-GRU",
        },
      });
      const spoofedEdge = (await spoofedEdgeRes.json()) as { status: number };
      expect(spoofedEdge.status).toBe(403);

      // 6. Loopback URL rejected when CRON_INTERNAL_ONLY=true -> 403 Forbidden
      const loopbackRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "http://localhost:8787/api/cron/sync",
          "x-target-method": "POST",
          "x-fwd-authorization": `Bearer ${SYNTHETIC_CRON_SECRET}`,
        },
      });
      const loopback = (await loopbackRes.json()) as { status: number };
      expect(loopback.status).toBe(403);
    } finally {
      await server.stop();
    }

    // 7. Direct HTTP public ingress to the built app Worker itself -> 403 Forbidden
    const directApp = await startWranglerDev({
      cwd: cleanDir,
      configs: [appConfigPath],
      persistDir,
      xdgDir,
      readyPath: "/api/agent/portfolio",
    });
    try {
      const directCronRes = await fetch(`${directApp.baseUrl}/api/cron/sync`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SYNTHETIC_CRON_SECRET}`,
          "x-forwarded-host": "cron.simplefolio.internal",
        },
      });
      expect(directCronRes.status).toBe(403);
    } finally {
      await directApp.stop();
    }
  });

  it("enforces maintenance mode (503) on built OpenNext workerd service binding and Server Actions while allowing reads", async () => {
    const server = await startWranglerDev({
      cwd: cleanDir,
      configs: [callerConfigPath, appMaintConfigPath],
      persistDir,
      xdgDir,
      readyPath: "/health",
    });

    try {
      // 1. Service-binding cron denied with 503 + X-Maintenance-Mode: active
      const cronRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://cron.simplefolio.internal/api/cron/sync",
          "x-target-method": "POST",
          "x-fwd-authorization": `Bearer ${SYNTHETIC_CRON_SECRET}`,
        },
      });
      const cron = (await cronRes.json()) as {
        status: number;
        maintenanceHeader: string | null;
      };
      expect(cron.status).toBe(503);
      expect(cron.maintenanceHeader).toBe("active");

      // 2. Server Action POST denied with 503
      const actionRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://portfolio.example.com/accounts/new",
          "x-target-method": "POST",
          "x-fwd-next-action": "probe-action",
        },
      });
      const action = (await actionRes.json()) as {
        status: number;
        maintenanceHeader: string | null;
      };
      expect(action.status).toBe(503);
      expect(action.maintenanceHeader).toBe("active");

      // 3. Authenticated read still returns 200 with no-store headers
      const readRes = await fetch(`${server.baseUrl}/proxy-binding`, {
        method: "POST",
        headers: {
          "x-target-url": "https://portfolio.example.com/api/agent/portfolio",
          "x-target-method": "GET",
        },
      });
      const read = (await readRes.json()) as {
        status: number;
        cacheControl: string | null;
        cdnCacheControl: string | null;
      };
      expect(read.status).toBe(200);
      expect(read.cacheControl).toContain("private");
      expect(read.cacheControl).toContain("no-store");
      expect(read.cdnCacheControl).toBe("no-store");
    } finally {
      await server.stop();
    }
  });

  it("honors the local loopback contract under `next start` when CRON_INTERNAL_ONLY=false", async () => {
    const port = await allocatePort();
    const nextBin = join(cleanDir, "node_modules/.bin/next");
    let logs = "";
    const child = spawn(nextBin, ["start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: cleanDir,
      env: filteredEnv({
        CRON_INTERNAL_ONLY: "false",
        CRON_SECRET: SYNTHETIC_CRON_SECRET,
        MAINTENANCE_MODE: "false",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });

    try {
      await waitForHttpReady(
        `http://127.0.0.1:${port}/api/cron/sync`,
        child,
        () => logs,
      );

      // 1. Direct loopback (127.0.0.1) passes proxy ingress and reaches route Bearer check (401, NOT 403!)
      const loopbackWrongSecret = await fetch(
        `http://127.0.0.1:${port}/api/cron/sync`,
        {
          method: "POST",
          headers: { authorization: "Bearer wrong-secret" },
        },
      );
      expect(loopbackWrongSecret.status).toBe(401);

      // 2. Direct loopback via localhost also passes proxy ingress (401 on wrong secret, NOT 403!)
      const localhostWrongSecret = await fetch(
        `http://localhost:${port}/api/cron/sync`,
        {
          method: "POST",
          headers: { authorization: "Bearer wrong-secret" },
        },
      );
      expect(localhostWrongSecret.status).toBe(401);

      // 3. Spoofed proxy header (`x-forwarded-for`) on loopback is still denied at proxy (403)
      const proxiedLoopback = await fetch(
        `http://127.0.0.1:${port}/api/cron/sync`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${SYNTHETIC_CRON_SECRET}`,
            "x-forwarded-for": "203.0.113.10",
          },
        },
      );
      expect(proxiedLoopback.status).toBe(403);
    } finally {
      await stopChild(child);
    }
  });
});
