import type { RateOf } from "@/domain/money";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";

type MonthlyInvestmentTransaction = {
  type: string;
  date: Date;
  quantity: number;
  unitPrice: number;
  fee: number;
  isDrip: boolean;
  account: { currency: string };
};

type BuildMonthlyInvestmentDataArgs = {
  now: Date;
  transactions: MonthlyInvestmentTransaction[];
  rateOf: RateOf;
};

export type MonthlyInvestmentDatum = {
  month: string;
  year: number;
  monthNum: number;
  amount: number;
};

function monthKey(year: number, month: number): string {
  return `${year}-${month}`;
}

function monthLabel(date: Date): string {
  const month = date.toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  return `${month}/${String(date.getUTCFullYear()).slice(-2)}`;
}

/** Net external money invested in each of the last 12 calendar months. */
export function buildMonthlyInvestmentData({
  now,
  transactions,
  rateOf,
}: BuildMonthlyInvestmentDataArgs): MonthlyInvestmentDatum[] {
  const slots = Array.from({ length: 12 }, (_, i) => {
    const month = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (11 - i), 1),
    );
    return {
      month: monthLabel(month),
      year: month.getUTCFullYear(),
      monthNum: month.getUTCMonth(),
      amount: 0,
    };
  });
  const slotByMonth = new Map(
    slots.map((slot) => [monthKey(slot.year, slot.monthNum), slot]),
  );

  for (const tx of transactions) {
    if ((tx.type !== "BUY" && tx.type !== "SELL") || tx.isDrip) continue;
    const slot = slotByMonth.get(
      monthKey(tx.date.getUTCFullYear(), tx.date.getUTCMonth()),
    );
    if (!slot) continue;

    const direction = tx.type === "SELL" ? -1 : 1;
    slot.amount +=
      direction * calcTransactionTotal(tx) * rateOf(tx.account.currency);
  }

  return slots;
}
