/** Calendar-date helpers. Every stored date is midnight UTC. */

export function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function toUtcMidnight(date: Date): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  ));
}

export function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

/** The Monday of an ISO date's week, which weekly prices are dated on. */
export function mondayOf(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  return toIsoDate(addDays(date, -((date.getUTCDay() + 6) % 7)));
}
