"use client"

import * as React from "react"

import { AccumulationTab } from "@/components/fire/accumulation-tab"
import { AssumptionsCard } from "@/components/fire/assumptions-card"
import { useSavedAssumptions } from "@/components/fire/saved-assumptions"
import { WithdrawalTab } from "@/components/fire/withdrawal-tab"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type {
  AllocationBucket,
  FireAssumptions,
  WithdrawalStrategyName,
} from "@/domain/fire/fire.types"
import {
  calculateFireSummary,
  getWithdrawalStrategy,
} from "@/domain/fire/fire.utils"

interface FirePlannerProps {
  currency: string
  currentPortfolio: number
  currentYear: number
  displayRate: number
  initialAssumptions: FireAssumptions
  allocationBuckets: AllocationBucket[]
}

export function FirePlanner({
  currency,
  currentPortfolio,
  currentYear,
  displayRate,
  initialAssumptions,
  allocationBuckets,
}: FirePlannerProps) {
  // Money is stored in USD and shown in the display currency.
  const [baseAssumptions, updateBaseAssumptions] =
    useSavedAssumptions(initialAssumptions)
  const [strategyName, setStrategyName] =
    React.useState<WithdrawalStrategyName>("classic")

  const assumptions = {
    ...baseAssumptions,
    annualExpenses: baseAssumptions.annualExpenses * displayRate,
    monthlySavings: baseAssumptions.monthlySavings * displayRate,
  }
  const activeAssumptions = {
    ...assumptions,
    withdrawalRatePct: getWithdrawalStrategy(strategyName).ratePct,
  }
  const summary = calculateFireSummary(
    currentPortfolio,
    activeAssumptions,
    currentYear,
  )

  function updateAssumption(key: keyof FireAssumptions, value: string) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return

    const isMoney = key === "annualExpenses" || key === "monthlySavings"
    updateBaseAssumptions({ [key]: isMoney ? parsed / displayRate : parsed })
  }

  return (
    <Tabs defaultValue="accumulation" className="space-y-4">
      <TabsList className="w-full sm:w-fit">
        <TabsTrigger value="accumulation">Accumulation</TabsTrigger>
        <TabsTrigger value="withdrawal">Withdrawal</TabsTrigger>
      </TabsList>

      <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
        <div className="min-w-0 space-y-4">
          <TabsContent value="accumulation" className="m-0 space-y-4">
            <AccumulationTab
              currency={currency}
              currentPortfolio={currentPortfolio}
              currentYear={currentYear}
              assumptions={activeAssumptions}
              summary={summary}
              allocationBuckets={allocationBuckets}
            />
          </TabsContent>

          <TabsContent value="withdrawal" className="m-0 space-y-4">
            <WithdrawalTab
              currency={currency}
              currentYear={currentYear}
              assumptions={assumptions}
              summary={summary}
              strategyName={strategyName}
              onSelectStrategy={setStrategyName}
            />
          </TabsContent>
        </div>

        <AssumptionsCard
          assumptions={assumptions}
          onChange={updateAssumption}
        />
      </div>
    </Tabs>
  )
}
