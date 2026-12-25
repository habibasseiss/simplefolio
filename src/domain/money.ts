/**
 * Exchanges quote some instruments in a minor unit (London prices are in
 * pence). Yahoo marks these with codes that are not ISO 4217.
 */
const MINOR_UNITS: Record<string, { currency: string; perMajor: number }> = {
  GBp: { currency: "GBP", perMajor: 100 },
  GBX: { currency: "GBP", perMajor: 100 },
  ZAc: { currency: "ZAR", perMajor: 100 },
  ILA: { currency: "ILS", perMajor: 100 },
};

/** Resolves a quote currency to its ISO code and the factor that converts to it. */
export function toMajorUnit(currency: string): {
  currency: string;
  factor: number;
} {
  const minor = MINOR_UNITS[currency];
  return minor
    ? { currency: minor.currency, factor: 1 / minor.perMajor }
    : { currency, factor: 1 };
}

/** Multiplier that converts an amount in `currency` to the target currency. */
export type RateOf = (currency: string) => number;
