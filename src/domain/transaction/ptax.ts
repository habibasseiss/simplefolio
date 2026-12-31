export interface PtaxRate {
  buy: number;
  sell: number;
}

/** Covers weekends and the longest Brazilian bank holidays. */
export const PTAX_LOOKBACK_DAYS = 7;

/** One request per date, so a long backfill is spread over several runs. */
export const PTAX_MAX_DATES_PER_RUN = 20;

/**
 * Some requested dates were not answered. `rates` holds what was fetched, keyed
 * like a complete answer. A date in `unresolved` must not take an earlier rate
 * from it: its own lookup is unknown.
 */
export class PtaxFetchError extends Error {
  constructor(
    message: string,
    readonly rates: Map<string, PtaxRate>,
    readonly unresolved: ReadonlySet<string>,
    /** Status of the reported failure, when the provider answered with one. */
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "PtaxFetchError";
  }
}
