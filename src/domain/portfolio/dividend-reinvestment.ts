/** Checks the reinvestment of dividends that were recorded by hand. */
import { addDays, toIsoDate } from "@/domain/dates";
import { defined } from "../required";
import type { ResolvedClaim } from "./dividend-identity";
import {
  isDripBuy,
  isReinvesting,
  namedExDate,
  REINVESTMENT_TOLERANCE,
  sortByDate,
  sumShares,
  valueOf,
} from "./dividend-ledger";
import { openDividends } from "./dividend-open";
import type { DividendLedgerEntry, MissingReinvestment } from "./dividend-types";
import { ZERO_POSITION_EPSILON } from "./position";

/** An unnamed flagged DRIP can settle this long after its ex-date. */
const MAX_SETTLEMENT_DAYS = 45;
/** A buy this close to a dividend, and of a similar value, may be its DRIP. */
const NEARBY_BUY_DAYS = 7;
/** In a dividend's notes: no reinvestment buy is to be expected for it. */
export const NO_DRIP_MARKER = "[no-drip]";

export interface ReinvestmentCheckInput {
  transactions: readonly DividendLedgerEntry[];
  claimedByIndex: ReadonlyMap<number, ResolvedClaim>;
  /** Every ex-date of the feed, oldest first. */
  exDates: readonly Date[];
  /** How many payouts the feed lists on each of `exDates`. */
  payoutCounts: readonly number[];
  /** Index in `exDates` of the payout to check; a later one must exist. */
  payout: number;
  nraTax: number | null;
}

export interface ReinvestmentCheck {
  missing?: MissingReinvestment;
  cashOnly?: boolean;
  /** Flagged buys attributed to these dividends. */
  drips: DividendLedgerEntry[];
}

/** Dividends of the payout whose interval starts at `exDate`. */
function findRecordedDividends(
  { transactions, claimedByIndex }: ReinvestmentCheckInput,
  exDate: Date,
  nextExDate: Date | undefined,
) {
  const isoDate = toIsoDate(exDate);
  const rows: DividendLedgerEntry[] = [];
  const otherDates = new Set<string>();
  let hasUnclaimed = false;
  transactions.forEach((tx, idx) => {
    if (tx.type !== "DIVIDEND") return;
    // An imported dividend belongs to its claim's ex-date, even if re-dated.
    const claimed = claimedByIndex.get(idx)?.exDate;
    const belongs = claimed
      ? toIsoDate(claimed) === isoDate
      : tx.date >= exDate && (!nextExDate || tx.date < nextExDate);
    if (belongs) {
      rows.push(tx);
      hasUnclaimed ||= !claimedByIndex.has(idx);
    } else {
      otherDates.add(toIsoDate(tx.date));
    }
  });
  const dates = new Set(rows.map((tx) => toIsoDate(tx.date)));
  return { rows: sortByDate(rows), dates, otherDates, hasUnclaimed };
}

type Recorded = ReturnType<typeof findRecordedDividends>;

/**
 * The net value of each dividend, then what a broker or an incomplete entry
 * could give instead: the configured tax, or the whole dividend reinvested.
 */
function buyTargets(
  rows: readonly DividendLedgerEntry[],
  reinvestedPart: number,
  nraTax: number | null,
) {
  return rows
    .filter((tx) => !tx.notes?.toLowerCase().includes(NO_DRIP_MARKER))
    .map((tx) => {
      const gross = tx.quantity * (tx.unitPrice ?? 0);
      return [tx.nraTax ?? 0, tx.nraTax || (nraTax ?? 0)].flatMap((tax) =>
        [reinvestedPart, 1].map((part) => ({
          date: tx.date,
          value: gross * (1 - tax) * part,
        })),
      );
    })
    .filter((targets) => defined(targets[0]).value > REINVESTMENT_TOLERANCE);
}

/** Buys flagged as this payout's reinvestment, the most certain first. */
function flaggedBuys(
  buys: readonly DividendLedgerEntry[],
  { dates, otherDates }: Recorded,
  isoDate: string,
  isInInterval: (tx: DividendLedgerEntry) => boolean,
  exDate: Date,
) {
  const rank = (tx: DividendLedgerEntry) =>
    namedExDate(tx) ? 0 : dates.has(toIsoDate(tx.date)) ? 1 : 2;
  return buys
    .filter((tx) => {
      const named = namedExDate(tx);
      if (named) return named === isoDate;
      if (!tx.isDrip || tx.date < exDate) return false;
      const date = toIsoDate(tx.date);
      return dates.has(date) || (isInInterval(tx) && !otherDates.has(date));
    })
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * Matches recorded dividends with the buys that are theirs: those naming the
 * ex-date, and unnamed ones on a dividend's date or inside the interval. Null
 * when the position does not reinvest.
 */
function matchOwnBuys(
  { transactions, nraTax }: ReinvestmentCheckInput,
  recordedHere: Recorded,
  exDate: Date,
  nextExDate: Date | undefined,
) {
  const heldBefore = transactions.filter((tx) => tx.date < exDate);
  const shares = sumShares(heldBefore);
  const reinvesting = Math.min(
    shares,
    sumShares(heldBefore.filter(isReinvesting)),
  );
  if (reinvesting < ZERO_POSITION_EPSILON) return null;

  const open = openDividends(
    buyTargets(recordedHere.rows, reinvesting / shares, nraTax),
  );
  const recorded = open.size();
  const isInInterval = (tx: DividendLedgerEntry) =>
    tx.date >= exDate && (!nextExDate || tx.date < nextExDate);
  const buys = sortByDate(transactions).filter((tx) => tx.type === "BUY");

  // A flagged buy is a reinvestment whatever its value: whole shares leave
  // cash over, and brokers round shares. Each one covers one dividend.
  const used: DividendLedgerEntry[] = [];
  const isoDate = toIsoDate(exDate);
  for (const buy of flaggedBuys(buys, recordedHere, isoDate, isInInterval, exDate)) {
    if (open.isEmpty()) break;
    used.push(buy);
    open.take(buy);
  }

  // The transaction form cannot flag a DRIP, so a plain buy counts when its
  // value is that of one dividend, or of everything still missing.
  const unmatched: DividendLedgerEntry[] = [];
  for (const buy of buys) {
    if (buy.isDrip || namedExDate(buy) || buy.date < exDate) continue;
    if (isInInterval(buy) && open.takeMatching(buy)) used.push(buy);
    else unmatched.push(buy);
  }
  return { open, used, unmatched, recorded };
}

type OwnBuys = NonNullable<ReturnType<typeof matchOwnBuys>>;

/** An unnamed flagged buy settled after the next ex-date, on a free day. */
function isLateDrip(
  buy: DividendLedgerEntry,
  input: ReinvestmentCheckInput,
  recorded: Recorded,
  exDays: ReadonlySet<string>,
) {
  if (!isDripBuy(buy) || namedExDate(buy)) return false;
  const exDate = defined(input.exDates[input.payout]);
  const nextExDate = defined(input.exDates[input.payout + 1], "a later ex-date");
  const date = toIsoDate(buy.date);
  return !(
    buy.date <= nextExDate ||
    buy.date > addDays(exDate, MAX_SETTLEMENT_DAYS) ||
    exDays.has(date) ||
    recorded.otherDates.has(date) ||
    recorded.dates.has(date)
  );
}

/**
 * A flagged buy without a note can settle after a later ex-date. It is taken
 * only if that date's payouts are all recorded and do not need it. Returns the
 * first buy whose owner cannot be told.
 */
function takeLateDrips(
  input: ReinvestmentCheckInput,
  recordedHere: Recorded,
  { open, used }: OwnBuys,
): MissingReinvestment["laterBuy"] {
  const { transactions, exDates, payoutCounts } = input;
  const exDays = new Set(exDates.map(toIsoDate));
  let laterBuy: MissingReinvestment["laterBuy"];
  for (const buy of sortByDate(transactions)) {
    if (open.isEmpty()) break;
    if (!isLateDrip(buy, input, recordedHere, exDays)) continue;
    const later = exDates.findLastIndex((other) => other <= buy.date);
    const laterExDate = defined(exDates[later]);
    const laterRecorded = findRecordedDividends(input, laterExDate, exDates[later + 1]);
    if (laterRecorded.rows.length < defined(payoutCounts[later])) {
      laterBuy ??= { date: buy.date, exDate: laterExDate };
      continue;
    }
    const laterOwn = matchOwnBuys(input, laterRecorded, laterExDate, exDates[later + 1]);
    if (laterOwn?.used.includes(buy)) continue;
    open.take(buy);
    used.push(buy);
  }
  return laterBuy;
}

/** A buy near an open dividend and roughly of its value. */
function findCandidate({ open, unmatched }: OwnBuys) {
  return sortByDate(unmatched).find((buy) =>
    open.targets().some(
      ({ date, value }) =>
        Math.abs(buy.date.getTime() - date.getTime()) <=
          addDays(date, NEARBY_BUY_DAYS).getTime() - date.getTime() &&
        Math.abs(valueOf(buy) - value) <= value / 2,
    ),
  );
}

/** What is left open once every buy that could be theirs was taken. */
function describeOpenDividends(
  exDate: Date,
  own: OwnBuys,
  laterBuy: MissingReinvestment["laterBuy"],
): ReinvestmentCheck {
  const { open, used, recorded } = own;
  const candidate = findCandidate(own);
  const covered = recorded - open.size();
  if (covered === 0 && !candidate && !laterBuy) {
    return { cashOnly: true, drips: used };
  }
  return {
    drips: used,
    missing: {
      exDate,
      recorded,
      covered,
      expected: defined(open.targets()[0]).value,
      ...(laterBuy && { laterBuy }),
      ...(candidate && {
        candidate: { date: candidate.date, value: valueOf(candidate) },
      }),
    },
  };
}

/**
 * Checks that dividends recorded by hand for one ex-date have their
 * reinvestment. No buy at all reads as cash; buys for only some of them, or a
 * nearby buy of another value, mean the ledger is half recorded. A flagged buy
 * after a later ex-date with fewer dividends than the feed lists could belong
 * to either payout. A single payout is only checked while it is the latest
 * recorded one.
 */
export function checkReinvestment(
  input: ReinvestmentCheckInput,
): ReinvestmentCheck {
  const { transactions, exDates, payout } = input;
  const exDate = defined(exDates[payout]);
  const nextExDate = defined(exDates[payout + 1], "a later ex-date");
  const recordedHere = findRecordedDividends(input, exDate, nextExDate);
  if (!recordedHere.hasUnclaimed) return { drips: [] };
  const isSuperseded =
    input.payoutCounts[payout] === 1 &&
    transactions.some((tx) => tx.type === "DIVIDEND" && tx.date >= nextExDate);
  if (isSuperseded) return { drips: [] };

  // Own buys first, so that the order of the rows cannot change the owner.
  const own = matchOwnBuys(input, recordedHere, exDate, nextExDate);
  if (!own || own.recorded === 0) return { drips: [] };
  const laterBuy = takeLateDrips(input, recordedHere, own);
  if (own.open.isEmpty()) return { drips: own.used };
  return describeOpenDividends(exDate, own, laterBuy);
}
