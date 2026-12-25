import { addDays, toIsoDate } from "@/domain/dates";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { ZERO_POSITION_EPSILON } from "./position";

/** Prices are weekly, so the close that follows the ex-date can be 8 days away. */
const PRICE_WINDOW_DAYS = 8;
/** Older closes mean the price sync is behind, so they are not used. */
const MAX_PRICE_AGE_DAYS = 14;

export interface DividendLedgerEntry {
  type: TransactionType;
  date: Date;
  quantity: number;
  reinvestDividends: boolean;
  isDrip: boolean;
}

export interface PlannedTransaction {
  type: "DIVIDEND" | "BUY";
  isDrip: boolean;
  date: Date;
  quantity: number;
  unitPrice: number;
  nraTax: number | null;
  notes: string;
}

export interface DividendPlan {
  dividends: PlannedTransaction[];
  /** Buys that reinvest the net dividend of opted-in shares. */
  reinvestments: PlannedTransaction[];
  skipped: number;
  /** Ex-dates that need a reinvestment but have no price. */
  missingPriceDates: Date[];
}

interface DividendImportInput {
  /** Transactions of one account and one symbol, in any order. */
  transactions: readonly DividendLedgerEntry[];
  dividends: readonly { exDate: Date; amount: number }[];
  /** Latest close dated between `from` and `until`, both inclusive. */
  findPrice: (from: Date, until: Date) => number | undefined;
  nraTax: number | null;
}

/** Works out which dividends one account is missing for one symbol. */
export function planDividendImport({
  transactions,
  dividends,
  findPrice,
  nraTax,
}: DividendImportInput): DividendPlan {
  const plan: DividendPlan = {
    dividends: [],
    reinvestments: [],
    skipped: 0,
    missingPriceDates: [],
  };
  // Planned reinvestments join the ledger so that later dividends compound.
  const ledger: DividendLedgerEntry[] = [...transactions];
  const recordedDates = datesOf(ledger.filter((tx) => tx.type === "DIVIDEND"));
  const reinvestedDates = datesOf(ledger.filter(isDripBuy));

  for (const { exDate, amount } of sortByExDate(dividends)) {
    const isoDate = toIsoDate(exDate);
    const heldBefore = ledger.filter((tx) => tx.date < exDate);
    const shares = sumShares(heldBefore);

    if (
      amount <= 0 ||
      shares < ZERO_POSITION_EPSILON ||
      recordedDates.has(isoDate)
    ) {
      plan.skipped++;
      continue;
    }

    recordedDates.add(isoDate);
    plan.dividends.push({
      type: "DIVIDEND",
      isDrip: false,
      date: exDate,
      quantity: shares,
      unitPrice: amount,
      nraTax,
      notes: `Auto-imported dividend. Ex-date: ${isoDate}`,
    });

    // Sales are not tied to a purchase, so never reinvest for more than is held.
    const reinvestingShares = Math.min(
      shares,
      sumShares(heldBefore.filter(isReinvesting)),
    );
    if (reinvestingShares <= 0 || reinvestedDates.has(isoDate)) continue;

    const price = findPrice(
      addDays(exDate, -MAX_PRICE_AGE_DAYS),
      addDays(exDate, PRICE_WINDOW_DAYS),
    );
    if (!price || price <= 0) {
      plan.missingPriceDates.push(exDate);
      continue;
    }

    const reinvestment: PlannedTransaction = {
      type: "BUY",
      isDrip: true,
      date: exDate,
      quantity: (reinvestingShares * amount * (1 - (nraTax ?? 0))) / price,
      unitPrice: price,
      nraTax,
      notes: `DRIP auto-buy. Ex-date: ${isoDate}`,
    };
    plan.reinvestments.push(reinvestment);
    ledger.push({ ...reinvestment, reinvestDividends: false });
  }

  return plan;
}

function sortByExDate<T extends { exDate: Date }>(dividends: readonly T[]) {
  return [...dividends].sort((a, b) => a.exDate.getTime() - b.exDate.getTime());
}

function datesOf(transactions: readonly DividendLedgerEntry[]): Set<string> {
  return new Set(transactions.map((tx) => toIsoDate(tx.date)));
}

function isDripBuy(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && tx.isDrip;
}

function isReinvesting(tx: DividendLedgerEntry): boolean {
  return tx.type === "BUY" && (tx.reinvestDividends || tx.isDrip);
}

/** Buys minus sells. */
function sumShares(transactions: readonly DividendLedgerEntry[]): number {
  return transactions.reduce((total, { type, quantity }) => {
    if (type === "BUY") return total + quantity;
    if (type === "SELL") return total - quantity;
    return total;
  }, 0);
}
