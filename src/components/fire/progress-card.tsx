import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { formatCurrency } from "@/lib/format"

export function ProgressCard({
  currency,
  currentPortfolio,
  fireNumber,
  progressPct,
}: {
  currency: string
  currentPortfolio: number
  fireNumber: number
  progressPct: number
}) {
  const remaining = Math.max(0, fireNumber - currentPortfolio)
  const progress = Math.min(Math.max(progressPct, 0), 100)

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div>
          <CardTitle>FIRE Progress Tracker</CardTitle>
          <CardDescription>
            Accumulation phase against your 25x target
          </CardDescription>
        </div>
        <Badge variant={progress >= 100 ? "default" : "secondary"}>
          {progress >= 100 ? "Reached" : "In Progress"}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-end justify-between gap-4">
          <div>
            <p className="text-sm text-muted-foreground">
              Journey to FIRE
            </p>
            <p className="text-2xl font-semibold tabular-nums">
              {formatCurrency(currentPortfolio, currency)}
              <span className="text-base font-normal text-muted-foreground">
                {" "}
                / {formatCurrency(fireNumber, currency)}
              </span>
            </p>
          </div>
          <div className="text-right">
            <p className="text-sm text-muted-foreground">
              Still needed
            </p>
            <p className="font-semibold tabular-nums text-orange-600 dark:text-orange-400">
              {formatCurrency(remaining, currency)}
            </p>
          </div>
        </div>
        <div className="h-3 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${progress}%` }}
          />
        </div>
      </CardContent>
    </Card>
  )
}
