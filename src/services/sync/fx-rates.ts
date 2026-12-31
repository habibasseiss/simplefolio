/** Keeps today's display exchange rates in D1, for page views to read. */
import { findAccounts } from "@/data/accounts";
import { saveUsdRates } from "@/data/fx-rates";
import { findPriceCurrencies } from "@/data/prices";
import { toMajorUnit } from "@/domain/money";
import { fetchUsdRate } from "@/integrations/yahoo";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getDisplayCurrencies } from "@/lib/display-currencies";
import { logSyncError } from "./report";

const MAX_PARALLEL_CURRENCIES = 4;

/**
 * Stores the US dollar spot rate of every currency the portfolio uses or can be
 * shown in. Returns a warning for each rate that could not be fetched.
 */
export async function syncUsdRates(userId: string): Promise<string[]> {
  const [accounts, priceCurrencies] = await Promise.all([
    findAccounts(userId),
    findPriceCurrencies(),
  ]);
  const currencies = new Set(
    [
      ...accounts.map(({ currency }) => currency),
      ...priceCurrencies,
      ...getDisplayCurrencies(),
    ].map((currency) => toMajorUnit(currency).currency),
  );
  currencies.delete("USD");

  const rates = new Map<string, number>();
  const warnings: string[] = [];
  await mapWithConcurrency(
    [...currencies],
    MAX_PARALLEL_CURRENCIES,
    async (currency) => {
      try {
        rates.set(currency, await fetchUsdRate(currency));
      } catch (error) {
        logSyncError("sync.fx.fetch_failed", error, { currency });
        warnings.push(`no current exchange rate for ${currency}`);
      }
    },
  );
  await saveUsdRates(rates, new Date());
  return warnings;
}
