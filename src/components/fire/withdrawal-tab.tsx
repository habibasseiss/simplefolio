import { SpendingPowerChart } from "@/components/fire/spending-power-chart"
import { WithdrawalProjectionChart } from "@/components/fire/projection-charts"
import { WithdrawalStrategyCard } from "@/components/fire/withdrawal-strategy-card"
import { WithdrawalTableCard } from "@/components/fire/withdrawal-table-card"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type {
  FireAssumptions,
  WithdrawalStrategyName,
} from "@/domain/fire/fire.types"
import {
  buildSpendingPower,
  buildWithdrawalProjection,
  buildWithdrawalTable,
  type calculateFireSummary,
  getWithdrawalStrategy,
} from "@/domain/fire/fire.utils"
import { formatCurrency } from "@/lib/format"

export function WithdrawalTab({
  currency,
  currentYear,
  assumptions,
  summary,
  strategyName,
  onSelectStrategy,
}: {
  currency: string
  currentYear: number
  assumptions: FireAssumptions
  summary: ReturnType<typeof calculateFireSummary>
  strategyName: WithdrawalStrategyName
  onSelectStrategy: (name: WithdrawalStrategyName) => void
}) {
  const { ratePct } = getWithdrawalStrategy(strategyName)
  const { expectedReturnPct, inflationPct, currentAge } = assumptions
  const startYear = summary.estimatedFireYear ?? currentYear
  const retirementAge = currentAge + Math.ceil(summary.yearsToFire ?? 0)
  const projection = buildWithdrawalProjection(
    summary.fireNumber,
    ratePct,
    inflationPct,
    40,
    startYear,
  )
  const spendingPower = buildSpendingPower(
    summary.safeAnnualWithdrawal,
    inflationPct,
    30,
    startYear,
  )
  const rows = buildWithdrawalTable(
    summary.fireNumber,
    summary.safeAnnualWithdrawal,
    expectedReturnPct,
    inflationPct,
    10,
    startYear,
    retirementAge,
  )

  return (
    <>
      <WithdrawalStrategyCard
        strategyName={strategyName}
        onSelect={onSelectStrategy}
      />

      <div className="grid gap-4 md:grid-cols-3">
        <WithdrawalMetricCard
          label="Annual Withdrawal"
          value={formatCurrency(summary.safeAnnualWithdrawal, currency)}
        />
        <WithdrawalMetricCard
          label="Monthly Equivalent"
          value={formatCurrency(
            summary.safeAnnualWithdrawal / 12,
            currency,
          )}
        />
        <WithdrawalMetricCard
          label="Withdrawal Rate"
          value={`${ratePct}%`}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Portfolio Depletion Simulation</CardTitle>
            <CardDescription>
              Starting at your FIRE number with inflation-adjusted
              withdrawals
            </CardDescription>
          </CardHeader>
          <CardContent>
            <WithdrawalProjectionChart
              data={projection}
              currency={currency}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Annual Spending Power</CardTitle>
            <CardDescription>
              Nominal withdrawal versus current purchasing power
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SpendingPowerChart data={spendingPower} currency={currency} />
          </CardContent>
        </Card>
      </div>

      <WithdrawalTableCard
        currency={currency}
        rows={rows}
        ratePct={ratePct}
        expectedReturnPct={expectedReturnPct}
        inflationPct={inflationPct}
      />
    </>
  )
}

function WithdrawalMetricCard({
  label,
  value,
}: {
  label: string
  value: string
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
      </CardHeader>
    </Card>
  )
}
