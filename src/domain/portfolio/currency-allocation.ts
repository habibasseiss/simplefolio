import type { RateOf } from "@/domain/money";
import type { Holding } from "./holdings";
import { buildPositions } from "./position";
import type { LedgerEntry } from "./types";

/** Market value grouped by the currency of the account holding each share. */
export function currencyAllocation(
  entries: readonly LedgerEntry[],
  holdings: readonly Pick<Holding, "symbol" | "price">[],
  rateOf: RateOf,
) {
  const prices = new Map(holdings.map(({ symbol, price }) => [symbol, price]));
  const groups = Map.groupBy(entries, (tx) => tx.account.currency);
  const amounts: { currency: string; value: number }[] = [];

  for (const [currency, transactions] of groups) {
    let value = 0;
    for (const [symbol, { shares }] of buildPositions(transactions, rateOf)) {
      const price = prices.get(symbol);
      if (price == null) continue;
      // An uncovered sale in one currency cannot be allocated to another.
      if (shares < 0) return null;
      value += shares * price;
    }
    if (value > 0) amounts.push({ currency, value });
  }
  return amounts.sort((a, b) => b.value - a.value);
}
