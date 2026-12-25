import { addDays } from "@/domain/dates";

/** US trades settle one business day after this date's trades, not two. */
const US_ONE_DAY_SETTLEMENT = new Date("2024-05-28");

/**
 * Estimated day on which the money of a sale arrives. Of all holidays, only
 * January 1 is considered: the estimate decides which tax year a sale of late
 * December belongs to, and no other holiday changes that.
 */
export function estimateSettlementDate(symbol: string, tradeDate: Date): Date {
  // Yahoo adds a suffix such as `.L` to symbols of markets outside the US.
  const isUsMarket = !symbol.includes(".");
  let businessDays = isUsMarket && tradeDate >= US_ONE_DAY_SETTLEMENT ? 1 : 2;

  let date = tradeDate;
  while (businessDays > 0) {
    date = addDays(date, 1);
    if (isBusinessDay(date)) businessDays--;
  }
  return date;
}

function isBusinessDay(date: Date): boolean {
  const isWeekend = date.getUTCDay() % 6 === 0;
  const isNewYear = date.getUTCMonth() === 0 && date.getUTCDate() === 1;
  return !isWeekend && !isNewYear;
}
