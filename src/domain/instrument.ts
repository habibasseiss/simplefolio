export const INSTRUMENT_TYPES = ["EQUITY", "BOND"] as const;
export type InstrumentType = (typeof INSTRUMENT_TYPES)[number];

/** Values of the `instrumentProvider` columns. */
export const PROVIDER_IDS = ["YAHOO", "TESOURO"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface Instrument {
  symbol: string;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
}
