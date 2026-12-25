import { unstable_cache } from "next/cache";
import { toMajorUnit } from "@/domain/money";
import { fetchUsdRate } from "@/integrations/yahoo";

const ONE_DAY_SECONDS = 86_400;

/** Cached for a day. A failed lookup throws, and errors are never cached. */
function getUsdRate(currency: string): Promise<number> {
  if (currency === "USD") return Promise.resolve(1);
  return unstable_cache(
    () => fetchUsdRate(currency),
    ["usd-rate", currency],
    { revalidate: ONE_DAY_SECONDS, tags: ["global-data-cache"] },
  )();
}

/** Converts amounts into one target currency using today's rates. */
export class CurrencyConverter {
  constructor(
    readonly target: string,
    /** Units of each currency per US dollar */
    private readonly usdRates: ReadonlyMap<string, number>,
  ) {}

  has(currency: string): boolean {
    const major = toMajorUnit(currency).currency;
    return major === this.target || this.usdRates.has(major);
  }

  /** Throws for an unknown currency instead of guessing a rate. */
  readonly rateOf = (currency: string): number => {
    const { currency: major, factor } = toMajorUnit(currency);
    if (major === this.target) return factor;
    const from = this.usdRates.get(major);
    const to = this.usdRates.get(this.target);
    if (from === undefined || to === undefined) {
      throw new Error(`No exchange rate from ${currency} to ${this.target}`);
    }
    return (to / from) * factor;
  };
}

/**
 * Loads the rates needed to convert `currencies` into `target`. If the target's
 * own rate is unavailable, the converter falls back to USD; always read the
 * effective currency from `converter.target`.
 */
export async function loadConverter(
  currencies: readonly string[],
  target: string,
): Promise<CurrencyConverter> {
  const majors = currencies.map((currency) => toMajorUnit(currency).currency);
  const usdRates = new Map<string, number>();

  // Nothing to convert: do not depend on the rate provider at all.
  if (majors.every((currency) => currency === target)) {
    return new CurrencyConverter(target, usdRates);
  }

  await Promise.all(
    [...new Set([...majors, target, "USD"])].map(async (currency) => {
      try {
        usdRates.set(currency, await getUsdRate(currency));
      } catch (error) {
        console.error(`[fx] rate lookup failed for ${currency}:`, error);
      }
    }),
  );

  return new CurrencyConverter(usdRates.has(target) ? target : "USD", usdRates);
}
