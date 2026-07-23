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
  rate: (currency: string) => number;
  displayRate: number;
};

export type MonthlyInvestmentDatum = {
  month: string;
  year: number;
  monthNum: number;
  amount: number;
};

export function buildMonthlyInvestmentData({
  now,
  transactions,
  rate,
  displayRate,
}: BuildMonthlyInvestmentDataArgs): MonthlyInvestmentDatum[] {
  const monthlyInvestmentData = Array.from({ length: 12 }, (_, i) => {
    const d2 = new Date(now.getFullYear(), now.getMonth() - (11 - i), 1);
    const shortYear = String(d2.getFullYear()).slice(-2);
    return {
      month: `${d2.toLocaleString("default", { month: "short" })}/${shortYear}`,
      year: d2.getFullYear(),
      monthNum: d2.getMonth(),
      amount: 0,
    };
  });

  for (const tx of transactions) {
    if ((tx.type !== "BUY" && tx.type !== "SELL") || tx.isDrip) continue;
    const txDate = new Date(tx.date);
    const txYear = txDate.getFullYear();
    const txMonth = txDate.getMonth();
    const slot = monthlyInvestmentData.find(
      (s) => s.year === txYear && s.monthNum === txMonth,
    );
    if (!slot) continue;

    const direction = tx.type === "SELL" ? -1 : 1;
    slot.amount +=
      direction *
      calcTransactionTotal(tx) *
      rate(tx.account.currency) *
      displayRate;
  }

  return monthlyInvestmentData;
}
