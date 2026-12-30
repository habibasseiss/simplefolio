import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  SYNTHETIC_ACCOUNTS,
  SYNTHETIC_PRICES,
  SYNTHETIC_PTAX_RATES,
  SYNTHETIC_SYMBOLS,
  SYNTHETIC_TRANSACTIONS,
  SYNTHETIC_USER_CREATED_AT,
  SYNTHETIC_USER_ID,
  SYNTHETIC_USER_NAME,
} from "./fixtures";

const PRISMA_MIGRATIONS = resolve(__dirname, "../../prisma/migrations");

export function legacyMigrationSql(): string[] {
  return readdirSync(PRISMA_MIGRATIONS)
    .filter((name) => statSync(join(PRISMA_MIGRATIONS, name)).isDirectory())
    .sort()
    .map((name) =>
      readFileSync(join(PRISMA_MIGRATIONS, name, "migration.sql"), "utf8"),
    );
}

/** Renders a `Date` as the UTC wall-clock text a `timestamp(3)` column stores. */
function sqlValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString().replace("T", " ").replace("Z", "");
  }
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

export async function insertRow(
  pg: PGlite,
  table: string,
  row: object,
): Promise<void> {
  const entries = Object.entries(row);
  await pg.query(
    `INSERT INTO "${table}" (${entries.map(([key]) => `"${key}"`).join(",")})
     VALUES (${entries.map((_, index) => `$${index + 1}`).join(",")})`,
    entries.map(([, value]) => sqlValue(value)),
  );
}

let template: Promise<PGlite> | undefined;

async function createTemplate(): Promise<PGlite> {
  const pg = new PGlite();
  for (const sql of legacyMigrationSql()) await pg.exec(sql);
  return pg;
}

/** An in-process PostgreSQL with the legacy Prisma schema and no rows. */
export async function createLegacyPg(): Promise<PGlite> {
  template ??= createTemplate();
  return (await (await template).clone()) as PGlite;
}

/** Inserts the synthetic parity dataset in fixture (recorded) order. */
export async function seedLegacyPg(pg: PGlite): Promise<void> {
  await insertRow(pg, "User", {
    id: SYNTHETIC_USER_ID,
    name: SYNTHETIC_USER_NAME,
    createdAt: SYNTHETIC_USER_CREATED_AT,
  });
  for (const account of SYNTHETIC_ACCOUNTS) {
    await insertRow(pg, "Account", { ...account, userId: SYNTHETIC_USER_ID });
  }
  for (const symbol of SYNTHETIC_SYMBOLS) await insertRow(pg, "Symbol", symbol);
  for (const tx of SYNTHETIC_TRANSACTIONS) {
    await insertRow(pg, "Transaction", tx);
  }
  for (const price of SYNTHETIC_PRICES) {
    await insertRow(pg, "PriceHistory", price);
  }
  for (const rate of SYNTHETIC_PTAX_RATES) {
    await insertRow(pg, "FxRateHistory", rate);
  }
}

/**
 * The tie-order file an operator would write for the synthetic data: every
 * identical `(date, createdAt)` group listed in fixture (recorded) order.
 */
export function syntheticTieOrder() {
  const groups = new Map<
    string,
    { date: string; createdAt: string; ids: string[] }
  >();
  for (const tx of SYNTHETIC_TRANSACTIONS) {
    const date = tx.date.toISOString();
    const createdAt = tx.createdAt.toISOString();
    const key = `${date}|${createdAt}`;
    const group = groups.get(key) ?? { date, createdAt, ids: [] };
    group.ids.push(tx.id);
    groups.set(key, group);
  }
  return {
    schemaVersion: 1 as const,
    groups: [...groups.values()].filter((group) => group.ids.length > 1),
  };
}

/**
 * A tied sale pair and a tied dividend pair, the cases whose sums depend on
 * order. Used by the rehearsal on top of the fixtures' two tie groups.
 */
export async function seedExtraTiedPairs(pg: PGlite): Promise<void> {
  const template = SYNTHETIC_TRANSACTIONS.find(
    (tx) => tx.id === "tx-05-acme-sameday-buy",
  )!;
  const pairs = [
    ["tx-tie-sell", "SELL", "2025-06-02", 1, [125.1, 131.7]],
    ["tx-tie-div", "DIVIDEND", "2025-06-16", 3, [0.37, 0.41]],
  ] as const;
  for (const [name, type, day, quantity, prices] of pairs) {
    for (const [index, unitPrice] of prices.entries()) {
      await insertRow(pg, "Transaction", {
        ...template,
        id: `${name}-${index + 1}`,
        type,
        date: new Date(`${day}T00:00:00.000Z`),
        quantity,
        unitPrice,
        fee: 0,
        notes: `${name} ${index + 1}`,
        fxSnapshots: null,
        createdAt: new Date(`${day}T10:00:00.000Z`),
        updatedAt: new Date(`${day}T10:00:00.000Z`),
      });
    }
  }
}

export function extraTieGroups() {
  return [
    ["tx-tie-sell", "2025-06-02"],
    ["tx-tie-div", "2025-06-16"],
  ].map(([name, day]) => ({
    date: `${day}T00:00:00.000Z`,
    createdAt: `${day}T10:00:00.000Z`,
    ids: [`${name}-1`, `${name}-2`],
  }));
}
