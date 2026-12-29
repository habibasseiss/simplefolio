import { CurrencyActions } from "@/components/currency-actions"
import { FirePlanner } from "@/components/fire/fire-planner"
import { SetActions, SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { getCurrentUserId } from "@/data/user"
import { resolveDisplayCurrency } from "@/lib/display-currencies"
import { fireInputs } from "@/services/fire"
import { loadPortfolio } from "@/services/portfolio"

export default async function FirePage({
  searchParams,
}: {
  searchParams: Promise<{ currency?: string }>
}) {
  const { currency: requested } = await searchParams
  const portfolio = await loadPortfolio(getCurrentUserId(), resolveDisplayCurrency(requested))

  const inputs = await fireInputs(portfolio, new Date())
  const warnings = [...portfolio.warnings]
  if (!inputs) {
    warnings.push(
      "USD conversion unavailable. FIRE projections require a current USD exchange rate.",
    )
  } else if (inputs.brlPerUsd === null) {
    warnings.push("BRL conversion unavailable. Brazil spending scenarios are disabled.")
  }

  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">FIRE Predictor</h1>
      </SetHeader>
      <SetActions>
        <CurrencyActions currency={portfolio.currency} />
      </SetActions>
      <PortfolioWarnings warnings={warnings} />
      {inputs && <FirePlanner {...inputs} />}
    </Page>
  )
}
