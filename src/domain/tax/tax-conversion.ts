/** How one transaction converts into BRL. */
import type { LedgerEntry } from "@/domain/portfolio/types";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { estimateSettlementDate } from "./settlement";
import { FIRST_ANNUAL_TAX_YEAR } from "./tax-results";
import type {
  CapitalGainEvent,
  DividendSummary,
  PtaxEvent,
  PtaxQuote,
} from "./tax-types";

/**
 * The day whose PTAX rate converts a transaction, and whose year taxes it.
 * Income counts when it is received, so a sale waits for its settlement.
 */
export function rateDateOf({
  type,
  symbol,
  date,
}: Pick<LedgerEntry, "type" | "symbol" | "date">): Date {
  return type === "SELL" ? estimateSettlementDate(symbol, date) : date;
}

/**
 * Lei 14.754/2023, art. 15: the PTAX sell rate for every amount except foreign
 * tax, which uses the buy rate (art. 4, § 2). Before 2024, sales and dividends
 * used the buy rate.
 */
export function pickRate(
  type: TransactionType,
  year: number,
  { buy, sell }: PtaxQuote,
): number {
  return type === "BUY" || year >= FIRST_ANNUAL_TAX_YEAR ? sell : buy;
}

/** Amount in the account currency: fees add to a cost and reduce proceeds. */
export function foreignValue(tx: LedgerEntry): number {
  const gross = tx.quantity * tx.unitPrice;
  if (tx.type === "BUY") return gross + tx.fee;
  if (tx.type === "SELL") return gross - tx.fee;
  return gross;
}

/** In the account currency. */
export function withheldTax(tx: LedgerEntry): number {
  return foreignValue(tx) * (tx.nraTax ?? 0);
}

export function toPtaxEvent(
  tx: LedgerEntry,
  rate: number,
  taxRate: number,
): PtaxEvent {
  const amount = foreignValue(tx);
  const taxWithheld = tx.type === "DIVIDEND" ? withheldTax(tx) : null;
  return {
    date: tx.date,
    rateDate: rateDateOf(tx),
    type: tx.type,
    symbol: tx.symbol,
    currency: tx.account.currency,
    amount,
    ptaxRate: rate,
    brlValue: amount * rate,
    taxWithheld,
    taxPtaxRate: taxWithheld === null ? null : taxRate,
    taxWithheldBrl: taxWithheld === null ? null : taxWithheld * taxRate,
  };
}

export function toCapitalGain(
  tx: LedgerEntry,
  rate: number,
  costBrl: number | null,
): CapitalGainEvent {
  const saleValueBrl = foreignValue(tx) * rate;
  return {
    date: tx.date,
    settlementDate: rateDateOf(tx),
    symbol: tx.symbol,
    quantity: tx.quantity,
    saleValueBrl,
    costBrl,
    gainLossBrl: costBrl === null ? null : saleValueBrl - costBrl,
  };
}

export function emptyDividend(symbol: string, currency: string): DividendSummary {
  return {
    symbol,
    currency,
    gross: 0,
    grossBrl: 0,
    taxWithheld: 0,
    taxWithheldBrl: 0,
  };
}

export function addDividend(
  total: DividendSummary,
  tx: LedgerEntry,
  rate: number,
  taxRate: number,
) {
  const gross = foreignValue(tx);
  const taxWithheld = withheldTax(tx);
  total.gross += gross;
  total.grossBrl += gross * rate;
  total.taxWithheld += taxWithheld;
  total.taxWithheldBrl += taxWithheld * taxRate;
}
