import { addDays, toIsoDate } from "@/domain/dates";
import type { PricePoint } from "@/domain/portfolio/types";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import type { PriceProvider } from "../types";
import {
  fetchTesouroBonds,
  getTesouroFreshness,
  type TesouroBond,
} from "./client";

const PAGE_SIZE = 500;

async function fetchPrices(ticker: string, from: Date): Promise<PricePoint[]> {
  const quotes: TesouroBond[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const response = await fetchTesouroBonds({
      title: tickerToBondName(ticker),
      type: "compra",
      history: true,
      fromDate: toIsoDate(from),
      limit: PAGE_SIZE,
      page,
    });
    quotes.push(...response.data);
    totalPages = response.meta.totalPages;
    page++;
  } while (page <= totalPages);

  return toWeeklyPrices(quotes);
}

/** Keeps the first quote of each week, dated on that week's Monday. */
export function toWeeklyPrices(
  quotes: readonly Pick<TesouroBond, "baseDate" | "puCompra">[],
): PricePoint[] {
  const closeByMonday = new Map<string, number>();

  for (const { baseDate, puCompra } of [...quotes].sort((a, b) =>
    a.baseDate.localeCompare(b.baseDate),
  )) {
    if (puCompra <= 0) continue;
    const date = new Date(`${baseDate}T00:00:00Z`);
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;
    const monday = toIsoDate(addDays(date, -daysSinceMonday));
    if (!closeByMonday.has(monday)) closeByMonday.set(monday, puCompra);
  }

  return [...closeByMonday].map(([monday, close]) => ({
    date: new Date(`${monday}T00:00:00Z`),
    close,
    currency: "BRL",
  }));
}

async function getFreshnessWarning(): Promise<string | null> {
  const status = await getTesouroFreshness();
  if (status.warning) {
    return status.warning;
  }
  if (status.status === "stale") {
    return (
      status.staleReason ??
      `Tesouro Direto data is stale (latest quote date: ${status.latestBaseDate}).`
    );
  }
  return null;
}

export const tesouroPrices: PriceProvider = {
  id: "TESOURO",
  label: "Tesouro Direto",
  fetchPrices,
  getFreshnessWarning,
};
