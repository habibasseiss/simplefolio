/**
 * Table definitions, canonical values and safe errors for the one-way
 * PostgreSQL to D1 transfer. Messages name tables and columns, never values.
 */
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { canonicalizeJson } from "../parity/compare";

export const REPO_ROOT = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../..",
);
export const MANIFEST_SCHEMA_VERSION = 1;

/** Source models in import order (parents before children). */
export const MIGRATION_TABLES = [
  "users",
  "accounts",
  "symbols",
  "transactions",
  "price_history",
  "fx_rate_history",
] as const;
export type TableName = (typeof MIGRATION_TABLES)[number];

export type ColumnKind = "text" | "float" | "timestamp" | "boolean" | "fx";

export interface Column {
  /** Prisma column name, also the key used in export rows. */
  name: string;
  /** D1 column name. */
  sql: string;
  kind: ColumnKind;
  nullable: boolean;
}

export interface TableSpec {
  source: string;
  columns: Column[];
}

/** `name` is a text column; a suffix sets the kind and `?` makes it nullable. */
function table(source: string, spec: string): TableSpec {
  const columns = spec
    .trim()
    .split(/\s+/)
    .map((token) => {
      const nullable = token.endsWith("?");
      const [name, kind = "text"] = token.replace(/\?$/, "").split(":");
      return {
        name,
        sql: name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
        kind: kind as ColumnKind,
        nullable,
      };
    });
  return { source, columns };
}

export const TABLE_SPECS: Record<TableName, TableSpec> = {
  users: table("User", "id name createdAt:timestamp"),
  accounts: table(
    "Account",
    "id name currency website? userId createdAt:timestamp updatedAt:timestamp",
  ),
  symbols: table(
    "Symbol",
    `ticker name? exchange? instrumentType instrumentProvider
     withholdingRefundable:boolean`,
  ),
  transactions: table(
    "Transaction",
    `id type symbol instrumentType instrumentProvider date:timestamp
     quantity:float unitPrice:float fee:float purchaseRate:float?
     nraTax:float? notes? fxSnapshots:fx? reinvestDividends:boolean
     isDrip:boolean accountId createdAt:timestamp updatedAt:timestamp`,
  ),
  price_history: table(
    "PriceHistory",
    `id symbol instrumentProvider date:timestamp close:float currency
     dividendAdjusted:boolean`,
  ),
  fx_rate_history: table(
    "FxRateHistory",
    "id date:timestamp currency source buyRate:float sellRate:float",
  ),
};

export type Value = string | number | boolean | null | Record<string, unknown>;
export type Row = Record<string, Value>;
export type Dataset = Record<TableName, Row[]>;

export interface Manifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  tables: Record<TableName, { count: number; checksum: string }>;
}

export interface ExportBundle {
  manifest: Manifest;
  tables: Dataset;
}

/** An error whose message is safe to print. */
export class MigrationError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "MigrationError";
  }
}

/** Database errors can quote row values, so only their name and code survive. */
export function describeError(error: unknown): string {
  if (error instanceof MigrationError) return error.message;
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const safe = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value)
      ? value
      : undefined;
  return [safe(name) ?? "Error", safe(code)].filter(Boolean).join(" ");
}

export async function runCli(run: () => Promise<void>): Promise<number> {
  try {
    await run();
    return 0;
  } catch (error) {
    console.error(`Migration failed: ${describeError(error)}`);
    return error instanceof MigrationError ? error.exitCode : 1;
  }
}

export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(moduleUrl);
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted by primary key in code-unit order, whatever either database collates. */
export function sortByKey(name: TableName, rows: readonly Row[]): Row[] {
  const key = TABLE_SPECS[name].columns[0].name;
  return [...rows].sort((a, b) =>
    compareCodeUnits(String(a[key]), String(b[key])),
  );
}

export function checksum(name: TableName, rows: readonly Row[]): string {
  const values = sortByKey(name, rows).map((row) =>
    TABLE_SPECS[name].columns.map((column) =>
      canonicalizeJson(row[column.name]),
    ),
  );
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

const rate = z.number().finite().positive();
const fxSnapshots = z.record(
  z.string().min(1),
  z.strictObject({ source: z.string(), buy: rate, sell: rate }),
);

/** Largest instant a `Date` can hold. */
const MAX_TIME = 8.64e15;

export function isValidValue(column: Column, value: unknown): boolean {
  if (value === null) return column.nullable;
  switch (column.kind) {
    case "text":
      return typeof value === "string";
    case "float":
      return typeof value === "number" && Number.isFinite(value);
    case "timestamp":
      return Number.isInteger(value) && Math.abs(value as number) <= MAX_TIME;
    case "boolean":
      return typeof value === "boolean";
    case "fx":
      return fxSnapshots.safeParse(value).success;
  }
}

/** Values the domain reads as closed sets; anything else is rejected. */
export const ENUMS: Record<string, readonly string[]> = {
  type: ["BUY", "SELL", "DIVIDEND"],
  instrumentType: ["EQUITY", "BOND"],
  instrumentProvider: ["YAHOO", "TESOURO"],
};

export function writePrivateFile(path: string, data: unknown): void {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}
