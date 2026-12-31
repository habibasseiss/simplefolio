/**
 * Exports D1 to one SQL file that `restore:d1` can load into an empty database.
 * The file is not encrypted: keep it private and out of the repository.
 *
 * Usage: npm run backup:d1 -- --output <path> [--remote --env <staging|production>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const REMOTE_ENVS = new Set(["staging", "production"]);

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    env: { type: "string" },
    remote: { type: "boolean" },
  },
});
if (!values.output) throw new Error("Pass --output <path>.");
if (values.remote && (!values.env || !REMOTE_ENVS.has(values.env))) {
  throw new Error("Remote backup requires --env staging|production.");
}
if (existsSync(values.output)) {
  throw new Error(`Refusing to overwrite existing file: ${values.output}`);
}

const target = [values.remote ? "--remote" : "--local"];
if (values.env) target.push("--env", values.env);
const dir = mkdtempSync(join(tmpdir(), "simplefolio-backup-"));
try {
  // A single export inserts child rows before their parent tables exist, so
  // the whole schema goes first.
  const parts = ["--no-data", "--no-schema"].map((part) => {
    const file = join(dir, `${part}.sql`);
    execFileSync(
      "npx",
      ["wrangler", "d1", "export", "DB", ...target, part, "--output", file, "-y"],
      { stdio: "inherit" },
    );
    return readFileSync(file, "utf8");
  });
  writeFileSync(values.output, parts.join("\n"), { mode: 0o600, flag: "wx" });
  const label = values.remote ? `remote (${values.env})` : "local";
  console.log(`Backed up ${label} D1 database to ${values.output}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
