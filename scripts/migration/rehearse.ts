/**
 * Synthetic end-to-end rehearsal of the PostgreSQL to D1 transfer.
 * Usage: npm run migration:rehearse
 *
 * Builds its own throwaway PostgreSQL (PGlite) and D1 databases, takes no
 * connection settings and removes everything afterwards. Each scenario captures
 * the old release (the baseline git tag), exports, imports, verifies, captures
 * this release with the same provider inputs and compares every output.
 *
 * 1. Verified-order control: tied instants are separated in the disposable
 *    source. Parity must be strictly zero, twice from scratch.
 * 2. Unmodified transfer: it must verify, and every strict difference is
 *    reported. None is waived, so any difference exits nonzero.
 */
import { execFile } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  SYNTHETIC_AS_OF,
  SYNTHETIC_CURRENCIES,
  SYNTHETIC_FX_RATES,
} from "../../tests/parity/fixtures";
import {
  createLegacyPg,
  extraTieGroups,
  seedExtraTiedPairs,
  seedLegacyPg,
  syntheticTieOrder,
} from "../../tests/parity/pg-source";
import { loadSnapshotFile } from "../parity/compare";
import { MigrationError, REPO_ROOT, runCli } from "./shared";
import { diagnoseTies } from "./ties";
import { sanitizedEnv } from "./wrangler";

const BASELINE_TAG = "cloudflare-migration-baseline-v1";
const run = promisify(execFile);
const bin = (name: string) => join(REPO_ROOT, "node_modules/.bin", name);

async function exec(
  command: string,
  args: string[],
  env: Record<string, string> = {},
  cwd: string = REPO_ROOT,
): Promise<string> {
  try {
    const { stdout } = await run(command, args, {
      cwd,
      // Nothing from the operator's shell reaches a rehearsal step.
      env: {
        ...sanitizedEnv(tmpdir(), false),
        DOTENV_CONFIG_PATH: "/dev/null",
        ...env,
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    // Only synthetic data reaches these processes, so their output is safe.
    const { stderr, stdout } = error as { stderr?: string; stdout?: string };
    console.error(`${stdout ?? ""}${stderr ?? ""}`.slice(-4000));
    throw new MigrationError(`A rehearsal step failed: ${args.join(" ")}`);
  }
}

const tool = (script: string) => [join(REPO_ROOT, "scripts", script)];

interface Scenario {
  name: string;
  /** Spread tied instants in the disposable source before anything reads it. */
  separateTies: boolean;
  runs: number;
}

const SCENARIOS: Scenario[] = [
  { name: "verified-order control", separateTies: true, runs: 2 },
  { name: "unmodified transfer", separateTies: false, runs: 1 },
];

function tieOrderFile() {
  const order = syntheticTieOrder();
  return { ...order, groups: [...order.groups, ...extraTieGroups()] };
}

async function extractBaseline(work: string): Promise<string> {
  const baseline = join(work, "baseline");
  const archive = join(work, "baseline.tar");
  await exec("mkdir", [baseline]);
  await exec("git", ["archive", "-o", archive, BASELINE_TAG]);
  await exec("tar", ["-xf", archive, "-C", baseline]);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(baseline, "node_modules"));
  return baseline;
}

/** Returns the number of strict parity differences. */
async function rehearseScenario(
  scenario: Scenario,
  work: string,
  baseline: string,
): Promise<number> {
  const pg = await createLegacyPg();
  await seedLegacyPg(pg);
  await seedExtraTiedPairs(pg);
  const server = new PGLiteSocketServer({
    db: pg,
    path: join(work, ".s.PGSQL.5432"),
    // Prisma reads through a pool; the server otherwise drops extra clients.
    maxConnections: 20,
  });
  try {
    await server.start();
    const url = `postgresql://postgres@localhost/postgres?host=${work}`;
    if (scenario.separateTies) {
      const data = join(work, "tied-export");
      const sql = join(work, "separate-ties.sql");
      await exec(bin("jiti"), [...tool("migration/export-pg.ts"), "--out", data], {
        MIGRATION_SOURCE_URL: url,
      });
      writeFileSync(
        join(data, "tie-order.json"),
        JSON.stringify(tieOrderFile()),
        { mode: 0o600 },
      );
      await exec(bin("jiti"), [
        ...tool("migration/separate-ties.ts"),
        "--from",
        data,
        "--out",
        sql,
      ]);
      await pg.exec(readFileSync(sql, "utf8"));
    }

    // The old release, exactly as tagged.
    const before = join(work, "before");
    await exec(
      bin("jiti"),
      [
        "scripts/parity/capture.ts",
        "--out",
        before,
        "--as-of",
        SYNTHETIC_AS_OF.toISOString(),
        "--currencies",
        SYNTHETIC_CURRENCIES.join(","),
        "--fx-rates",
        JSON.stringify(SYNTHETIC_FX_RATES),
        "--verify-reads",
        "3",
      ],
      { DATABASE_URL: url },
      baseline,
    );

    const manifests = new Set<string>();
    let strict = 0;
    for (let attempt = 1; attempt <= scenario.runs; attempt++) {
      const dir = join(work, `run-${attempt}`);
      const data = join(dir, "export");
      const d1 = join(dir, "d1");
      const after = join(dir, "after");
      const started = Date.now();

      await exec(bin("jiti"), [...tool("migration/export-pg.ts"), "--out", data], {
        MIGRATION_SOURCE_URL: url,
      });
      if (!scenario.separateTies) {
        writeFileSync(
          join(data, "tie-order.json"),
          JSON.stringify(tieOrderFile()),
          { mode: 0o600 },
        );
      }
      await exec(bin("jiti"), [
        ...tool("migration/prepare-d1.ts"),
        "--target",
        "local",
        "--persist-to",
        d1,
      ]);
      const target = ["--target", "local", "--from", data, "--persist-to", d1];
      await exec(bin("jiti"), [...tool("migration/import-d1.ts"), ...target]);
      await exec(bin("jiti"), [...tool("migration/verify.ts"), ...target]);
      await exec(bin("jiti"), [
        ...tool("parity/capture.ts"),
        "--out",
        after,
        "--persist-to",
        d1,
        "--inputs-from",
        join(before, "parity-snapshot.json"),
        "--verify-reads",
        "2",
      ]);

      const { differences, unexplained } = diagnoseTies(
        loadSnapshotFile(before),
        loadSnapshotFile(after),
      );
      strict = differences.length;
      if (scenario.separateTies && strict > 0) {
        console.error(differences.join("\n"));
        throw new MigrationError(`Parity failed: ${scenario.name}.`);
      }
      if (strict > 0) {
        console.log(differences.join("\n"));
        console.log(
          unexplained.length === 0
            ? "Diagnostic only: every difference is a move inside a timestamp tie."
            : `Diagnostic only: ${unexplained.length} difference(s) are not moves inside a timestamp tie:\n${unexplained.join("\n")}`,
        );
      }
      manifests.add(readFileSync(join(data, "manifest.json"), "utf8"));
      const report = JSON.parse(
        readFileSync(join(data, "import-report.json"), "utf8"),
      );
      console.log(
        `${scenario.name}, run ${attempt}: verified; ${strict} strict parity differences. ${report.rows} rows, ${report.rowsWritten} rows written, ${report.sizeAfterBytes} bytes, import ${report.durationMs} ms, total ${Date.now() - started} ms.`,
      );
    }
    if (manifests.size !== 1) {
      throw new MigrationError("Repeated exports produced different manifests.");
    }
    return strict;
  } finally {
    await server.stop();
    await pg.close();
  }
}

async function rehearse(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "simplefolio-rehearsal-"));
  try {
    const baseline = await extractBaseline(root);
    let strict = 0;
    for (const [index, scenario] of SCENARIOS.entries()) {
      const work = join(root, `scenario-${index + 1}`);
      await exec("mkdir", [work]);
      strict += await rehearseScenario(scenario, work, baseline);
    }
    if (strict > 0) {
      throw new MigrationError(
        `The unmodified transfer is not at parity: ${strict} strict difference(s), none waived.`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void runCli(rehearse).then((code) => {
  process.exitCode = code;
});
