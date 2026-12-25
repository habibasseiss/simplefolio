import { CurrencyActions } from "@/components/currency-actions"
import { FirePlanner } from "@/components/fire/fire-planner"
import { SetActions, SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { getCurrentUserId } from "@/data/user"
import { classifyAllocationBuckets } from "@/domain/fire/fire.utils"
import { calculateAverageMonthlySavings } from "@/domain/fire/monthly-savings"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import { loadConverter } from "@/services/fx"
import { loadPortfolio } from "@/services/portfolio"

export default async function FirePage({
  searchParams,
}: {
  searchParams: Promise<{ currency?: string }>
}) {
  const { currency: requested } = await searchParams
  const portfolio = await loadPortfolio(
    getCurrentUserId(),
    resolveDisplayCurrency(requested),
  )

  // The planner's defaults are in USD. The portfolio's converter only knows USD
  // when a holding needed it, so ask for the rate explicitly.
  const usd = await loadConverter(["USD"], portfolio.currency)
  const hasUsdRate = usd.target === portfolio.currency
  const displayRate = hasUsdRate ? usd.rateOf("USD") : 1
  const warnings = hasUsdRate
    ? portfolio.warnings
    : [
        ...portfolio.warnings,
        "The USD exchange rate is unavailable. Default assumptions are not converted.",
      ]

  const holdings = portfolio.holdings.map((holding) => ({
    symbol: holding.symbol,
    instrumentType: holding.instrumentType,
    value: holding.value ?? 0,
  }))
  const monthlySavingsUsd = calculateAverageMonthlySavings(
    portfolio.transactions,
    (currency) => portfolio.rateOf(currency) / displayRate,
  )

  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">FIRE Predictor</h1>
      </SetHeader>
      <SetActions>
        <CurrencyActions currency={portfolio.currency} />
      </SetActions>
      <PortfolioWarnings warnings={warnings} />

      <FirePlanner
        currency={portfolio.currency}
        currentPortfolio={holdings.reduce((sum, h) => sum + h.value, 0)}
        currentYear={new Date().getFullYear()}
        displayRate={displayRate}
        allocationBuckets={classifyAllocationBuckets(holdings)}
        initialAssumptions={{
          annualExpenses: 50000,
          monthlySavings: monthlySavingsUsd,
          expectedReturnPct: 7,
          inflationPct: 3,
          currentAge: 35,
          withdrawalRatePct: 4,
        }}
      />
    </Page>
  )
}
