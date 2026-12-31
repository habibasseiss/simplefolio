/**
 * Builds, migrates and deploys the Worker of one environment. Without --apply
 * it only prints the commands.
 *
 * Usage: npm run deploy:<env> -- [--apply] [--prebuilt]
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    env: { type: "string", multiple: true },
    apply: { type: "boolean" },
    prebuilt: { type: "boolean" },
  },
});
// A second --env must not turn `deploy:staging` into a production deploy.
const [env, ...others] = values.env ?? [];
if ((env !== "staging" && env !== "production") || others.length > 0) {
  throw new Error("Pass --env staging or --env production, once.");
}

// Loaded natively: `jiti` cannot transpile Wrangler's dependencies.
const wrangler: typeof import("wrangler") = createRequire(import.meta.url)("wrangler");
const { rawConfig } = wrangler.experimental_readRawConfig({ config: "wrangler.jsonc" });
const database = rawConfig.env?.[env]?.d1_databases?.find(
  ({ binding }) => binding === "DB",
);
if (!database?.database_id) {
  throw new Error(`wrangler.jsonc has no database_id for env.${env}.`);
}

const steps = [
  // A prebuilt `.open-next` is still checked for env files and values.
  ["npm", "run", values.prebuilt ? "cf:build:verify" : "cf:build"],
  ["npx", "wrangler", "d1", "migrations", "apply", "DB", "--remote", "--env", env],
  ["npx", "wrangler", "deploy", "--env", env],
];
for (const [command = "", ...args] of steps) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  if (values.apply) execFileSync(command, args, { stdio: "inherit" });
}
if (!values.apply) console.log("Dry run: pass --apply to run these.");
