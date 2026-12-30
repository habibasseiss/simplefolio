/**
 * Writes the SQL that spreads tied `createdAt` values in verified order.
 * Usage: npm run migration:separate-ties -- --from <export dir> --out <file.sql>
 *
 * Run the SQL on a disposable copy of the frozen source only, never on the
 * database that serves the old release or that the real transfer reads.
 */
import { writeFileSync } from "node:fs";
import { assertPrivateLocation } from "./export-pg";
import { isMainModule, MigrationError, runCli } from "./shared";
import { separateTies } from "./ties";
import { loadExport, loadTieOrder } from "./transform";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function separationSql(
  updates: readonly { id: string; createdAt: number }[],
): string {
  return [
    "BEGIN;",
    ...updates.map(({ id, createdAt }) => {
      const wallClock = new Date(createdAt)
        .toISOString()
        .replace("T", " ")
        .replace("Z", "");
      return `UPDATE "Transaction" SET "createdAt" = timestamp ${quote(wallClock)} WHERE "id" = ${quote(id)};`;
    }),
    "COMMIT;",
    "",
  ].join("\n");
}

export async function runSeparateTiesCli(
  argv: readonly string[],
): Promise<number> {
  return runCli(async () => {
    const [fromFlag, from, outFlag, out, ...rest] = argv;
    if (
      fromFlag !== "--from" ||
      !from ||
      outFlag !== "--out" ||
      !out ||
      rest.length > 0
    ) {
      throw new MigrationError(
        "Usage: migration:separate-ties -- --from <export dir> --out <file.sql>",
        2,
      );
    }
    assertPrivateLocation(out);
    const updates = separateTies(
      loadExport(from).tables.transactions,
      loadTieOrder(from),
    );
    writeFileSync(out, separationSql(updates), { mode: 0o600, flag: "wx" });
    console.log(
      `Wrote ${updates.length} update(s). Apply them to a disposable copy of the source only.`,
    );
  });
}

if (isMainModule(import.meta.url)) {
  void runSeparateTiesCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
