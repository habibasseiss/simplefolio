/** Whether the stored Tesouro Direto quotes are as new as they should be. */
import { addDays, toIsoDate } from "@/domain/dates";

export type TesouroFreshness =
  | { status: "current"; latestDate: string }
  | { status: "stale"; latestDate: string; reason: string }
  | { status: "unavailable"; reason: string };

/**
 * A day's quotes are published on the next business morning, by this hour in
 * Brasília.
 */
const CUTOFF_HOUR_BRT = 12;

const saoPaulo = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

function saoPauloParts(now: Date): Record<string, string> {
  return Object.fromEntries(
    saoPaulo.formatToParts(now).map(({ type, value }) => [type, value]),
  );
}

/** Today's date in Brasília, as `YYYY-MM-DD`. */
export function saoPauloToday(now: Date = new Date()): string {
  const { year, month, day } = saoPauloParts(now);
  return `${year}-${month}-${day}`;
}

/** The year's last weekday, on which nothing is published. */
function lastWeekdayOfYear(year: number): string {
  let date = new Date(Date.UTC(year, 11, 31));
  while (date.getUTCDay() % 6 === 0) date = addDays(date, -1);
  return toIsoDate(date);
}

function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  return new Date(Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1));
}

/** Weekends and Brazil's bank holidays have no quotes or publication. */
function isBusinessDay(date: Date): boolean {
  const year = date.getUTCFullYear();
  const holidays = ["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "12-24", "12-25"];
  if (year >= 2024) holidays.push("11-20");
  const easter = easterSunday(year);
  // Carnival Monday and Tuesday, Good Friday and Corpus Christi.
  const movable = [-48, -47, -2, 60].map((days) => toIsoDate(addDays(easter, days)));
  const iso = toIsoDate(date);
  return (
    date.getUTCDay() % 6 !== 0 &&
    !holidays.includes(iso.slice(5)) &&
    !movable.includes(iso) &&
    iso !== lastWeekdayOfYear(year)
  );
}

function previousBusinessDay(date: Date): Date {
  let previous = addDays(date, -1);
  while (!isBusinessDay(previous)) previous = addDays(previous, -1);
  return previous;
}

/** The quote date of the latest publication that should be out by `now`. */
function expectedDate(now: Date): string {
  const today = new Date(`${saoPauloToday(now)}T00:00:00Z`);
  const isOut =
    isBusinessDay(today) && Number(saoPauloParts(now).hour) >= CUTOFF_HOUR_BRT;
  const publication = isOut ? today : previousBusinessDay(today);
  return toIsoDate(previousBusinessDay(publication));
}

/** `latestDate` is the newest stored quote date, or null when there is none. */
export function getTesouroFreshness(
  latestDate: string | null,
  now: Date = new Date(),
): TesouroFreshness {
  if (!latestDate) {
    return {
      status: "unavailable",
      reason: "No Tesouro Direto quotes are stored yet. Sync bond prices first.",
    };
  }
  const expected = expectedDate(now);
  if (latestDate >= expected) return { status: "current", latestDate };
  return {
    status: "stale",
    latestDate,
    reason: `Tesouro Direto data is stale (latest quote date: ${latestDate}; expected at least ${expected}).`,
  };
}
