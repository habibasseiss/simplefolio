import { eq, inArray } from "drizzle-orm";
import { chunkForSql } from "@/data/batch";
import { getDb } from "@/data/db";
import { symbols, type SymbolRecord } from "@/data/schema";
import type { InstrumentType, ProviderId } from "@/domain/instrument";

export interface SymbolInput {
  ticker: string;
  /** Null when unknown; a stored value is then kept. */
  name: string | null;
  exchange: string | null;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
}

export async function saveSymbol(input: SymbolInput): Promise<void> {
  const updateSet: {
    instrumentType: InstrumentType;
    instrumentProvider: ProviderId;
    name?: string;
    exchange?: string;
  } = {
    instrumentType: input.instrumentType,
    instrumentProvider: input.instrumentProvider,
  };
  if (input.name !== null) updateSet.name = input.name;
  if (input.exchange !== null) updateSet.exchange = input.exchange;

  await getDb()
    .insert(symbols)
    .values({
      ticker: input.ticker,
      name: input.name,
      exchange: input.exchange,
      instrumentType: input.instrumentType,
      instrumentProvider: input.instrumentProvider,
    })
    .onConflictDoUpdate({
      target: symbols.ticker,
      set: updateSet,
    });
}

export async function findSymbol(ticker: string): Promise<SymbolRecord | null> {
  const [row] = await getDb()
    .select()
    .from(symbols)
    .where(eq(symbols.ticker, ticker))
    .limit(1);
  return row ?? null;
}

/** Display names by ticker. Unknown tickers are absent. */
export async function findSymbolNames(
  tickers: readonly string[],
): Promise<Map<string, string | null>> {
  const uniqueTickers = [...new Set(tickers)];
  if (uniqueTickers.length === 0) return new Map();

  const db = getDb();
  const names = new Map<string, string | null>();
  // Generated SQL: SELECT ticker, name FROM symbols WHERE ticker IN (?, ...)
  // binds 1 parameter per ticker and 0 reserved parameters.
  for (const chunk of chunkForSql(uniqueTickers, 1, 0)) {
    const rows = await db
      .select({ ticker: symbols.ticker, name: symbols.name })
      .from(symbols)
      .where(inArray(symbols.ticker, chunk));
    for (const row of rows) {
      names.set(row.ticker, row.name);
    }
  }
  return names;
}

/** Tickers whose foreign withholding tax can be recovered abroad. */
export async function findRefundableSymbols(): Promise<Set<string>> {
  const rows = await getDb()
    .select({ ticker: symbols.ticker })
    .from(symbols)
    .where(eq(symbols.withholdingRefundable, true));
  return new Set(rows.map(({ ticker }) => ticker));
}

/** The symbol may not be registered yet, since that is best effort. */
export async function saveWithholdingRefundable(
  ticker: string,
  withholdingRefundable: boolean,
): Promise<void> {
  await getDb()
    .insert(symbols)
    .values({ ticker, withholdingRefundable })
    .onConflictDoUpdate({
      target: symbols.ticker,
      set: { withholdingRefundable },
    });
}
