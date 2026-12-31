import { findAccounts } from "@/data/accounts";
import {
  createTransactions,
  createTransactionsWithAccounts,
  type NewImportAccount,
} from "@/data/transactions";
import {
  AMBIGUOUS_CSV_ROW_ORDER_MESSAGE,
  type CsvRow,
  type CsvRowOrderOption,
  orderCsvRowsForInsert,
  parseTransactions,
  resolveCsvRowOrder,
  type ValidCsvRow,
} from "@/domain/transaction/csv";
import { mapWithConcurrency } from "@/lib/concurrency";
import { registerInstrument } from "./transactions";
import { defined } from "@/domain/required";

export type RowResult =
  | {
      row: number;
      status: "ok";
      symbol: string;
      account: string;
      /** True for the first row that needed a new account. */
      created?: boolean;
    }
  | { row: number; status: "error"; raw: string; reason: string };

export type BatchImportResult = {
  results: RowResult[];
  imported: number;
  failed: number;
};

export interface BatchImportOptions {
  /**
   * Row ordering direction of the source CSV:
   * - `"auto"` (default): monotonic multi-day descending files (Simplefolio exports)
   *   are imported bottom-to-top so ascending sequences preserve recorded order;
   *   monotonic ascending files import top-to-bottom; files whose dates cannot
   *   determine direction and contain both BUY and SELL trades for the same symbol
   *   on the same day require an explicit `"oldest-first"` or `"newest-first"`.
   * - `"oldest-first"`: always import top-to-bottom.
   * - `"newest-first"`: always import bottom-to-top (e.g. single-day Simplefolio export).
   */
  rowOrder?: CsvRowOrderOption;
}

const SYMBOL_LOOKUP_CONCURRENCY = 4;

interface ImportAccount {
  id: string;
  name: string;
  createdForRow?: number;
}

interface ResolvedImportAccounts {
  byKey: Map<string, ImportAccount>;
  newAccounts: NewImportAccount[];
}

export async function batchImport(
  userId: string,
  csv: string,
  options: BatchImportOptions = {},
): Promise<BatchImportResult> {
  const { missingColumns, rows } = parseTransactions(csv);
  if (missingColumns.length > 0) {
    return toImportResult([
      {
        row: 0,
        status: "error",
        raw: "",
        reason: `Missing required columns: ${missingColumns.join(", ")}`,
      },
    ]);
  }

  const validRows = rows.filter(isValid);
  if (resolveCsvRowOrder(validRows, options.rowOrder) === "ambiguous") {
    return toImportResult([
      {
        row: 0,
        status: "error",
        raw: "",
        reason: AMBIGUOUS_CSV_ROW_ORDER_MESSAGE,
      },
    ]);
  }

  let resolved: ResolvedImportAccounts;
  try {
    resolved = await planImportAccounts(userId, validRows);
    const orderedRows = orderCsvRowsForInsert(validRows, options.rowOrder);
    const transactionsToInsert = orderedRows.map(
      ({ accountName, transaction }) => ({
        ...transaction,
        accountId: defined(resolved.byKey.get(accountKey(accountName))).id,
      }),
    );

    if (resolved.newAccounts.length > 0) {
      await createTransactionsWithAccounts({
        userId,
        newAccounts: resolved.newAccounts,
        transactions: transactionsToInsert,
      });
    } else if (transactionsToInsert.length > 0) {
      await createTransactions(transactionsToInsert);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown error";
    return toImportResult(
      rows.map((row) => toError(isValid(row) ? { ...row, reason } : row)),
    );
  }

  await registerInstruments(validRows);

  return toImportResult(
    rows.map((row) => {
      if (!isValid(row)) return toError(row);
      const account = defined(resolved.byKey.get(accountKey(row.accountName)));
      return {
        row: row.row,
        status: "ok",
        symbol: row.transaction.symbol,
        account: account.name,
        created: account.createdForRow === row.row,
      };
    }),
  );
}

function isValid(row: CsvRow): row is ValidCsvRow {
  return "transaction" in row;
}

function toError({
  row,
  raw,
  reason,
}: {
  row: number;
  raw: string;
  reason: string;
}): RowResult {
  return { row, status: "error", raw, reason };
}

function toImportResult(results: RowResult[]): BatchImportResult {
  const imported = results.filter(({ status }) => status === "ok").length;
  return { results, imported, failed: results.length - imported };
}

/** Account names match regardless of case. */
function accountKey(name: string): string {
  return name.toLowerCase();
}

/**
 * Resolves existing account IDs and allocates IDs for any new accounts before
 * composing the single atomic database batch.
 */
async function planImportAccounts(
  userId: string,
  rows: readonly ValidCsvRow[],
): Promise<ResolvedImportAccounts> {
  const byKey = new Map<string, ImportAccount>();
  const newAccounts: NewImportAccount[] = [];
  if (rows.length === 0) return { byKey, newAccounts };

  for (const { id, name } of await findAccounts(userId)) {
    const key = accountKey(name);
    if (!byKey.has(key)) byKey.set(key, { id, name });
  }
  for (const { row, accountName, currency } of rows) {
    const key = accountKey(accountName);
    if (byKey.has(key)) continue;
    const id = crypto.randomUUID();
    newAccounts.push({ id, name: accountName, currency });
    byKey.set(key, { id, name: accountName, createdForRow: row });
  }
  return { byKey, newAccounts };
}

async function registerInstruments(rows: readonly ValidCsvRow[]) {
  const bySymbol = new Map(
    rows.map(({ transaction }) => [transaction.symbol, transaction]),
  );
  await mapWithConcurrency(
    [...bySymbol.values()],
    SYMBOL_LOOKUP_CONCURRENCY,
    (instrument) => registerInstrument(instrument),
  );
}
