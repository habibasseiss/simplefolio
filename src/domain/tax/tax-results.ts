/** Each asset's taxable result, and how a year's results settle. */
import type { AssetTaxResult } from "./tax-types";

const TAX_RATE = 0.15;
/** When Lei 14.754/2023 took effect; earlier years had monthly rules. */
export const FIRST_ANNUAL_TAX_YEAR = 2024;

/** What one asset earned in one year, in BRL. */
export interface AssetIncome {
  salesGain: number;
  dividends: number;
  foreignTax: number;
}

export function toAssetResult(
  symbol: string,
  { salesGain, dividends, foreignTax }: AssetIncome,
  year: number,
  isWithholdingRefundable: boolean,
): AssetTaxResult {
  const income = salesGain + dividends;
  const tax = Math.max(income, 0) * TAX_RATE;
  const credit = isWithholdingRefundable ? 0 : Math.min(foreignTax, tax);
  const isTaxed = year >= FIRST_ANNUAL_TAX_YEAR;
  // The part of the income whose tax the credit already pays leaves the base.
  const result =
    income > 0 && credit === tax ? 0 : income - credit / TAX_RATE;
  return {
    symbol,
    salesGainBrl: salesGain,
    dividendsBrl: dividends,
    incomeBrl: income,
    foreignTaxBrl: foreignTax,
    isWithholdingRefundable,
    taxBrl: isTaxed ? tax : null,
    foreignTaxCreditBrl: isTaxed ? credit : null,
    resultBrl: isTaxed ? result : null,
  };
}

/** Results of all assets offset each other, and then earlier losses apply. */
export function settleYear(
  results: readonly AssetTaxResult[],
  previousLosses: number,
) {
  const result = sumOf(results, (asset) => asset.resultBrl);
  const balance = result - previousLosses;
  return {
    result,
    taxable: Math.max(balance, 0),
    lossCarriedForward: Math.max(-balance, 0),
  };
}

export function taxTotals(
  baseYear: number,
  results: readonly AssetTaxResult[],
  previousLosses: number,
) {
  if (baseYear < FIRST_ANNUAL_TAX_YEAR) {
    return {
      foreignTaxCreditBrl: null,
      resultBrl: null,
      previousLossesBrl: null,
      taxableBrl: null,
      taxOwedBrl: null,
      lossCarriedForwardBrl: null,
    };
  }
  const { result, taxable, lossCarriedForward } = settleYear(
    results,
    previousLosses,
  );
  return {
    foreignTaxCreditBrl: sumOf(results, (asset) => asset.foreignTaxCreditBrl),
    resultBrl: result,
    previousLossesBrl: previousLosses,
    taxableBrl: taxable,
    taxOwedBrl: taxable * TAX_RATE,
    lossCarriedForwardBrl: lossCarriedForward,
  };
}

export function bySymbol(a: { symbol: string }, b: { symbol: string }): number {
  return a.symbol.localeCompare(b.symbol);
}

export function sumOf<T>(
  items: readonly T[],
  pick: (item: T) => number | null,
): number {
  return items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
}
