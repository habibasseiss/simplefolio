import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { WithdrawalTableRow } from "@/domain/fire/fire.types"
import { formatCurrency } from "@/lib/format"

export function WithdrawalTableCard({
  currency,
  rows,
  ratePct,
  expectedReturnPct,
  inflationPct,
}: {
  currency: string
  rows: WithdrawalTableRow[]
  ratePct: number
  expectedReturnPct: number
  inflationPct: number
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Year-by-Year Projection</CardTitle>
        <CardDescription>
          {ratePct}% rule - {expectedReturnPct}%
          return - {inflationPct}% inflation
        </CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Year</TableHead>
              <TableHead>Age</TableHead>
              <TableHead className="text-right">Start</TableHead>
              <TableHead className="text-right">Withdrawal</TableHead>
              <TableHead className="text-right">Growth</TableHead>
              <TableHead className="text-right">End</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.year}>
                <TableCell className="tabular-nums">
                  {row.year}
                </TableCell>
                <TableCell>{row.age}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCurrency(row.portfolioStart, currency)}
                </TableCell>
                <TableCell className="text-right tabular-nums text-orange-600 dark:text-orange-400">
                  -{formatCurrency(row.withdrawal, currency)}
                </TableCell>
                <TableCell className="text-right tabular-nums text-green-600 dark:text-green-400">
                  +{formatCurrency(row.growth, currency)}
                </TableCell>
                <TableCell className="text-right font-medium tabular-nums">
                  {formatCurrency(row.portfolioEnd, currency)}
                </TableCell>
                <TableCell>
                  <Badge
                    variant={
                      row.status === "growing"
                        ? "secondary"
                        : "outline"
                    }
                  >
                    {row.status === "growing"
                      ? "Growing"
                      : "Declining"}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
