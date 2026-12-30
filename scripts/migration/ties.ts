/**
 * Transactions sharing `(date, createdAt)` have no order in PostgreSQL.
 *
 * `separateTies` builds the verified-order control: distinct instants for a
 * disposable copy of the source, on which parity must be strictly zero.
 * `diagnoseTies` only describes the differences of the unmodified transfer.
 * Neither one grants parity: that is `parity:compare` with no differences.
 */
import {
  canonicalizeJson,
  compare,
  SanitizedParityError,
  type PortfolioSnapshot,
} from "../parity/compare";
import { MigrationError, type Row } from "./shared";
import { findTieGroups, tiePositions, type TieOrder } from "./transform";

/**
 * New `createdAt` values that spread each tie group by milliseconds in verified
 * order, first recorded first. Throws rather than move a row onto or past
 * another row of the same date.
 */
export function separateTies(
  transactions: readonly Row[],
  tieOrder: TieOrder | undefined,
): { id: string; createdAt: number }[] {
  const positions = tiePositions(transactions, tieOrder);
  return findTieGroups(transactions).flatMap((tie) => {
    const date = Date.parse(tie.date);
    const base = Date.parse(tie.createdAt);
    const last = base + tie.ids.length - 1;
    const crossed = transactions.some(
      (row) =>
        row.date === date &&
        (row.createdAt as number) > base &&
        (row.createdAt as number) <= last,
    );
    if (crossed) {
      throw new MigrationError(
        "Separating a tie group would collide with or cross a neighbouring row of the same date.",
      );
    }
    return tie.ids.map((id) => ({
      id,
      createdAt: base + positions.get(id)!,
    }));
  });
}

const canonical = (value: unknown) => JSON.stringify(canonicalizeJson(value));

/**
 * `before` when `after` holds the very same entries, each still in a slot of
 * its own tie group (`keys[i]` is the group of slot `i`); otherwise `after`.
 */
function relisted<T>(
  before: T[],
  after: T[],
  keys: readonly (string | undefined)[],
): T[] {
  if (before.length !== after.length || before.length !== keys.length) {
    return after;
  }
  const grouped = (list: T[]) =>
    canonical(
      list
        .map((entry, i) => JSON.stringify([keys[i], canonical(entry)]))
        .sort(),
    );
  if (keys.includes(undefined) || grouped(before) !== grouped(after)) {
    return after;
  }
  return before;
}

/** CSV records, keeping newlines that are inside quoted fields. */
function csvRecords(csv: string): string[] {
  const records = [""];
  let quoted = false;
  for (const char of csv) {
    if (char === '"') quoted = !quoted;
    if (char === "\n" && !quoted) records.push("");
    else records[records.length - 1] += char;
  }
  return records;
}

/** Each row must keep the exact line it had, under its own id. */
function relistedCsv(
  before: PortfolioSnapshot,
  after: PortfolioSnapshot,
): string {
  const lines = (s: PortfolioSnapshot) => {
    const [header, ...rows] = csvRecords(s.transactionExport.csv);
    if (rows.length !== s.orderedTransactionIds.length) return null;
    return canonical([
      header,
      Object.fromEntries(
        s.orderedTransactionIds.map((id, i) => [id, rows[i]]),
      ),
    ]);
  };
  const expected = lines(before);
  return expected !== null && expected === lines(after)
    ? before.transactionExport.csv
    : after.transactionExport.csv;
}

type AgentTransactions = Record<string, { transactions: { date: string }[] }>;

/**
 * Strict differences, and those left after undoing moves inside tie groups.
 * Every list is restored only when each moved entry is equal in full. Figures,
 * including ones that a different recorded order changes, stay unexplained.
 */
export function diagnoseTies(
  before: PortfolioSnapshot,
  after: PortfolioSnapshot,
): { differences: string[]; unexplained: string[] } {
  const differences = compare(before, after);
  if (differences.length === 0) return { differences, unexplained: [] };

  const rows = new Map(before.rawTransactions.map((tx) => [tx.id, tx]));
  const keyOf = (id: string) => {
    const tx = rows.get(id);
    return tx && `${tx.date}|${tx.createdAt}`;
  };
  const ids = (a: string[], b: string[]) => relisted(a, b, a.map(keyOf));
  const result = structuredClone(after);

  result.orderedTransactionIds = ids(
    before.orderedTransactionIds,
    after.orderedTransactionIds,
  );
  result.ledgerOrderTransactionIds = ids(
    before.ledgerOrderTransactionIds,
    after.ledgerOrderTransactionIds,
  );
  result.rawTransactions = relisted(
    before.rawTransactions,
    after.rawTransactions,
    before.rawTransactions.map((tx) => keyOf(tx.id)),
  );
  result.transactionExport.csv = relistedCsv(before, after);

  for (const [scope, currencies] of Object.entries(result.portfolios)) {
    for (const [currency, view] of Object.entries(currencies)) {
      const old = before.portfolios[scope]?.[currency];
      if (!old) continue;
      view.allTransactionIds = ids(
        old.allTransactionIds,
        view.allTransactionIds,
      );
      view.transactionIds = ids(old.transactionIds, view.transactionIds);
    }
  }

  // Agent rows carry no id. Slot `i` still belongs to the group of the i-th
  // transaction of that scope, because lists are sorted by date and createdAt.
  const oldAgent = before.agent.transactions as AgentTransactions;
  const newAgent = result.agent.transactions as AgentTransactions;
  for (const [scope, list] of Object.entries(newAgent)) {
    const old = oldAgent[scope]?.transactions;
    if (!old) continue;
    const slots = before.orderedTransactionIds.filter(
      (id) =>
        scope === "aggregate" ||
        scope === `account:${rows.get(id)?.accountId}`,
    );
    const aligned = old.every((row, i) => row.date === rows.get(slots[i])?.date);
    if (aligned) {
      list.transactions = relisted(old, list.transactions, slots.map(keyOf));
    }
  }

  result.timestampTies = result.timestampTies.map((tie, i) => {
    const old = before.timestampTies[i];
    if (!old || old.scope !== tie.scope || old.key !== tie.key) return tie;
    const typed = (t: typeof tie) =>
      t.observedIds.map((id, j) => [id, t.types[j]]).sort();
    const sorted = (list: string[]) => [...list].sort();
    const oneGroup = new Set(old.observedIds.map(keyOf)).size === 1;
    const sameEntries =
      canonical(typed(old)) === canonical(typed(tie)) &&
      canonical(sorted(old.ledgerIds)) === canonical(sorted(tie.ledgerIds));
    return oneGroup && sameEntries
      ? {
          ...tie,
          observedIds: old.observedIds,
          ledgerIds: old.ledgerIds,
          types: old.types,
        }
      : tie;
  });

  try {
    return { differences, unexplained: compare(before, result) };
  } catch (error) {
    // A half-restored snapshot is inconsistent: explain nothing.
    if (!(error instanceof SanitizedParityError)) throw error;
    return { differences, unexplained: differences };
  }
}
