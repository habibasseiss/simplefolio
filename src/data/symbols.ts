import type { InstrumentType, ProviderId } from "@/domain/instrument";
import { prisma } from "@/data/prisma";

export interface SymbolInput {
  ticker: string;
  /** Null when unknown; a stored value is then kept. */
  name: string | null;
  exchange: string | null;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
}

export async function saveSymbol(input: SymbolInput): Promise<void> {
  await prisma.symbol.upsert({
    where: { ticker: input.ticker },
    create: input,
    update: {
      instrumentType: input.instrumentType,
      instrumentProvider: input.instrumentProvider,
      name: input.name ?? undefined,
      exchange: input.exchange ?? undefined,
    },
  });
}

export function findSymbol(ticker: string) {
  return prisma.symbol.findUnique({ where: { ticker } });
}

/** Display names by ticker. Unknown tickers are absent. */
export async function findSymbolNames(
  tickers: readonly string[],
): Promise<Map<string, string | null>> {
  if (tickers.length === 0) return new Map();
  const rows = await prisma.symbol.findMany({
    where: { ticker: { in: [...tickers] } },
    select: { ticker: true, name: true },
  });
  return new Map(rows.map((row) => [row.ticker, row.name]));
}

/** Tickers whose foreign withholding tax can be recovered abroad. */
export async function findRefundableSymbols(): Promise<Set<string>> {
  const rows = await prisma.symbol.findMany({
    where: { withholdingRefundable: true },
    select: { ticker: true },
  });
  return new Set(rows.map(({ ticker }) => ticker));
}

/** The symbol may not be registered yet, since that is best effort. */
export async function saveWithholdingRefundable(
  ticker: string,
  withholdingRefundable: boolean,
): Promise<void> {
  await prisma.symbol.upsert({
    where: { ticker },
    create: { ticker, withholdingRefundable },
    update: { withholdingRefundable },
  });
}
