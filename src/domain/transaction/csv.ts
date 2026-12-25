import { toIsoDate } from "@/domain/dates";
import {
  type CreateTransactionInput,
  createTransactionSchema,
} from "./transaction.schema";
import type { Transaction } from "./transaction.types";

/** The transaction fields that are written to a CSV file. */
export type ExportableTransaction = Pick<
  Transaction,
  | "type"
  | "symbol"
  | "purchaseRate"
  | "date"
  | "quantity"
  | "unitPrice"
  | "fee"
  | "nraTax"
  | "reinvestDividends"
  | "isDrip"
> & {
  instrumentType: string;
  instrumentProvider: string;
  account: { name: string; currency: string };
};

/** The file format, in export order. Imports accept any order. */
const COLUMNS = {
  type: { required: true, write: (tx) => tx.type },
  symbol: { required: true, write: (tx) => tx.symbol },
  instrument_type: { required: false, write: (tx) => tx.instrumentType },
  instrument_provider: {
    required: false,
    write: (tx) => tx.instrumentProvider,
  },
  purchase_rate: { required: false, write: (tx) => tx.purchaseRate },
  date: { required: true, write: (tx) => toIsoDate(tx.date) },
  quantity: { required: true, write: (tx) => tx.quantity },
  currency: { required: true, write: (tx) => tx.account.currency },
  unitprice: { required: true, write: (tx) => tx.unitPrice },
  fee: { required: true, write: (tx) => tx.fee },
  nratax: { required: false, write: (tx) => tx.nraTax },
  account: { required: true, write: (tx) => tx.account.name },
  reinvestdividends: { required: false, write: (tx) => tx.reinvestDividends },
  isdrip: { required: false, write: (tx) => tx.isDrip },
} satisfies Record<
  string,
  {
    required: boolean;
    write: (tx: ExportableTransaction) => string | number | boolean | null;
  }
>;

type ColumnName = keyof typeof COLUMNS;
const COLUMN_NAMES = Object.keys(COLUMNS) as ColumnName[];

export function serializeTransactions(
  transactions: readonly ExportableTransaction[],
): string {
  const rows = transactions.map((tx) =>
    COLUMN_NAMES.map((name) => String(COLUMNS[name].write(tx) ?? "")),
  );
  return [COLUMN_NAMES, ...rows].map(serializeRecord).join("\n");
}

export interface ValidCsvRow {
  /** Position in the file, counting the header as row 1. */
  row: number;
  raw: string;
  accountName: string;
  currency: string;
  transaction: CreateTransactionInput;
}

export interface InvalidCsvRow {
  row: number;
  raw: string;
  reason: string;
}

export type CsvRow = ValidCsvRow | InvalidCsvRow;

export interface ParsedTransactionsCsv {
  /** When not empty, no row was read. */
  missingColumns: string[];
  rows: CsvRow[];
}

export function parseTransactions(csv: string): ParsedTransactionsCsv {
  const [header, ...records] = parseCsv(csv);
  const headerNames =
    header?.fields.map((name) => name.trim().toLowerCase()) ?? [];

  const missingColumns = COLUMN_NAMES.filter(
    (name) => COLUMNS[name].required && !headerNames.includes(name),
  );
  if (missingColumns.length > 0) return { missingColumns, rows: [] };

  const rows = records.map(({ fields, unterminated }, index): CsvRow => {
    const position = { row: index + 2, raw: serializeRecord(fields) };
    if (unterminated) {
      return { ...position, reason: "A quoted field is never closed" };
    }
    const read = (name: ColumnName) => fields[headerNames.indexOf(name)] ?? "";
    return { ...position, ...parseRow(read) };
  });
  return { missingColumns, rows };
}

function parseRow(
  read: (name: ColumnName) => string,
):
  | Pick<ValidCsvRow, "accountName" | "currency" | "transaction">
  | { reason: string } {
  const accountName = read("account");
  if (!accountName.trim()) return { reason: "Account name is empty" };

  const currency = read("currency").toUpperCase();
  if (currency.length !== 3) {
    return {
      reason: `Invalid or missing currency "${currency}" — must be a 3-letter ISO 4217 code`,
    };
  }

  const instrumentProvider = read("instrument_provider") || undefined;
  const parsed = createTransactionSchema.safeParse({
    type: read("type"),
    symbol: read("symbol"),
    instrumentType:
      read("instrument_type") ||
      (instrumentProvider === "TESOURO" ? "BOND" : undefined),
    instrumentProvider,
    date: read("date"),
    quantity: read("quantity"),
    unitPrice: read("unitprice"),
    fee: read("fee") || "0",
    purchaseRate: parseOptionalNumber(read("purchase_rate")),
    nraTax: parseOptionalNumber(read("nratax")),
    reinvestDividends: parseBoolean(read("reinvestdividends")),
    isDrip: parseBoolean(read("isdrip")),
  });
  if (!parsed.success) {
    const { fieldErrors } = parsed.error.flatten();
    return {
      reason: Object.entries(fieldErrors)
        .map(([field, messages]) => `${field}: ${messages.join(", ")}`)
        .join("; "),
    };
  }
  return { accountName, currency, transaction: parsed.data };
}

/** Text that is not a number becomes NaN, which the schema rejects. */
function parseOptionalNumber(value: string): number | null {
  return value ? Number(value) : null;
}

function parseBoolean(value: string): boolean {
  return ["true", "yes", "1"].includes(value.toLowerCase());
}

/** Outer spaces are quoted as well, because parsing trims unquoted fields. */
function serializeRecord(fields: readonly string[]): string {
  return fields
    .map((field) =>
      /[",\r\n]|^\s|\s$/.test(field)
        ? `"${field.replaceAll('"', '""')}"`
        : field,
    )
    .join(",");
}

interface CsvRecord {
  fields: string[];
  /** The input ended inside a quoted field. */
  unterminated: boolean;
}

/** An optional quoted part, then plain text up to the next separator. */
const FIELD_PATTERN =
  /(?:[^\S\r\n]*"([^"]*(?:""[^"]*)*)("|$))?([^,\r\n]*)(,|\r\n|\n|\r|$)/y;

/** RFC 4180 records. Blank lines are skipped and unquoted fields trimmed. */
function parseCsv(csv: string): CsvRecord[] {
  const text = csv.replace(/^\uFEFF/, "");
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let unterminated = false;
  FIELD_PATTERN.lastIndex = 0;

  while (true) {
    const match = FIELD_PATTERN.exec(text)!;
    const [, quoted, closingQuote, plain, separator] = match;
    fields.push(
      quoted === undefined
        ? plain.trim()
        : quoted.replaceAll('""', '"') + plain.trimEnd(),
    );
    unterminated ||= quoted !== undefined && closingQuote === "";
    if (separator === ",") continue;

    const isBlankLine = fields.length === 1 && fields[0] === "";
    if (!isBlankLine) records.push({ fields, unterminated });
    if (separator === "") return records;
    fields = [];
    unterminated = false;
  }
}
