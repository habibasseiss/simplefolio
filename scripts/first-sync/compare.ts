/**
 * Runs the first sync of the frozen legacy release and of this release on the
 * same export with the same recorded provider data, and reports every
 * difference. Usage:
 *
 *   npm run first-sync:compare -- --from <export dir> --provider <file>
 *     --nra-tax <rate|none> --out <new private dir>
 *
 * Both databases are built here from the export and destroyed afterwards: an
 * in-memory PostgreSQL for the legacy code and a local D1 for the new one. No
 * connection setting is read and no provider is called. Exit 0 means the sync
 * had nothing to show, 1 that the report needs the owner's review, 2 that no
 * comparison was made.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { createJiti } from "jiti";
import { assertPrivateLocation, exportSnapshot } from "../migration/export-pg";
import { importDataset } from "../migration/import-d1";
import {
  isMainModule,
  MIGRATION_TABLES,
  MigrationError,
  REPO_ROOT,
  runCli,
  TABLE_SPECS,
  type Dataset,
  type Row,
} from "../migration/shared";
import { openD1 } from "../migration/target";
import {
  loadExport,
  loadTieOrder,
  TIE_ORDER_FILENAME,
  transform,
} from "../migration/transform";
import { verifyTarget } from "../migration/verify";
import { applyMigrations } from "../migration/wrangler";
import {
  compareAdded,
  compareFigures,
  financialSummary,
  ledgerChanges,
} from "./diff";
import {
  assertCovers,
  loadRecording,
  replayProviders,
  requiredData,
  type Recording,
} from "./recording";

/** The legacy release `8773111`, plus the read-only capture tooling. */
export const LEGACY_REF = "cloudflare-migration-baseline-v1";
export const LEGACY_COMMIT = "1ede7240acff17ee63e6011d62f670f343f9e7d5";

interface Releases {
  syncPrices: (userId: string, provider: "YAHOO") => Promise<{ errors: string[] }>;
  importAllDividends: (userId: string) => Promise<{
    errors: { symbol: string; error: string }[];
    warnings?: { symbol: string; warning: string }[];
  }>;
  syncPtaxRates: (userId: string) => Promise<{ errors: string[] }>;
  backfillFxSnapshots: (userId: string) => Promise<unknown>;
  getTaxReport: (userId: string, year: number) => Promise<TaxFigures>;
}

interface TaxFigures {
  totals: Record<string, unknown>;
  assets: { symbol: string }[];
  assetResults: { symbol: string }[];
  dividends: { symbol: string; currency: string }[];
  capitalGains: unknown[];
  missingRates: unknown[];
  uncoveredSales: unknown[];
}

async function loadServices(
  srcRoot: string,
  virtual: Record<string, unknown>,
  moduleCache: boolean,
): Promise<Releases> {
  const modules = { ...virtual };
  // Relative imports resolve to paths, so those are replaced too.
  for (const [name, value] of Object.entries(virtual)) {
    if (name.startsWith("@/")) modules[join(srcRoot, `${name.slice(2)}.ts`)] = value;
  }
  const jiti = createJiti(import.meta.url, {
    alias: { "@": srcRoot },
    fsCache: false,
    moduleCache,
    tryNative: false,
    virtualModules: modules,
  });
  const loaded = await Promise.all(
    [
      "@/services/sync/prices",
      "@/services/sync/dividends",
      "@/services/sync/ptax",
      "@/services/tax-report",
    ].map((path) => jiti.import(path)),
  );
  return Object.assign({}, ...loaded) as Releases;
}

/** Sync services log symbols and errors, so nothing they print gets out. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log, info, warn, error } = console;
  const { fetch } = globalThis;
  console.log = console.info = console.warn = console.error = () => {};
  globalThis.fetch = () => Promise.reject(new Error("Live fetching is disabled."));
  try {
    return await run();
  } finally {
    Object.assign(console, { log, info, warn, error });
    globalThis.fetch = fetch;
  }
}

/**
 * The scheduled sync's steps, in its order. A held payout is a result; anything
 * else that goes wrong means there is nothing to compare.
 */
async function firstSync(services: Releases, userId: string, side: string) {
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await quietly(run);
    } catch {
      throw new MigrationError(`The ${side} ${name} step failed.`, 2);
    }
  };
  const prices = await step("price", () => services.syncPrices(userId, "YAHOO"));
  const dividends = await step("dividend", () =>
    services.importAllDividends(userId),
  );
  const ptax = await step("PTAX", () => services.syncPtaxRates(userId));
  await step("FX snapshot", () => services.backfillFxSnapshots(userId));
  const broken = dividends.errors.filter(({ error }) =>
    /Failed to (fetch|save)/.test(error),
  ).length;
  if (prices.errors.length > 0 || ptax.errors.length > 0 || broken > 0) {
    throw new MigrationError(
      `The ${side} sync failed: ${prices.errors.length} price, ${broken} dividend and ${ptax.errors.length} PTAX error(s).`,
      2,
    );
  }
  const bySymbol = <T extends { symbol: string }>(list: T[]) =>
    [...list].sort((a, b) => a.symbol.localeCompare(b.symbol));
  return {
    held: bySymbol(dividends.errors),
    warnings: bySymbol(dividends.warnings ?? []),
  };
}

/** The Brazilian tax report of every year on record, as flat figures. */
async function taxFigures(
  services: Releases,
  userId: string,
  years: readonly number[],
  side: string,
): Promise<Map<string, unknown>> {
  const figures = new Map<string, unknown>();
  for (const year of years) {
    let report: TaxFigures;
    try {
      report = await quietly(() => services.getTaxReport(userId, year));
    } catch {
      throw new MigrationError(`The ${side} tax report failed.`, 2);
    }
    const add = (name: string, value: object) => {
      for (const [field, figure] of Object.entries(value)) {
        figures.set(`${year} | ${name} | ${field}`, figure);
      }
    };
    add("totals", report.totals);
    for (const row of report.assets) add(`asset ${row.symbol}`, row);
    for (const row of report.assetResults) add(`result ${row.symbol}`, row);
    for (const row of report.dividends) {
      add(`dividends ${row.symbol} ${row.currency}`, row);
    }
    add("counts", {
      capitalGains: report.capitalGains.length,
      missingRates: report.missingRates.length,
      uncoveredSales: report.uncoveredSales.length,
    });
  }
  return figures;
}

function pgValue(value: unknown, kind: string): unknown {
  if (value === null) return null;
  if (kind === "timestamp") {
    return new Date(value as number).toISOString().replace("T", " ").replace("Z", "");
  }
  return kind === "fx" ? JSON.stringify(value) : value;
}

/** Legacy release code against a throwaway PostgreSQL holding the export. */
async function runLegacy(
  work: string,
  dataset: Dataset,
  providers: ReturnType<typeof replayProviders>,
  userId: string,
  years: readonly number[],
) {
  const release = join(work, "legacy");
  mkdirSync(release, { mode: 0o700 });
  const archive = join(work, "legacy.tar");
  execFileSync("git", ["archive", "-o", archive, LEGACY_COMMIT, "src", "prisma"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
  execFileSync("tar", ["-xf", archive, "-C", release], { stdio: "ignore" });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(release, "node_modules"));

  const pg = new PGlite();
  // A short path of its own: Unix socket names are limited in length.
  const socketDir = mkdtempSync(join(tmpdir(), "sf-pg-"));
  const server = new PGLiteSocketServer({
    db: pg,
    path: join(socketDir, ".s.PGSQL.5432"),
    maxConnections: 20,
  });
  let disconnect: (() => Promise<void>) | undefined;
  try {
    const migrations = join(release, "prisma/migrations");
    for (const name of readdirSync(migrations).sort()) {
      const file = join(migrations, name, "migration.sql");
      if (existsSync(file)) await pg.exec(readFileSync(file, "utf8"));
    }
    for (const table of MIGRATION_TABLES) {
      const { source, columns } = TABLE_SPECS[table];
      for (const row of dataset[table]) {
        await pg.query(
          `INSERT INTO "${source}" (${columns.map((c) => `"${c.name}"`).join(",")})
           VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
          columns.map((c) => pgValue(row[c.name], c.kind)),
        );
      }
    }
    await server.start();

    const srcRoot = join(release, "src");
    const jiti = createJiti(import.meta.url, {
      alias: { "@": srcRoot },
      fsCache: false,
      tryNative: false,
    });
    const { PrismaClient } = (await jiti.import(
      "@/generated/prisma/client",
    )) as {
      PrismaClient: new (options: object) => { $disconnect: () => Promise<void> };
    };
    const prisma = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: `postgresql://postgres@localhost/postgres?host=${socketDir}`,
      }),
    });
    disconnect = () => prisma.$disconnect();
    const services = await loadServices(
      srcRoot,
      { ...providers.modules, "@/data/prisma": { prisma } },
      true,
    );

    const sync = await firstSync(services, userId, "legacy");
    const tax = await taxFigures(services, userId, years, "legacy");
    await disconnect();
    disconnect = undefined;
    const { tables } = await exportSnapshot(pg);
    return { ...sync, tax, after: tables };
  } finally {
    await disconnect?.();
    await server.stop();
    await pg.close();
    rmSync(socketDir, { recursive: true, force: true });
  }
}

async function readD1(binding: D1Database): Promise<Dataset> {
  const tables = {} as Dataset;
  for (const name of MIGRATION_TABLES) {
    const { columns } = TABLE_SPECS[name];
    const { results } = await binding
      .prepare(
        `SELECT ${columns.map((c) => `"${c.sql}" AS "${c.name}"`).join(", ")} FROM "${name}"`,
      )
      .all<Row>();
    for (const row of results) {
      for (const { name: column, kind } of columns) {
        if (row[column] === null) continue;
        if (kind === "boolean") row[column] = Boolean(row[column]);
        if (kind === "fx") row[column] = JSON.parse(row[column] as string);
      }
    }
    tables[name] = results;
  }
  return tables;
}

/** This release against a throwaway local D1 holding the same export. */
async function runNew(
  work: string,
  dataset: Dataset,
  providers: ReturnType<typeof replayProviders>,
  userId: string,
  years: readonly number[],
) {
  const target = {
    kind: "local" as const,
    persistTo: join(work, "d1"),
    databaseName: "simplefolio",
  };
  await applyMigrations(target);
  const d1 = await openD1(target);
  try {
    await importDataset(d1.binding, dataset);
    const verification = await verifyTarget(d1.binding, dataset);
    if (verification.length > 0) {
      throw new MigrationError("The D1 copy does not match the export.", 2);
    }
    const services = await loadServices(
      join(REPO_ROOT, "src"),
      {
        ...providers.modules,
        "@opennextjs/cloudflare": {
          getCloudflareContext: () => ({ env: { DB: d1.binding } }),
        },
      },
      false,
    );
    const sync = await firstSync(services, userId, "new");
    const tax = await taxFigures(services, userId, years, "new");
    return { ...sync, tax, after: await readD1(d1.binding) };
  } finally {
    await d1.dispose();
  }
}

/** Stored prices and rates, which value the positions and the tax report. */
function marketData(dataset: Dataset): Map<string, unknown> {
  return new Map([
    ...dataset.price_history.map(
      (row) =>
        [
          `price | ${row.symbol} | ${row.instrumentProvider} | ${new Date(row.date as number).toISOString().slice(0, 10)}`,
          `${row.close} ${row.currency}${row.dividendAdjusted ? " (adjusted)" : ""}`,
        ] as const,
    ),
    ...dataset.fx_rate_history.map(
      (row) =>
        [
          `rate | ${row.currency} | ${row.source} | ${new Date(row.date as number).toISOString().slice(0, 10)}`,
          `${row.buyRate}/${row.sellRate}`,
        ] as const,
    ),
  ]);
}

export interface CompareOptions {
  dataset: Dataset;
  recording: Recording;
  nraTax: number | null;
  /** Holds the temporary copies, which are removed before returning. */
  workParent: string;
}

export async function compareFirstSync({
  dataset,
  recording,
  nraTax,
  workParent,
}: CompareOptions) {
  if (dataset.users.length !== 1) {
    throw new MigrationError("The export must hold exactly one user.", 2);
  }
  assertCovers(recording, requiredData(dataset));
  const userId = String(dataset.users[0].id);
  const jiti = createJiti(import.meta.url, {
    alias: { "@": join(REPO_ROOT, "src") },
  });
  const { estimateSettlementDate } = await jiti.import<
    typeof import("../../src/domain/tax/settlement")
  >("@/domain/tax/settlement");
  const dates = [
    ...dataset.transactions.map((row) => row.date as number),
    ...Object.values(recording.dividends).flatMap((list) =>
      list.map((item) => Date.parse(item.exDate)),
    ),
    // A sale is taxed in the year it settles, which can follow its trade.
    ...dataset.transactions
      .filter((row) => row.type === "SELL")
      .map((row) =>
        estimateSettlementDate(
          String(row.symbol),
          new Date(row.date as number),
        ).getTime(),
      ),
  ];
  const first = new Date(
    Math.min(...dataset.transactions.map((row) => row.date as number)),
  );
  const last = new Date(Math.max(...dates));
  const years = dataset.transactions.length
    ? Array.from(
        { length: last.getUTCFullYear() - first.getUTCFullYear() + 1 },
        (_, i) => first.getUTCFullYear() + i,
      )
    : [];

  const work = mkdtempSync(join(workParent, "work-"));
  const previousTax = process.env.NRA_TAX;
  if (nraTax === null) Reflect.deleteProperty(process.env, "NRA_TAX");
  else process.env.NRA_TAX = String(nraTax);
  try {
    const providers = replayProviders(recording);
    const legacy = await runLegacy(work, dataset, providers, userId, years);
    const next = await runNew(work, dataset, providers, userId, years);
    if (providers.misses() > 0) {
      throw new MigrationError("A release asked for data that was not recorded.", 2);
    }
    const sides = {
      legacy: {
        ...ledgerChanges(dataset, legacy.after),
        held: legacy.held,
        warnings: legacy.warnings,
        missingRates: missingRates(legacy.tax),
      },
      next: {
        ...ledgerChanges(dataset, next.after),
        held: next.held,
        warnings: next.warnings,
        missingRates: missingRates(next.tax),
      },
    };
    return {
      ...sides,
      differences: {
        rows: compareAdded(sides.legacy.added, sides.next.added),
        existingRows: compareFigures(
          new Map(sides.legacy.changed.map((c) => [String(c.id), c.fields])),
          new Map(sides.next.changed.map((c) => [String(c.id), c.fields])),
        ),
        held: compareFigures(heldBySymbol(legacy.held), heldBySymbol(next.held)),
        positionsAndIncome: compareFigures(
          financialSummary(legacy.after),
          financialSummary(next.after),
        ),
        taxReport: compareFigures(legacy.tax, next.tax),
        marketData: compareFigures(
          marketData(legacy.after),
          marketData(next.after),
        ),
      },
    };
  } finally {
    if (previousTax === undefined) Reflect.deleteProperty(process.env, "NRA_TAX");
    else process.env.NRA_TAX = previousTax;
    rmSync(work, { recursive: true, force: true });
  }
}

/** Conversions a tax report had to leave out, over all its years. */
const missingRates = (tax: ReadonlyMap<string, unknown>) =>
  [...tax]
    .filter(([figure]) => figure.endsWith("| counts | missingRates"))
    .reduce((sum, [, count]) => sum + (count as number), 0);

const heldBySymbol = (held: { symbol: string; error: string }[]) =>
  new Map(held.map(({ symbol, error }) => [symbol, error]));

export type Comparison = Awaited<ReturnType<typeof compareFirstSync>>;

export function summarize(result: Comparison) {
  const count = (side: Comparison["legacy"]) => ({
    added: side.added.length,
    backdated: side.added.filter((row) => row.backdated).length,
    changed: side.changed.length,
    removed: side.removed.length,
    held: side.held.length,
    warnings: side.warnings.length,
    missingRates: side.missingRates,
  });
  const { rows, ...rest } = result.differences;
  return {
    legacy: count(result.legacy),
    next: count(result.next),
    differences: {
      onlyLegacy: rows.onlyLegacy.length,
      onlyNew: rows.onlyNew.length,
      differentAmounts: rows.different.length,
      ...Object.fromEntries(
        Object.entries(rest).map(([name, list]) => [name, list.length]),
      ),
    },
  };
}

/** Anything the sync did or held is for the owner to see, even when equal. */
export function needsReview(summary: ReturnType<typeof summarize>): boolean {
  return Object.values(summary).some((group) =>
    Object.values(group).some((count) => count !== 0),
  );
}

function renderReport(
  header: Record<string, unknown>,
  result: Comparison,
): string {
  const section = (title: string, rows: readonly unknown[]) =>
    `## ${title} (${rows.length})\n\n${rows.map((row) => `- ${JSON.stringify(row)}`).join("\n") || "None."}\n`;
  const sides = (["legacy", "next"] as const).flatMap((side) => {
    const name = side === "legacy" ? "Legacy release" : "New release";
    const data = result[side];
    return [
      section(`${name}: added dividends and reinvestments`, data.added),
      section(`${name}: of those, backdated`, data.added.filter((r) => r.backdated)),
      section(`${name}: held payouts`, data.held),
      section(`${name}: warnings`, data.warnings),
      section(`${name}: changed existing rows`, data.changed),
      section(`${name}: removed rows`, data.removed),
    ];
  });
  const { rows, ...rest } = result.differences;
  return [
    "# First sync comparison (private financial data)",
    "",
    "Owner review is required before any sync is enabled. Nothing is waived.",
    "",
    ...Object.entries(header).map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`),
    "",
    section("Difference: added by the legacy release only", rows.onlyLegacy),
    section("Difference: added by the new release only", rows.onlyNew),
    section("Difference: same payout, different amounts", rows.different),
    ...Object.entries(rest).map(([name, list]) => section(`Difference: ${name}`, list)),
    ...sides,
  ].join("\n");
}

const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

function parseArgs(argv: readonly string[]) {
  const names = ["--from", "--provider", "--nra-tax", "--out"];
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!names.includes(argv[i]) || args.has(argv[i]) || !value) {
      throw new MigrationError("Unknown, repeated or incomplete argument.", 2);
    }
    args.set(argv[i], value);
  }
  if (args.size !== names.length) {
    throw new MigrationError(`Pass ${names.join(", ")}.`, 2);
  }
  const tax = args.get("--nra-tax")!;
  const nraTax = tax === "none" ? null : Number(tax);
  if (nraTax !== null && !(/^0?\.\d+$|^0$/.test(tax) && nraTax < 1)) {
    throw new MigrationError("--nra-tax is a rate such as 0.3, or none.", 2);
  }
  return {
    from: args.get("--from")!,
    provider: resolve(args.get("--provider")!),
    out: resolve(args.get("--out")!),
    nraTax,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/**
 * Any change or untracked file, wherever it is: dependencies and configuration
 * decide the result too. Ignored files, such as `private/`, do not count.
 */
export function isCheckoutModified(repoRoot: string): boolean {
  return git(repoRoot, "status", "--porcelain", "--untracked-files=normal") !== "";
}

export async function runFirstSyncCli(argv: readonly string[]): Promise<number> {
  let review = false;
  const code = await runCli(async () => {
    const args = parseArgs(argv);
    assertPrivateLocation(args.out);
    if (existsSync(args.out) && readdirSync(args.out).length > 0) {
      throw new MigrationError("The output directory is not empty.", 2);
    }
    let pinned: string;
    try {
      pinned = git(REPO_ROOT, "rev-parse", `${LEGACY_REF}^{commit}`);
    } catch {
      throw new MigrationError(`Fetch the git tag ${LEGACY_REF} first.`, 2);
    }
    if (pinned !== LEGACY_COMMIT) {
      throw new MigrationError(`The git tag ${LEGACY_REF} has moved.`, 2);
    }
    const tieOrder = loadTieOrder(args.from);
    const dataset = transform(loadExport(args.from), tieOrder);
    const tieOrderPath = join(args.from, TIE_ORDER_FILENAME);
    const recording = loadRecording(args.provider);
    mkdirSync(args.out, { recursive: true, mode: 0o700 });
    chmodSync(args.out, 0o700);

    let result: Comparison;
    try {
      result = await compareFirstSync({
        dataset,
        recording,
        nraTax: args.nraTax,
        workParent: args.out,
      });
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      // Whatever broke, it may quote financial values: nothing is printed.
      throw new MigrationError("The comparison could not be completed.", 2);
    }
    const summary = summarize(result);
    const header = {
      createdAt: new Date().toISOString(),
      legacyCommit: LEGACY_COMMIT,
      newCommit: git(REPO_ROOT, "rev-parse", "HEAD"),
      newCheckoutModified: isCheckoutModified(REPO_ROOT),
      exportManifestSha256: sha256(join(args.from, "manifest.json")),
      tieOrderSha256: tieOrder === undefined ? null : sha256(tieOrderPath),
      providerRecordingSha256: sha256(args.provider),
      providerRecordedAt: recording.recordedAt,
      nraTax: args.nraTax,
      summary,
    };
    const report = join(args.out, "report.md");
    for (const [path, text] of [
      [join(args.out, "report.json"), `${JSON.stringify({ ...header, ...result }, null, 2)}\n`],
      [report, renderReport(header, result)],
    ]) {
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    }
    review = needsReview(summary);
    console.log(JSON.stringify(summary, null, 2));
    console.log(`Report: ${report}\nsha256: ${sha256(report)}`);
    console.log(
      review
        ? "OWNER REVIEW REQUIRED. Do not sync or enable a schedule until every item is approved."
        : "The first sync added, held and changed nothing in either release. Record this result.",
    );
  });
  // A failure to compare must not look like a report awaiting review.
  if (code !== 0) return 2;
  return review ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  void runFirstSyncCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
