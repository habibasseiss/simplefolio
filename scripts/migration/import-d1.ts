/**
 * Loads a verified export into an empty, migrated, inactive D1 database.
 * Usage: npm run migration:import -- --target local --from <dir>
 *
 * Nothing is ever truncated or resumed: after a partial failure, create a new
 * empty target and import again.
 */
import { resolve } from "node:path";
import { chunkForSql } from "../../src/data/batch";
import {
  describeError,
  isMainModule,
  MIGRATION_TABLES,
  MigrationError,
  runCli,
  TABLE_SPECS,
  writePrivateFile,
  type Dataset,
  type Row,
  type TableName,
} from "./shared";
import { assertMigratedTarget } from "./schema";
import {
  openD1,
  parseTargetArgs,
  resolveTarget,
} from "./target";
import { loadExport, loadTieOrder, transform } from "./transform";

const STATEMENTS_PER_BATCH = 20;
/** Every application table; all must be empty before an import. */
export const TARGET_TABLES = [
  ...MIGRATION_TABLES,
  "dividend_import_events",
] as const;

export async function assertEmptyTarget(binding: D1Database): Promise<void> {
  await assertMigratedTarget(binding);
  for (const name of TARGET_TABLES) {
    const row = await binding
      .prepare(`SELECT EXISTS (SELECT 1 FROM "${name}") AS used`)
      .first<{ used: number }>();
    if (row?.used) {
      throw new MigrationError(`The target table ${name} is not empty.`);
    }
  }
  const sequence = await binding
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'transactions'")
    .first<{ seq: number }>();
  if (sequence && sequence.seq > 0) {
    throw new MigrationError(
      "The target is not empty: transactions were written to it before.",
    );
  }
}

function insertStatements(
  binding: D1Database,
  name: TableName,
  rows: readonly Row[],
): D1PreparedStatement[] {
  const columns = [
    ...(name === "transactions" ? [{ name: "sequence", sql: "sequence" }] : []),
    ...TABLE_SPECS[name].columns,
  ];
  const list = columns.map((c) => `"${c.sql}"`).join(", ");
  const tuple = `(${columns.map(() => "?").join(", ")})`;
  return chunkForSql(rows, columns.length).map((chunk) =>
    binding
      .prepare(
        `INSERT INTO "${name}" (${list}) VALUES ${chunk.map(() => tuple).join(", ")}`,
      )
      .bind(
        ...chunk.flatMap((row) =>
          columns.map((c) => {
            const value = row[c.name];
            if (typeof value === "boolean") return value ? 1 : 0;
            if (value !== null && typeof value === "object") {
              return JSON.stringify(value);
            }
            return value;
          }),
        ),
      ),
  );
}

export interface ImportStats {
  rows: number;
  /** Includes index maintenance, as D1 bills it. */
  rowsWritten: number;
  sizeAfterBytes: number;
  batches: number;
  durationMs: number;
}

export async function importDataset(
  binding: D1Database,
  dataset: Dataset,
): Promise<ImportStats> {
  const started = Date.now();
  await assertEmptyTarget(binding);
  const stats: ImportStats = {
    rows: 0,
    rowsWritten: 0,
    sizeAfterBytes: 0,
    batches: 0,
    durationMs: 0,
  };
  for (const name of MIGRATION_TABLES) {
    const statements = insertStatements(binding, name, dataset[name]);
    for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
      let results: D1Result[];
      try {
        results = await binding.batch(
          statements.slice(i, i + STATEMENTS_PER_BATCH),
        );
      } catch (error) {
        throw new MigrationError(
          `Import interrupted while writing ${name} (${describeError(error)}). The target is partial: use a new empty target. Nothing was truncated.`,
        );
      }
      stats.batches++;
      for (const { meta } of results) {
        stats.rowsWritten += meta.rows_written ?? 0;
        stats.sizeAfterBytes = meta.size_after ?? stats.sizeAfterBytes;
      }
    }
    stats.rows += dataset[name].length;
  }
  stats.durationMs = Date.now() - started;
  return stats;
}

export async function runImportCli(
  argv: readonly string[],
  options: { configPath?: string } = {},
): Promise<number> {
  return runCli(async () => {
    const args = parseTargetArgs(argv);
    const target = await resolveTarget(args, options.configPath);
    if (target.kind === "remote" && !args.confirmInactive) {
      throw new MigrationError(
        "Pass --confirm-inactive once nothing serves or writes to this database.",
        2,
      );
    }
    const dataset = transform(
      loadExport(args.from),
      loadTieOrder(args.from, args.tieOrder),
    );
    const d1 = await openD1(target);
    try {
      const stats = await importDataset(d1.binding, dataset);
      writePrivateFile(resolve(args.from, "import-report.json"), {
        target: target.kind,
        ...stats,
      });
      console.log(
        `Imported ${stats.rows} rows in ${stats.durationMs} ms: ${stats.rowsWritten} rows written including indexes, database size ${stats.sizeAfterBytes} bytes. Run migration:verify next.`,
      );
    } finally {
      await d1.dispose();
    }
  });
}

if (isMainModule(import.meta.url)) {
  void runImportCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
