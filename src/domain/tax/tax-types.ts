import type { TransactionType } from "@/domain/transaction/transaction.types";

export interface AssetSummary {
  symbol: string;
  quantity: number;
  totalCostBrl: number;
  avgCostBrl: number;
  prevYearTotalCostBrl: number;
  variationBrl: number;
}

export interface CapitalGainEvent {
  /** Trade date. */
  date: Date;
  /** Estimated; sets the exchange rate and the year the sale is taxed in. */
  settlementDate: Date;
  symbol: string;
  quantity: number;
  saleValueBrl: number;
  /** Null for an uncovered sale: part of its cost was never recorded. */
  costBrl: number | null;
  gainLossBrl: number | null;
}

/** Dividends of one symbol in one currency. */
export interface DividendSummary {
  symbol: string;
  currency: string;
  /** In `currency`, before withholding, like `taxWithheld`. */
  gross: number;
  grossBrl: number;
  taxWithheld: number;
  taxWithheldBrl: number;
}

/**
 * Taxable result of one asset in the year, calculated like the IRPF program:
 * each asset uses its own credit before losses offset other assets. The last
 * three fields are null for years before the annual regime.
 */
export interface AssetTaxResult {
  symbol: string;
  /** Gains minus losses. */
  salesGainBrl: number;
  /** Before withholding. */
  dividendsBrl: number;
  incomeBrl: number;
  /** Withheld abroad, whether or not it gives a credit. */
  foreignTaxBrl: number;
  isWithholdingRefundable: boolean;
  /** 15% of a positive income, before the credit. */
  taxBrl: number | null;
  /** Limited to `taxBrl`; zero if the withheld tax is refundable abroad. */
  foreignTaxCreditBrl: number | null;
  /** Income not covered by the credit, or the loss if negative. */
  resultBrl: number | null;
}

export interface PtaxEvent {
  date: Date;
  /** Day of the exchange rate: the settlement of a sale, or else `date`. */
  rateDate: Date;
  type: TransactionType;
  symbol: string;
  currency: string;
  /** In `currency`: fees included, before tax withheld from a dividend. */
  amount: number;
  ptaxRate: number;
  brlValue: number;
  /** Tax withheld from a dividend, which has its own rate. Null for trades. */
  taxWithheld: number | null;
  taxPtaxRate: number | null;
  taxWithheldBrl: number | null;
}

export interface MissingRate {
  symbol: string;
  date: Date;
  /** Day of the missing rate. A sale has none until it settles. */
  rateDate: Date;
  type: TransactionType;
  currency: string;
}

/** A sale of more shares than were recorded, so its full cost is unknown. */
export interface UncoveredSale {
  symbol: string;
  date: Date;
  quantity: number;
  /** Shares recorded just before the sale. */
  heldQuantity: number;
}

/**
 * Yearly totals. They leave out `missingRates` symbols and the gain of
 * `uncoveredSales`. Tax is null for years before the annual regime.
 */
export interface TaxTotals {
  costBrl: number;
  prevYearCostBrl: number;
  /** Gains minus losses; negative in a losing year. */
  salesNetGainBrl: number;
  dividendsGrossBrl: number;
  taxWithheldBrl: number;
  foreignTaxCreditBrl: number | null;
  /** Sum of the assets' results: losses offset any foreign income. */
  resultBrl: number | null;
  /** Unused losses of earlier years, from 2024 on, as a positive number. */
  previousLossesBrl: number | null;
  /** `resultBrl` minus `previousLossesBrl`, never below zero. */
  taxableBrl: number | null;
  taxOwedBrl: number | null;
  lossCarriedForwardBrl: number | null;
}

/** A dividend that may have been paid in the following year. */
export interface YearEndTransaction {
  symbol: string;
  date: Date;
  type: TransactionType;
}

export interface TaxReport {
  assets: AssetSummary[];
  capitalGains: CapitalGainEvent[];
  dividends: DividendSummary[];
  assetResults: AssetTaxResult[];
  totals: TaxTotals;
  /** The rate and result of every conversion of the base year. */
  ptaxHistory: PtaxEvent[];
  /** Transactions without a PTAX rate. Their symbols are left out above. */
  missingRates: MissingRate[];
  /** Up to the end of the base year; earlier ones also affect balances. */
  uncoveredSales: UncoveredSale[];
  /** From the end of the base year and of the year before it. */
  yearEndTransactions: YearEndTransaction[];
}

/** BRL per unit of foreign currency. */
export interface PtaxQuote {
  buy: number;
  sell: number;
}
