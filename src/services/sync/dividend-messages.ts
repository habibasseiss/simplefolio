/** The explanations shown when a payout cannot be imported as is. */
import { toIsoDate } from "@/domain/dates";
import {
  NO_DRIP_MARKER,
  type AmbiguousDividendDate,
  type MissingReinvestment,
} from "@/domain/portfolio/dividends";
import { defined } from "@/domain/required";

export function missingPriceMessage(dates: readonly Date[]): string {
  return `No price to reinvest the dividend of ${firstDate(dates)}. Sync prices first, then try again.`;
}

/** The first date in full, and how many more there are. */
function firstDate(dates: readonly Date[]): string {
  const [first, ...others] = [...new Set(dates.map(toIsoDate))].sort();
  return others.length > 0
    ? `${first} (and ${others.length} more)`
    : defined(first);
}

export function ambiguousPayoutMessage(
  symbol: string,
  dates: readonly AmbiguousDividendDate[],
): string {
  const first = defined(
    [...dates].sort((a, b) => a.exDate.getTime() - b.exDate.getTime())[0],
  );
  return `Ambiguous same-day dividend payouts for ${symbol} on ${firstDate(dates.map((d) => d.exDate))}. Review and record manually. The provider lists ${first.amounts.join(" and ")} per share on ${toIsoDate(first.exDate)}: keep one dividend for each in every account that held shares, editing an imported amount that changed or deleting an extra one with its reinvestment buy.`;
}

export function missingReinvestmentMessage(
  symbol: string,
  missing: readonly MissingReinvestment[],
): string {
  const first = defined(
    [...missing].sort((a, b) => a.exDate.getTime() - b.exDate.getTime())[0],
  );
  const { recorded, covered, expected, candidate, laterBuy } = first;
  const dates = firstDate(missing.map((m) => m.exDate));
  const about = expected.toFixed(2);
  if (laterBuy) {
    return `Only ${covered} of ${recorded} dividends recorded for ${symbol} on ${dates} have a reinvestment buy of their own. The buy of ${toIsoDate(laterBuy.date)} could be for them or for the payout of ${toIsoDate(laterBuy.exDate)}. If it is for them, move it to the date of its dividend. If it is for the later payout, record that dividend on the buy's date. Then sync again.`;
  }
  if (candidate) {
    return `The dividend recorded for ${symbol} on ${dates} has no matching reinvestment buy: about ${about} was expected, and the buy of ${toIsoDate(candidate.date)} is worth ${candidate.value.toFixed(2)}. Do not add another buy for it. If that is the reinvestment, or nothing more needs recording, add ${NO_DRIP_MARKER} to the dividend's notes, otherwise correct the buy, then sync again.`;
  }
  return `Only ${covered} of ${recorded} dividends recorded for ${symbol} on ${dates} have a reinvestment buy (about ${about} expected for the next). Add a buy only for a reinvestment not yet recorded. If there is nothing more to record, add ${NO_DRIP_MARKER} to the other dividend's notes, then sync again.`;
}

export function unreinvestedMessage(symbol: string, dates: readonly Date[]): string {
  return `The dividend recorded for ${symbol} on ${firstDate(dates)} has no reinvestment buy, so later dividends treat it as cash. If it was reinvested, record the buy, delete the later imported dividends with their buys and sync again.`;
}

export function orphanedReinvestmentMessage(
  symbol: string,
  dates: readonly Date[],
): string {
  return `A ${symbol} reinvestment buy on ${firstDate(dates)} has no dividend. Record its dividend on the same date, or delete the buy, then sync again.`;
}

export function deferredMessage(dates: readonly Date[]): string {
  return `Deferred later payout(s) on ${firstDate(dates)} until resolved because DRIP shares affect later share counts.`;
}

export function skippedHistoricalMessage(
  symbol: string,
  dates: readonly Date[],
): string {
  return `Skipped unverified historical dividend(s) for ${symbol} on ${firstDate(dates)} dated on or before an existing manual dividend. Review and record manually if missing.`;
}
