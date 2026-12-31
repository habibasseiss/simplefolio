/**
 * Reads Tesouro Transparente's full price history (`precotaxatesourodireto.csv`)
 * in one pass. The file is large and in no particular order, so only the latest
 * day's quotes and one quote per week of the held bonds are kept.
 */
import { createHash } from "node:crypto";
import { mondayOf, toIsoDate } from "@/domain/dates";
import type { PricePoint } from "@/domain/portfolio/types";
import type { TesouroBondQuote } from "@/domain/tesouro/types";
import { saoPauloToday } from "./freshness";

/** The file itself is wrong, so downloading it again would not help. */
export class TesouroFormatError extends Error {}

export interface HeldBond {
  bondName: string;
  /** Ignore older quotes. */
  from?: Date;
}

export interface TesouroRelease {
  /** The newest quote date in the file */
  latestBaseDate: string;
  /** The quotes of `latestBaseDate` */
  latestBonds: TesouroBondQuote[];
  /** Weekly prices by ticker; a ticker without quotes has an empty list. */
  heldPrices: Map<string, PricePoint[]>;
}

type Quote = Omit<TesouroBondQuote, "id">;
type DailyPrice = Pick<TesouroBondQuote, "baseDate" | "puCompra">;

const HEADER = [
  "tipo titulo",
  "data vencimento",
  "data base",
  "taxa compra manha",
  "taxa venda manha",
  "pu compra manha",
  "pu venda manha",
  "pu base manha",
].join(";");

const utf8 = new TextDecoder("utf-8", { fatal: true });
const latin1 = new TextDecoder("windows-1252");

function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes).trimEnd();
  } catch {
    return latin1.decode(bytes).trimEnd();
  }
}

/** Calls `onLine` for each complete line and returns the bytes left over. */
function splitLines(
  bytes: Uint8Array,
  onLine: (line: string) => void,
): Uint8Array {
  let start = 0;
  for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
    onLine(decode(bytes.subarray(start, end)));
  }
  return bytes.slice(start);
}

/** Throws on a last line without a newline: the download was cut short. */
async function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string, lineNumber: number) => void,
): Promise<void> {
  const reader = stream.getReader();
  let rest: Uint8Array = new Uint8Array(0);
  let lineNumber = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = new Uint8Array(rest.length + value.length);
      bytes.set(rest);
      bytes.set(value, rest.length);
      rest = splitLines(bytes, (line) => {
        lineNumber++;
        if (line) onLine(line, lineNumber);
      });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (decode(rest)) throw new Error("Tesouro CSV is truncated");
}

/** `parsed` remembers the file's dates, which repeat on most rows. */
function parseDate(value: string, parsed: Map<string, string>): string {
  const known = parsed.get(value);
  if (known) return known;
  const [, day, month, year] = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value) ?? [];
  const iso = `${year}-${month}-${day}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || toIsoDate(date) !== iso) {
    throw new Error("invalid date");
  }
  parsed.set(value, iso);
  return iso;
}

/** A Brazilian number such as "14.123,45". */
function parseNumber(value: string): number {
  if (!/^-?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/.test(value)) {
    throw new Error("invalid number");
  }
  return Number(value.replaceAll(".", "").replace(",", "."));
}

function parsePrice(value: string): number {
  const price = parseNumber(value);
  if (price < 0) throw new Error("negative price");
  return price;
}

function parseQuote(
  line: string,
  dates: Map<string, string>,
  today: string,
): Quote {
  const fields = line.split(";").map((field) => field.trim());
  const [name, maturity, base, taxaCompra, taxaVenda, compra, venda, puBase] =
    fields;
  if (fields.length !== 8 || !name) throw new Error("invalid columns");
  const maturityDate = parseDate(maturity ?? "", dates);
  const baseDate = parseDate(base ?? "", dates);
  if (baseDate > today) throw new Error("quote date in the future");
  return {
    title: `${name} ${maturityDate.slice(0, 4)}`,
    maturityDate,
    baseDate,
    taxaCompra: parseNumber(taxaCompra ?? ""),
    puCompra: parsePrice(compra ?? ""),
    puBase: parsePrice(puBase ?? ""),
    taxaVenda: taxaVenda ? parseNumber(taxaVenda) : null,
    puVenda: venda ? parsePrice(venda) : null,
  };
}

function checkHeader(line: string): void {
  const header = line
    .normalize("NFD")
    .replace(/[\u0300-\u036f"]/g, "")
    .toLowerCase();
  if (header !== HEADER) {
    throw new TesouroFormatError("Unexpected Tesouro CSV header");
  }
}

/** The ID the previous API gave a bond. */
function bondId(title: string, maturityDate: string): string {
  return createHash("md5")
    .update(`${title}|${maturityDate}`)
    .digest("hex")
    .slice(0, 12);
}

/** Keeps the first quote of each week, dated on that week's Monday. */
export function toWeeklyPrices(quotes: readonly DailyPrice[]): PricePoint[] {
  const closeByMonday = new Map<string, number>();
  for (const { baseDate, puCompra } of [...quotes].sort((a, b) =>
    a.baseDate.localeCompare(b.baseDate),
  )) {
    if (puCompra <= 0) continue;
    const monday = mondayOf(baseDate);
    if (!closeByMonday.has(monday)) closeByMonday.set(monday, puCompra);
  }
  return [...closeByMonday].map(([monday, close]) => ({
    date: new Date(`${monday}T00:00:00Z`),
    close,
    currency: "BRL",
  }));
}

/** Collects each held bond's first priced quote of every week. */
function weeklyCollector(held: ReadonlyMap<string, HeldBond>) {
  const byTitle = new Map(
    [...held].map(([ticker, { bondName, from }]) => [
      bondName.toLowerCase(),
      {
        ticker,
        from: from ? toIsoDate(from) : "",
        weeks: new Map<string, DailyPrice>(),
      },
    ]),
  );
  return {
    add({ title, baseDate, puCompra }: Quote): void {
      const bond = byTitle.get(title.toLowerCase());
      if (!bond || baseDate < bond.from || puCompra <= 0) return;
      const monday = mondayOf(baseDate);
      const first = bond.weeks.get(monday);
      if (!first || baseDate < first.baseDate) {
        bond.weeks.set(monday, { baseDate, puCompra });
      }
    },
    prices: (): Map<string, PricePoint[]> =>
      new Map(
        [...byTitle.values()].map(({ ticker, weeks }) => [
          ticker,
          toWeeklyPrices([...weeks.values()]),
        ]),
      ),
  };
}

/** Throws on anything unexpected, rather than returning part of the file. */
export async function parseTesouroCsv(
  stream: ReadableStream<Uint8Array>,
  held: ReadonlyMap<string, HeldBond> = new Map(),
): Promise<TesouroRelease> {
  const weekly = weeklyCollector(held);
  const latest = new Map<string, Quote>();
  let latestBaseDate = "";
  let hasHeader = false;
  const dates = new Map<string, string>();
  const today = saoPauloToday();

  await readLines(stream, (line, lineNumber) => {
    if (!hasHeader) {
      checkHeader(line);
      hasHeader = true;
      return;
    }
    let quote: Quote;
    try {
      quote = parseQuote(line, dates, today);
    } catch (cause) {
      throw new TesouroFormatError(`Invalid Tesouro CSV line ${lineNumber}`, {
        cause,
      });
    }
    weekly.add(quote);
    if (quote.baseDate < latestBaseDate) return;
    if (quote.baseDate > latestBaseDate) {
      latestBaseDate = quote.baseDate;
      latest.clear();
    }
    const key = `${quote.title}|${quote.maturityDate}`;
    if (latest.has(key)) {
      throw new TesouroFormatError(`Duplicate Tesouro CSV line ${lineNumber}`);
    }
    latest.set(key, quote);
  });

  if (latest.size === 0) {
    throw new TesouroFormatError("Tesouro CSV has no quotes");
  }
  return {
    latestBaseDate,
    latestBonds: [...latest.values()].map((quote) => ({
      id: bondId(quote.title, quote.maturityDate),
      ...quote,
    })),
    heldPrices: weekly.prices(),
  };
}
