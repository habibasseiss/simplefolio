/**
 * Runs the committed staging probe trigger config against synthetic local Workers
 * with `--local`, so no remote binding and no Cloudflare call is possible.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");

const FAKE_PROBE = `export default { fetch: (request) => Response.json({
  path: new URL(request.url).pathname, method: request.method, token: request.headers.get("x-probe-token") }) };`;

let dir: string;
const running: ChildProcess[] = [];

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

async function waitFor(check: () => boolean, log: () => string) {
  const deadline = Date.now() + 90_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out:\n${log()}`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

async function fakeConfig(file: string, name: string, source: string, vars: Record<string, string>) {
  await writeFile(join(dir, `${file}.mjs`), source);
  const path = join(dir, `${file}.json`);
  await writeFile(
    path,
    JSON.stringify({
      name: "fake",
      main: `${file}.mjs`,
      compatibility_date: "2026-12-17",
      compatibility_flags: ["nodejs_compat"],
      env: { staging: { name, vars } },
    }),
  );
  return path;
}

/** `wrangler dev` exactly as the guide's local rehearsal runs it. */
async function start(trigger: string, fake: string, extra: string[] = []) {
  const [port, inspector] = [await freePort(), await freePort()];
  let output = "";
  const child = spawn(
    join(ROOT, "node_modules/.bin/wrangler"),
    ["dev", "--config", trigger, "--config", fake, "--env", "staging", "--local",
      "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector),
      "--persist-to", join(dir, `state-${port}`), ...extra],
    {
      cwd: ROOT,
      detached: true,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        CI: "true",
        WRANGLER_SEND_METRICS: "false",
      } as unknown as NodeJS.ProcessEnv,
    },
  );
  running.push(child);
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  const log = () => output;
  await waitFor(() => output.includes("Ready on") || child.exitCode !== null, log);
  if (child.exitCode !== null) throw new Error(output);
  return { url: `http://127.0.0.1:${port}`, log };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "simplefolio-trigger-test-"));
});
afterAll(async () => {
  // The whole group, so no workerd child outlives the test.
  for (const child of running) {
    if (child.exitCode === null && child.pid) process.kill(-child.pid, "SIGTERM");
  }
  await new Promise((done) => setTimeout(done, 1_000));
  await rm(dir, { recursive: true, force: true });
});

describe("staging probe trigger", () => {
  it("forwards the request and probe token to the private probe", async () => {
    const fake = await fakeConfig("probe", "simplefolio-provider-probe-staging", FAKE_PROBE, {});
    const { url } = await start("tests/smoke/wrangler.probe-trigger.jsonc", fake);
    const response = await fetch(`${url}/__probe/providers`, {
      method: "POST",
      headers: { "x-probe-token": "synthetic" },
    });
    expect(await response.json()).toEqual({ path: "/__probe/providers", method: "POST", token: "synthetic" });
  });
});
