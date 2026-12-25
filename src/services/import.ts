import { createAccount, findAccounts } from "@/data/accounts";
import { createTransactions } from "@/data/transactions";
import {
  type CsvRow,
  parseTransactions,
  type ValidCsvRow,
} from "@/domain/transaction/csv";
import { mapWithConcurrency } from "@/lib/concurrency";
import { registerInstrument } from "./transactions";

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

const SYMBOL_LOOKUP_CONCURRENCY = 4;

interface ImportAccount {
  id: string;
  name: string;
  createdForRow?: number;
}

export async function batchImport(
  userId: string,
  csv: string,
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
  let accounts: Map<string, ImportAccount>;
  try {
    accounts = await resolveAccounts(userId, validRows);
    await createTransactions(
      validRows.map(({ accountName, transaction }) => ({
        ...transaction,
        accountId: accounts.get(accountKey(accountName))!.id,
      })),
    );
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
      const account = accounts.get(accountKey(row.accountName))!;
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

/** The account of every row by key, creating the ones that do not exist. */
async function resolveAccounts(
  userId: string,
  rows: readonly ValidCsvRow[],
): Promise<Map<string, ImportAccount>> {
  const accounts = new Map<string, ImportAccount>();
  if (rows.length === 0) return accounts;

  for (const { id, name } of await findAccounts(userId)) {
    const key = accountKey(name);
    if (!accounts.has(key)) accounts.set(key, { id, name });
  }
  for (const { row, accountName, currency } of rows) {
    const key = accountKey(accountName);
    if (accounts.has(key)) continue;
    const { id, name } = await createAccount(userId, {
      name: accountName,
      currency,
    });
    accounts.set(key, { id, name, createdForRow: row });
  }
  return accounts;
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
