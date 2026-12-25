import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type { FireMilestone } from "@/domain/fire/fire.types"
import { formatCurrency } from "@/lib/format"

export function MilestonesCard({
  currency,
  milestones,
}: {
  currency: string
  milestones: FireMilestone[]
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Milestones</CardTitle>
        <CardDescription>
          Portfolio targets on the path to FIRE
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {milestones.map((milestone) => (
          <div
            key={milestone.name}
            className="grid grid-cols-[12px_1fr] gap-4"
          >
            <div className="pt-1.5">
              <span
                className={
                  milestone.status === "done"
                    ? "block size-3 rounded-full bg-green-600"
                    : milestone.status === "active"
                      ? "block size-3 rounded-full bg-primary ring-4 ring-primary/15"
                      : "block size-3 rounded-full bg-muted-foreground/30"
                }
              />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">{milestone.name}</p>
                <Badge
                  variant={
                    milestone.status === "active"
                      ? "default"
                      : "secondary"
                  }
                >
                  {milestone.status}
                </Badge>
              </div>
              <p className="text-sm text-muted-foreground">
                {milestone.description}
              </p>
              <p className="text-sm font-medium tabular-nums text-primary">
                {formatCurrency(milestone.target, currency)}
                {milestone.estimatedYear
                  ? ` - Est. ${milestone.estimatedYear}`
                  : ""}
              </p>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
