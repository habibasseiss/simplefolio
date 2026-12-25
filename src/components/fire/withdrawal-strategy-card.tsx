import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type { WithdrawalStrategyName } from "@/domain/fire/fire.types"
import { getWithdrawalStrategy } from "@/domain/fire/fire.utils"

export function WithdrawalStrategyCard({
  strategyName,
  onSelect,
}: {
  strategyName: WithdrawalStrategyName
  onSelect: (name: WithdrawalStrategyName) => void
}) {
  const strategy = getWithdrawalStrategy(strategyName)

  return (
    <Card>
      <CardHeader>
        <CardTitle>Withdrawal Strategy</CardTitle>
        <CardDescription>
          Choose a retirement spending approach
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 md:grid-cols-3">
          {(["conservative", "classic", "flexible"] as const).map(
            (name) => {
              const option = getWithdrawalStrategy(name)

              return (
                <Button
                  key={name}
                  type="button"
                  variant={
                    strategyName === name ? "default" : "outline"
                  }
                  className="h-auto justify-start whitespace-normal p-4 text-left"
                  onClick={() => onSelect(name)}
                >
                  <span>
                    <span className="block font-semibold">
                      {option.title}
                    </span>
                    <span className="block text-xs opacity-80">
                      {option.ratePct}% / year
                    </span>
                    <span className="mt-1 block text-xs opacity-80">
                      {option.description}
                    </span>
                  </span>
                </Button>
              )
            },
          )}
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              Risk of portfolio depletion
            </span>
            <Badge variant="secondary">{strategy.riskLabel}</Badge>
          </div>
          <div className="h-2 rounded-full bg-gradient-to-r from-green-500 via-yellow-500 to-red-500">
            <div
              className="relative top-1/2 size-4 -translate-y-1/2 rounded-full border-2 border-background bg-foreground shadow"
              style={{ left: `calc(${strategy.riskPct}% - 0.5rem)` }}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
