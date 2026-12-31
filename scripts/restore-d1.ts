/**
 * Loads a `backup:d1` file into an empty D1 database; on a database with
 * tables it fails at the first CREATE TABLE.
 *
 * Usage: npm run restore:d1 -- --file <path> [--persist-to <dir>]
 *        npm run restore:d1 -- --file <path> --remote --env <staging|production> --confirm <env>
 */
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const REMOTE_ENVS = new Set(["staging", "production"]);

const { values } = parseArgs({
  options: {
    file: { type: "string" },
    env: { type: "string" },
    "persist-to": { type: "string" },
    remote: { type: "boolean" },
    confirm: { type: "string" },
  },
});
if (!values.file) throw new Error("Pass --file <path>.");
if (values.remote) {
  if (!values.env || !REMOTE_ENVS.has(values.env)) {
    throw new Error("Remote restore requires --env staging|production.");
  }
  if (values.confirm !== values.env) {
    throw new Error(`Remote restore requires --confirm ${values.env}.`);
  }
}

const args = ["wrangler", "d1", "execute", "DB", "--file", values.file];
args.push(values.remote ? "--remote" : "--local");
if (values.remote) args.push("--yes");
if (values.env) args.push("--env", values.env);
if (values["persist-to"]) args.push("--persist-to", values["persist-to"]);
execFileSync("npx", args, { stdio: "inherit" });
