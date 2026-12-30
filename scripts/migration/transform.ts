/**
 * Validates an export and turns it into the rows D1 must hold, including the
 * recorded order (`transactions.sequence`) that PostgreSQL never stored.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  checksum,
  compareCodeUnits,
  ENUMS,
  isValidValue,
  MANIFEST_SCHEMA_VERSION,
  MIGRATION_TABLES,
  MigrationError,
  TABLE_SPECS,
  type Dataset,
  type ExportBundle,
  type Row,
  type TableName,
} from "./shared";

export const TIE_ORDER_FILENAME = "tie-order.json";
export const TIE_TEMPLATE_FILENAME = "tie-order.template.json";

const tieOrderSchema = z.strictObject({
  schemaVersion: z.literal(1),
  groups: z.array(
    z.strictObject({
      date: z.iso.datetime(),
      createdAt: z.iso.datetime(),
      /** Ascending: first recorded first. */
      ids: z.array(z.string()),
      /** Copied from the template to help the operator; not read. */
      candidates: z.array(z.unknown()).optional(),
    }),
  ),
});
export type TieOrder = z.input<typeof tieOrderSchema>;

export interface TieGroup {
  date: string;
  createdAt: string;
  ids: string[];
  candidates: Row[];
}

const tieKey = (date: number, createdAt: number) => `${date}|${createdAt}`;

/** Transactions sharing `(date, createdAt)`, whose order no column records. */
export function findTieGroups(transactions: readonly Row[]): TieGroup[] {
  const groups = new Map<string, Row[]>();
  for (const row of transactions) {
    const key = tieKey(row.date as number, row.createdAt as number);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()]
    .filter((rows) => rows.length > 1)
    .map((rows) => ({
      date: new Date(rows[0].date as number).toISOString(),
      createdAt: new Date(rows[0].createdAt as number).toISOString(),
      ids: rows.map((row) => row.id as string).sort(compareCodeUnits),
      candidates: rows.map(
        ({ id, accountId, type, symbol, quantity, unitPrice }) => ({
          id,
          accountId,
          type,
          symbol,
          quantity,
          unitPrice,
        }),
      ),
    }));
}

/** Position of each tied transaction, taken only from the verified file. */
export function tiePositions(
  transactions: readonly Row[],
  tieOrder: TieOrder | undefined,
): Map<string, number> {
  const ties = findTieGroups(transactions);
  const parsed = tieOrderSchema.safeParse(
    tieOrder ?? { schemaVersion: 1, groups: [] },
  );
  if (!parsed.success) {
    throw new MigrationError("The tie-order file has an invalid shape.", 2);
  }

  const provided = new Map<string, string[]>();
  for (const group of parsed.data.groups) {
    const key = tieKey(Date.parse(group.date), Date.parse(group.createdAt));
    if (provided.has(key)) {
      throw new MigrationError("The tie-order file repeats a tie group.", 2);
    }
    provided.set(key, group.ids);
  }

  const positions = new Map<string, number>();
  let unresolved = 0;
  for (const tie of ties) {
    const key = tieKey(Date.parse(tie.date), Date.parse(tie.createdAt));
    const ids = provided.get(key);
    provided.delete(key);
    const isPermutation =
      ids !== undefined &&
      ids.length === tie.ids.length &&
      [...ids]
        .sort(compareCodeUnits)
        .every((id, index) => id === tie.ids[index]);
    if (!isPermutation) unresolved++;
    else ids.forEach((id, index) => positions.set(id, index));
  }
  if (unresolved > 0 || provided.size > 0) {
    throw new MigrationError(
      `Unresolved timestamp ties: ${unresolved} of ${ties.length} group(s) lack a complete verified order and ${provided.size} listed group(s) match no tie. Verify against brokerage records and complete ${TIE_ORDER_FILENAME}.`,
      2,
    );
  }
  return positions;
}

function assertRows(name: TableName, rows: unknown): asserts rows is Row[] {
  if (!Array.isArray(rows)) {
    throw new MigrationError(`${name}: expected a list of rows.`);
  }
  const { columns } = TABLE_SPECS[name];
  rows.forEach((row: unknown, index) => {
    const where = `${name} row ${index + 1}`;
    if (typeof row !== "object" || row === null) {
      throw new MigrationError(`${where}: not a row.`);
    }
    if (Object.keys(row).length !== columns.length) {
      throw new MigrationError(`${where}: unexpected set of columns.`);
    }
    for (const column of columns) {
      const value = (row as Row)[column.name];
      const allowed = ENUMS[column.name];
      if (
        value === undefined ||
        !isValidValue(column, value) ||
        (allowed && !allowed.includes(value as string))
      ) {
        throw new MigrationError(`${where}: invalid ${column.name}.`);
      }
    }
  });
}

function assertUnique(
  name: TableName,
  rows: readonly Row[],
  ...columns: string[]
): void {
  const keys = new Set(
    rows.map((row) => JSON.stringify(columns.map((column) => row[column]))),
  );
  if (keys.size !== rows.length) {
    throw new MigrationError(`${name}: duplicate ${columns.join("+")}.`);
  }
}

function assertReferences(
  name: TableName,
  rows: readonly Row[],
  column: string,
  parents: readonly Row[],
): void {
  const ids = new Set(parents.map((row) => row.id));
  const orphans = rows.filter((row) => !ids.has(row[column])).length;
  if (orphans > 0) {
    throw new MigrationError(`${name}: ${orphans} orphaned record(s).`);
  }
}

export function transform(
  bundle: ExportBundle,
  tieOrder?: TieOrder,
): Dataset {
  const { tables } = bundle;
  for (const name of MIGRATION_TABLES) assertRows(name, tables[name]);

  assertUnique("users", tables.users, "id");
  assertUnique("accounts", tables.accounts, "id");
  assertUnique("symbols", tables.symbols, "ticker");
  assertUnique("transactions", tables.transactions, "id");
  assertUnique("price_history", tables.price_history, "id");
  assertUnique(
    "price_history",
    tables.price_history,
    "symbol",
    "instrumentProvider",
    "date",
  );
  assertUnique("fx_rate_history", tables.fx_rate_history, "id");
  assertUnique(
    "fx_rate_history",
    tables.fx_rate_history,
    "date",
    "currency",
    "source",
  );
  assertReferences("accounts", tables.accounts, "userId", tables.users);
  assertReferences(
    "transactions",
    tables.transactions,
    "accountId",
    tables.accounts,
  );

  const positions = tiePositions(tables.transactions, tieOrder);
  const transactions = [...tables.transactions]
    .sort(
      (a, b) =>
        (a.createdAt as number) - (b.createdAt as number) ||
        (a.date as number) - (b.date as number) ||
        (positions.get(a.id as string) ?? 0) -
          (positions.get(b.id as string) ?? 0),
    )
    .map((row, index) => ({ ...row, sequence: index + 1 }));

  return { ...tables, transactions };
}

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new MigrationError(`Cannot read ${label}.`);
  }
}

/** Loads an export, refusing files that no longer match its manifest. */
export function loadExport(dir: string): ExportBundle {
  const manifest = readJson(
    join(resolve(dir), "manifest.json"),
    "manifest.json",
  ) as ExportBundle["manifest"];
  if (manifest?.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new MigrationError("Unsupported manifest version.");
  }
  const tables = {} as Dataset;
  for (const name of MIGRATION_TABLES) {
    const rows = readJson(join(resolve(dir), `${name}.json`), `${name}.json`);
    assertRows(name, rows);
    const expected = manifest.tables?.[name];
    if (
      expected?.count !== rows.length ||
      expected.checksum !== checksum(name, rows)
    ) {
      throw new MigrationError(`${name}: does not match the manifest.`);
    }
    tables[name] = rows;
  }
  return { manifest, tables };
}

/** Reads `<dir>/tie-order.json` unless another file is named. */
export function loadTieOrder(dir: string, path?: string): TieOrder | undefined {
  const file = resolve(path ?? join(dir, TIE_ORDER_FILENAME));
  if (!path && !existsSync(file)) return undefined;
  return readJson(file, "the tie-order file") as TieOrder;
}
