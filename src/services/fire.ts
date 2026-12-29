import type { FireInputs } from "@/domain/fire/exposure"
import { annualHistory } from "@/domain/fire/history"
import { calculateAverageMonthlySavings } from "@/domain/fire/monthly-savings"
import { computeChart } from "@/domain/portfolio/chart"
import { sumHoldings } from "@/domain/portfolio/holdings"
import { loadConverter } from "./fx"
import type { Portfolio } from "./portfolio"

export async function fireInputs(portfolio: Portfolio, now: Date): Promise<FireInputs | null> {
  const { currency, transactions, prices, rateOf } = portfolio
  const fx =
    portfolio.converter.has("USD") && portfolio.converter.has("BRL")
      ? portfolio.converter
      : await loadConverter(["USD", "BRL"], currency)
  if (fx.target !== currency || !fx.has("USD")) return null
  const displayRate = fx.rateOf("USD")
  const brlPerUsd = fx.has("BRL") ? displayRate / fx.rateOf("BRL") : null
  const rateInUsd = (source: string) => rateOf(source) / displayRate
  const complete = transactions.length === portfolio.allTransactions.length
  const savingsFor = (months: 3 | 6 | 12) =>
    complete ? calculateAverageMonthlySavings(transactions, rateInUsd, now, months) : null
  const currentYear = now.getUTCFullYear()
  const canReplay =
    complete && transactions.every((tx) => tx.type === "DIVIDEND" || prices.get(tx.symbol)?.length)
  return {
    currency,
    currentYear,
    currentMonth: now.getUTCMonth() + 1,
    currentPortfolio: sumHoldings(portfolio.holdings).value,
    displayRate,
    brlPerUsd,
    savings: { 3: savingsFor(3), 6: savingsFor(6), 12: savingsFor(12) },
    holdings: portfolio.holdings.flatMap(({ symbol, name, instrumentType, value }) =>
      value === null ? [] : [{ symbol, name, instrumentType, value }],
    ),
    history: canReplay
      ? annualHistory(computeChart(transactions, prices, rateInUsd), currentYear)
      : [],
  }
}
