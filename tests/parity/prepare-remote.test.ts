/**
 * `migration:prepare` against a remote target, without Cloudflare: a local D1
 * stands in for the remote binding, and applying migrations is only recorded.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { runPrepareCli } from "../../scripts/migration/prepare-d1";
import { openD1 } from "../../scripts/migration/target";
import { applyMigrations } from "../../scripts/migration/wrangler";
import { createLocalD1, type LocalD1Handle } from "../d1/setup";

vi.mock("../../scripts/migration/target", async (original) => ({
  ...(await original<typeof import("../../scripts/migration/target")>()),
  openD1: vi.fn(),
}));
vi.mock("../../scripts/migration/wrangler", async (original) => ({
  ...(await original<typeof import("../../scripts/migration/wrangler")>()),
  applyMigrations: vi.fn(),
}));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ID = "11111111-1111-4111-8111-111111111111";
const scratch = mkdtempSync(join(tmpdir(), "simplefolio-prepare-test-"));
const configPath = join(scratch, "wrangler.json");
writeFileSync(
  configPath,
  JSON.stringify({
    name: "x",
    compatibility_date: "2026-01-01",
    env: {
      staging: {
        d1_databases: [{ binding: "DB", database_name: "x", database_id: ID }],
      },
    },
  }),
);
const argv = [
  "--target", "remote", "--env", "staging",
  "--database-id", ID, "--confirm-inactive",
];

let remote: LocalD1Handle;
beforeEach(async () => {
  remote = await createLocalD1({ migrate: false });
  vi.mocked(openD1).mockReset();
  vi.mocked(openD1).mockResolvedValue({
    binding: remote.binding,
    dispose: async () => {},
  });
  vi.mocked(applyMigrations).mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await remote.dispose();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

it("refuses a nonempty remote target before migrating", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await remote.binding.prepare("CREATE TABLE unrelated (value TEXT)").run();
  await remote.binding.prepare("INSERT INTO unrelated VALUES ('keep')").run();

  expect(await runPrepareCli(argv, { configPath })).toBe(1);

  expect(errors.mock.calls.join()).toMatch(/not empty/);
  expect(applyMigrations).not.toHaveBeenCalled();
  const rows = await remote.binding.prepare("SELECT * FROM unrelated").all();
  expect(rows.results).toEqual([{ value: "keep" }]);
});

it("migrates a fresh remote target", async () => {
  expect(await runPrepareCli(argv, { configPath })).toBe(0);

  expect(openD1).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "remote", databaseId: ID }),
  );
  expect(applyMigrations).toHaveBeenCalledWith(
    expect.objectContaining({ remote: true, databaseId: ID }),
  );
});

it("does not migrate a remote target it cannot read", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(openD1).mockRejectedValue(new Error("unreachable"));

  expect(await runPrepareCli(argv, { configPath })).toBe(1);

  expect(applyMigrations).not.toHaveBeenCalled();
});
