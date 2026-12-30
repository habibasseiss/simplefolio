/** Pure comparison of what the first sync of each release did to one ledger. */
import { isDeepStrictEqual } from "node:util";
import { buildPositions } from "../../src/domain/portfolio/position";
import type { LedgerEntry } from "../../src/domain/portfolio/types";
import { TABLE_SPECS, type Dataset, type Row } from "../migration/shared";

/** Below this, two amounts differ only by floating-point noise. */
const EPSILON = 1e-7;

export function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) =>
      sameValue(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    );
  }
  return isDeepStrictEqual(a, b);
}

const iso = (time: unknown) =>
  new Date(time as number).toISOString().slice(0, 10);

/** What a reader needs to recognise a row. */
function describeRow(row: Row, accounts: Map<unknown, Row>) {
  return {
    id: row.id,
    // Names are not unique: the ID is what tells accounts apart.
    accountId: row.accountId,
    account: accounts.get(row.accountId)?.name,
    currency: accounts.get(row.accountId)?.currency,
    symbol: row.symbol,
    type: row.type,
    isDrip: row.isDrip,
    date: iso(row.date),
    quantity: row.quantity,
    unitPrice: row.unitPrice,
    nraTax: row.nraTax,
  };
}

const COMPARED = TABLE_SPECS.transactions.columns
  .map((column) => column.name)
  .filter((name) => name !== "updatedAt");

export interface Change {
  id: unknown;
  accountId: unknown;
  account: unknown;
  symbol: unknown;
  type: unknown;
  isDrip: unknown;
  date: string;
  fields: Record<string, { before: unknown; after: unknown }>;
}

/** Added, changed and removed transactions of one release. */
export function ledgerChanges(before: Dataset, after: Dataset) {
  const accounts = new Map(before.accounts.map((row) => [row.id, row]));
  const previous = new Map(before.transactions.map((row) => [row.id, row]));
  const latestDividend = new Map<string, number>();
  for (const row of before.transactions) {
    if (row.type !== "DIVIDEND") continue;
    const key = `${row.accountId}|${row.symbol}`;
    latestDividend.set(
      key,
      Math.max(row.date as number, latestDividend.get(key) ?? -Infinity),
    );
  }

  const added: (ReturnType<typeof describeRow> & { backdated: boolean })[] = [];
  const changed: Change[] = [];
  const kept = new Set<unknown>();
  for (const row of after.transactions) {
    const old = previous.get(row.id);
    if (!old) {
      const latest = latestDividend.get(`${row.accountId}|${row.symbol}`);
      added.push({
        ...describeRow(row, accounts),
        // Lands on or before income that was already on record.
        backdated: latest !== undefined && (row.date as number) <= latest,
      });
      continue;
    }
    kept.add(row.id);
    const fields = Object.fromEntries(
      COMPARED.filter((name) => !sameValue(old[name], row[name])).map((name) => [
        name,
        { before: old[name], after: row[name] },
      ]),
    );
    if (Object.keys(fields).length > 0) {
      const { id, accountId, account, symbol, type, isDrip, date } = describeRow(
        row,
        accounts,
      );
      changed.push({ id, accountId, account, symbol, type, isDrip, date, fields });
    }
  }
  const removed = before.transactions
    .filter((row) => !kept.has(row.id))
    .map((row) => describeRow(row, accounts));
  added.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      String(a.symbol).localeCompare(String(b.symbol)) ||
      String(a.type).localeCompare(String(b.type)) ||
      (a.quantity as number) - (b.quantity as number),
  );
  return { added, changed, removed };
}

export type Added = ReturnType<typeof ledgerChanges>["added"][number];

/** Rows of the two releases that are one payout share this key. */
const payoutKey = (row: Added) =>
  [row.accountId, row.symbol, row.type, row.isDrip, row.date].join("|");

const sameAmounts = (a: Added, b: Added) =>
  (["quantity", "unitPrice", "nraTax"] as const).every((name) =>
    sameValue(a[name], b[name]),
  );

/** How the rows added by the new release differ from those of the old one. */
export function compareAdded(legacy: readonly Added[], next: readonly Added[]) {
  const open = [...next];
  const unmatched = legacy.filter((row) => {
    const index = open.findIndex(
      (other) => payoutKey(other) === payoutKey(row) && sameAmounts(row, other),
    );
    if (index === -1) return true;
    open.splice(index, 1);
    return false;
  });
  const different: { legacy: Added; next: Added }[] = [];
  const onlyLegacy = unmatched.filter((row) => {
    const index = open.findIndex((other) => payoutKey(other) === payoutKey(row));
    if (index === -1) return true;
    different.push({ legacy: row, next: open.splice(index, 1)[0] });
    return false;
  });
  return { onlyLegacy, onlyNew: open, different };
}

/**
 * Position and income per account and symbol, in the account's currency, with
 * this release's average cost. Income is split by calendar year of the date.
 */
export function financialSummary(dataset: Dataset): Map<string, number> {
  const figures = new Map<string, number>();
  const put = (key: string, value: number) =>
    figures.set(key, (figures.get(key) ?? 0) + value);
  const byAccount = Map.groupBy(dataset.transactions, (row) => row.accountId);
  for (const account of dataset.accounts) {
    const rows = byAccount.get(account.id) ?? [];
    const entries = rows.map((row) => ({
      ...row,
      date: new Date(row.date as number),
      createdAt: new Date(row.createdAt as number),
      account: { currency: String(account.currency) },
    })) as unknown as LedgerEntry[];
    const label = `${account.name} (${account.currency}, ${account.id})`;
    for (const [symbol, position] of buildPositions(entries, () => 1)) {
      put(`${label} | ${symbol} | shares`, position.shares);
      put(`${label} | ${symbol} | cost basis`, position.cost);
    }
    for (const row of rows) {
      const amount = (row.quantity as number) * (row.unitPrice as number);
      const prefix = `${label} | ${row.symbol} | ${iso(row.date).slice(0, 4)}`;
      if (row.type === "DIVIDEND") {
        put(`${prefix} | gross dividends`, amount);
        put(`${prefix} | tax withheld`, amount * ((row.nraTax as number) ?? 0));
      } else if (row.isDrip) {
        put(`${prefix} | reinvested`, amount);
      }
    }
  }
  return figures;
}

export interface FigureDifference {
  figure: string;
  /** Null when the release has no such figure. */
  legacy: unknown;
  next: unknown;
}

export function compareFigures(
  legacy: ReadonlyMap<string, unknown>,
  next: ReadonlyMap<string, unknown>,
): FigureDifference[] {
  return [...new Set([...legacy.keys(), ...next.keys()])]
    .sort()
    .filter((key) => !sameValue(legacy.get(key), next.get(key)))
    .map((figure) => ({
      figure,
      legacy: legacy.get(figure) ?? null,
      next: next.get(figure) ?? null,
    }));
}
