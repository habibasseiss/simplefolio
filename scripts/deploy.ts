/**
 * Builds, migrates and deploys the production Worker. Without --apply
 * it only prints the commands.
 *
 * Usage: npm run deploy:production -- [--apply] [--prebuilt]
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    apply: { type: "boolean" },
    prebuilt: { type: "boolean" },
  },
});

// Loaded natively: `jiti` cannot transpile Wrangler's dependencies.
const wrangler: typeof import("wrangler") = createRequire(import.meta.url)("wrangler");
const { rawConfig } = wrangler.experimental_readRawConfig({ config: "wrangler.jsonc" });
const database = rawConfig.env?.production?.d1_databases?.find(
  ({ binding }) => binding === "DB",
);
if (!database?.database_id) {
  throw new Error("wrangler.jsonc has no database_id for env.production.");
}

const steps = [
  // A prebuilt `.open-next` is still checked for env files and values.
  ["npm", "run", values.prebuilt ? "cf:build:verify" : "cf:build"],
  ["npx", "wrangler", "d1", "migrations", "apply", "DB", "--remote", "--env", "production"],
  ["npx", "wrangler", "deploy", "--env", "production"],
];
for (const [command = "", ...args] of steps) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  if (values.apply) execFileSync(command, args, { stdio: "inherit" });
}
if (!values.apply) console.log("Dry run: pass --apply to run these.");
