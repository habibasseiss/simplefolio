import { addDays, toIsoDate } from "@/domain/dates";

/** US trades settle one business day after this date's trades, not two. */
const US_ONE_DAY_SETTLEMENT = new Date("2024-05-28");

const [SUNDAY, MONDAY, THURSDAY, SATURDAY] = [0, 1, 4, 6];

/**
 * Estimated day on which the money of a sale arrives. It decides the tax year
 * and the exchange rate of the sale. The US calendar is complete, apart from
 * unscheduled closures; others only have the holidays most markets share.
 */
export function estimateSettlementDate(symbol: string, tradeDate: Date): Date {
  // Yahoo adds a suffix such as `.L` to symbols of markets outside the US.
  const isUsMarket = !symbol.includes(".");
  const isHoliday = isUsMarket ? isUsHoliday : isCommonHoliday;
  let businessDays = isUsMarket && tradeDate >= US_ONE_DAY_SETTLEMENT ? 1 : 2;

  let date = tradeDate;
  while (businessDays > 0) {
    date = addDays(date, 1);
    if (!isWeekend(date) && !isHoliday(date)) businessDays--;
  }
  return date;
}

/** Days on which US exchanges or banks close: trades settle on neither. */
function isUsHoliday(date: Date): boolean {
  const weekday = date.getUTCDay();
  const monthDay = toIsoDate(date).slice(5);
  const isObserved = (holiday: string) =>
    monthDay === holiday ||
    (weekday === MONDAY &&
      toIsoDate(addDays(date, -1)).slice(5) === holiday);
  // Exchanges also close on the Friday before these holidays.
  const isObservedEarly = (holiday: string) =>
    addDays(date, 1).getUTCDay() === SATURDAY &&
    toIsoDate(addDays(date, 1)).slice(5) === holiday;

  return (
    ["01-01", "06-19", "07-04", "11-11", "12-25"].some(isObserved) ||
    ["06-19", "07-04", "12-25"].some(isObservedEarly) ||
    isNthWeekday(date, 1, MONDAY, 3) || // Martin Luther King Day
    isNthWeekday(date, 2, MONDAY, 3) || // Presidents' Day
    isGoodFriday(date) ||
    (isWeekdayOf(date, 5, MONDAY) && addDays(date, 7).getUTCMonth() === 5) || // Memorial Day
    isNthWeekday(date, 9, MONDAY, 1) || // Labor Day
    isNthWeekday(date, 10, MONDAY, 2) || // Columbus Day
    isNthWeekday(date, 11, THURSDAY, 4) // Thanksgiving
  );
}

function isCommonHoliday(date: Date): boolean {
  const monthDay = toIsoDate(date).slice(5);
  return (
    ["01-01", "12-25", "12-26"].includes(monthDay) ||
    isGoodFriday(date) ||
    isGoodFriday(addDays(date, -3)) // Easter Monday
  );
}

function isWeekend(date: Date): boolean {
  return [SATURDAY, SUNDAY].includes(date.getUTCDay());
}

/** `month` counts from 1. */
function isWeekdayOf(date: Date, month: number, weekday: number): boolean {
  return date.getUTCMonth() === month - 1 && date.getUTCDay() === weekday;
}

function isNthWeekday(
  date: Date,
  month: number,
  weekday: number,
  nth: number,
): boolean {
  return (
    isWeekdayOf(date, month, weekday) &&
    Math.ceil(date.getUTCDate() / 7) === nth
  );
}

function isGoodFriday(date: Date): boolean {
  const easter = easterSunday(date.getUTCFullYear());
  return toIsoDate(addDays(easter, -2)) === toIsoDate(date);
}

/** Anonymous Gregorian algorithm (Meeus/Jones/Butcher). */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - d + 15) % 30;
  const k =
    (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * k) / 451);
  const n = h + k - 7 * m + 114;
  return new Date(Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1));
}
