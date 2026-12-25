import { InfoIcon } from "lucide-react"

import { FireAllocationDonut } from "@/components/fire/allocation-donut"
import { FireSummaryCards } from "@/components/fire/fire-summary-cards"
import { MilestonesCard } from "@/components/fire/milestones-card"
import { ProgressCard } from "@/components/fire/progress-card"
import { FireProjectionChart } from "@/components/fire/projection-charts"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type {
  AllocationBucket,
  FireAssumptions,
} from "@/domain/fire/fire.types"
import {
  buildFireMilestones,
  buildFireProjection,
  type calculateFireSummary,
} from "@/domain/fire/fire.utils"
import { formatCurrency, formatNumber } from "@/lib/format"

export function AccumulationTab({
  currency,
  currentPortfolio,
  currentYear,
  assumptions,
  summary,
  allocationBuckets,
}: {
  currency: string
  currentPortfolio: number
  currentYear: number
  assumptions: FireAssumptions
  summary: ReturnType<typeof calculateFireSummary>
  allocationBuckets: AllocationBucket[]
}) {
  const { monthlySavings, expectedReturnPct } = assumptions
  const { estimatedFireYear } = summary
  const projection = buildFireProjection(
    currentPortfolio,
    assumptions,
    15,
    currentYear,
  )
  const milestones = buildFireMilestones(
    currentPortfolio,
    assumptions,
    currentYear,
  )

  return (
    <>
      <FireSummaryCards
        currency={currency}
        currentPortfolio={currentPortfolio}
        fireNumber={summary.fireNumber}
        yearsToFire={summary.yearsToFire}
        estimatedFireYear={estimatedFireYear}
        progressPct={summary.progressPct}
        monthlySavings={monthlySavings}
        safeAnnualWithdrawal={summary.safeAnnualWithdrawal}
      />

      <ProgressCard
        currency={currency}
        currentPortfolio={currentPortfolio}
        fireNumber={summary.fireNumber}
        progressPct={summary.progressPct}
      />

      <Card>
        <CardHeader>
          <CardTitle>Portfolio Growth Projection</CardTitle>
          <CardDescription>
            Bear, base, and bull scenarios versus your FIRE number
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex gap-3 rounded-lg border bg-muted/40 p-4 text-sm">
            <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <p>
              <strong>
                FIRE date: {estimatedFireYear ?? "not reached"}.
              </strong>{" "}
              Based on{" "}
              {formatCurrency(monthlySavings, currency)}{" "}
              monthly savings and a{" "}
              {formatNumber(expectedReturnPct, 1)}% expected
              real return.
            </p>
          </div>
          <FireProjectionChart data={projection} currency={currency} />
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <MilestonesCard currency={currency} milestones={milestones} />

        <Card>
          <CardHeader>
            <CardTitle>Portfolio Allocation</CardTitle>
            <CardDescription>Boglehead-style fund buckets</CardDescription>
          </CardHeader>
          <CardContent>
            <FireAllocationDonut data={allocationBuckets} currency={currency} />
          </CardContent>
        </Card>
      </div>
    </>
  )
}
