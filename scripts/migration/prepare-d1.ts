/**
 * Applies the reviewed migrations to a new, empty D1 database before an import.
 * Usage: npm run migration:prepare -- --target local --persist-to <dir>
 *
 * Use this instead of `wrangler d1 migrations apply` in the checkout, which
 * would read the checkout's `.env` files.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { assertBlankDatabase } from "./schema";
import { isMainModule, MigrationError, runCli } from "./shared";
import { openD1, parseTargetArgs, resolveTarget, type Target } from "./target";
import { applyMigrations } from "./wrangler";

/** Reads the destination before anything may write to it. */
async function assertBlankTarget(target: Target): Promise<void> {
  // No local state yet: there is no database to read.
  if (target.kind === "local" && !existsSync(join(target.persistTo, "v3/d1"))) {
    return;
  }
  const d1 = await openD1(target);
  try {
    await assertBlankDatabase(d1.binding);
  } finally {
    await d1.dispose();
  }
}

export async function runPrepareCli(
  argv: readonly string[],
  options: { configPath?: string } = {},
): Promise<number> {
  return runCli(async () => {
    const args = parseTargetArgs(argv, { requireFrom: false });
    const target = await resolveTarget(args, options.configPath);
    if (target.kind === "remote" && !args.confirmInactive) {
      throw new MigrationError(
        "Pass --confirm-inactive once nothing serves or writes to this database.",
        2,
      );
    }
    await assertBlankTarget(target);
    try {
      await applyMigrations(
        target.kind === "local"
          ? target
          : { ...target, remote: true as const },
      );
    } catch {
      throw new MigrationError("Wrangler could not apply the migrations.");
    }
    console.log("Migrations applied. Run migration:import next.");
  });
}

if (isMainModule(import.meta.url)) {
  void runPrepareCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
