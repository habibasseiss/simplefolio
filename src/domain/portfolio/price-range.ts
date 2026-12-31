import { addDays } from "@/domain/dates";

/** The latest weekly price may have been stored before its week ended. */
const REFETCH_DAYS = 7;
/** Weekly prices can start this long after the first trade without a gap. */
const START_TOLERANCE_DAYS = 10;

interface StoredRange {
  earliestDate: Date;
  latestDate: Date;
  needsReload: boolean;
}

/** Whether the stored prices are usable back to the first trade. */
export function coversHistory(
  firstTradeDate: Date,
  stored: StoredRange | undefined,
): stored is StoredRange {
  // A trade entered later with an earlier date needs the older prices too.
  return (
    stored !== undefined &&
    !stored.needsReload &&
    stored.earliestDate <= addDays(firstTradeDate, START_TOLERANCE_DAYS)
  );
}

/** The date from which an instrument's prices still have to be downloaded. */
export function priceFetchStart(
  firstTradeDate: Date,
  stored?: StoredRange,
): Date {
  return coversHistory(firstTradeDate, stored)
    ? addDays(stored.latestDate, -REFETCH_DAYS)
    : firstTradeDate;
}
