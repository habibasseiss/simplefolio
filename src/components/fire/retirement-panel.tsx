import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { Plan, Strategy } from "@/domain/fire/model"
import { retirementTable } from "@/domain/fire/retirement"
import type { Simulation } from "@/domain/fire/simulation"
import { getCurrencyLocale } from "@/lib/format"
import { ProjectionBand } from "./projection-band"
import { defined } from "@/domain/required"

const strategies: Record<Strategy, { name: string; description: string }> = {
  fixed: {
    name: "Fixed real spending",
    description:
      "Keep the same purchasing power every year. Pension income reduces the amount withdrawn.",
  },
  percentage: {
    name: "Portfolio percentage",
    description:
      "Withdraw the selected percentage of each year’s opening balance. Pension income adds to spending.",
  },
  guardrails: {
    name: "Guardrails",
    description:
      "Cut spending 10% when the draw rate exceeds 120% of your chosen rate. Raise spending 10% below 80%. Preserve essentials when possible.",
  },
  flexible: {
    name: "Flexible spending",
    description:
      "Protect essentials and spending covered by pension income. A 30% loss from the starting balance cuts the remaining discretionary budget 30%. Restore it as the portfolio recovers.",
  },
}

type Props = {
  plan: Plan
  result: Simulation
  currency: string
  onChange: (patch: Partial<Plan>) => void
  year: number
}

type Money = (value: number) => string
type Rows = ReturnType<typeof retirementTable>

export function RetirementPanel({ plan, result, currency, onChange, year }: Props) {
  const money = new Intl.NumberFormat(getCurrencyLocale(currency), {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format
  const rows = retirementTable(plan, result.retirementBalance, result.realReturnPct)

  return (
    <div className="min-w-0 space-y-4">
      <Summary plan={plan} result={result} currency={currency} money={money} years={rows.length} />
      <BalanceThroughRetirement plan={plan} result={result} currency={currency} money={money} />
      <StrategyComparison
        plan={plan}
        result={result}
        rows={rows}
        money={money}
        onChange={onChange}
      />
      <CashFlow plan={plan} result={result} rows={rows} money={money} year={year} />
    </div>
  )
}

function Summary({
  plan,
  result,
  currency,
  money,
  years,
}: Pick<Props, "plan" | "result" | "currency"> & { money: Money; years: number }) {
  const essentials = (plan.annualExpenses * plan.essentialPct) / 100
  const metrics = [
    ["Essentials covered", result.successPct.toFixed(1) + "%", money(essentials) + " every year"],
    [
      "Full budget covered",
      result.spendingSuccessPct.toFixed(1) + "%",
      money(plan.annualExpenses) + " every year",
    ],
    [
      "Mean annual spending",
      money(result.averageSpending),
      money(result.averageSpending / 12) + "/mo after tax",
    ],
    ["Median balance", money(result.medianEnd), "At age " + plan.endAge],
  ]
  return (
    <Card>
      <CardHeader>
        <CardTitle>Retiring at {plan.retirementAge}</CardTitle>
        <CardDescription>
          {strategies[plan.strategy].name} for {years} years, in today’s {currency}.
          Coverage is the share of simulated paths that met the stated budget in every year.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-4 2xl:grid-cols-4">
        {metrics.map(([label, value, detail]) => (
          <div className="min-w-0 space-y-1" key={label}>
            <div className="text-muted-foreground text-xs">{label}</div>
            <div className="text-lg font-medium tabular-nums wrap-anywhere">{value}</div>
            <div className="text-muted-foreground text-xs">{detail}</div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

function BalanceThroughRetirement({
  plan,
  result,
  currency,
  money,
}: Pick<Props, "plan" | "result" | "currency"> & { money: Money }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Portfolio through retirement</CardTitle>
        <CardDescription>
          Starting with {money(result.retirementBalance)} in the base case
          {plan.crashPct > 0 && `, before a ${plan.crashPct}% loss at retirement`}. Each path
          starts with its own accumulated balance.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ProjectionBand points={result.retirement} currency={currency} />
        <p className="text-muted-foreground mt-3 text-xs">
          {result.depletionPct.toFixed(1)}% of paths end with a zero portfolio balance.
          {plan.pensionAnnual > 0 && " A pension may still cover some or all expenses."}
        </p>
      </CardContent>
    </Card>
  )
}

function StrategyComparison({
  plan,
  result,
  rows,
  money,
  onChange,
}: Pick<Props, "plan" | "result" | "onChange"> & { rows: Rows; money: Money }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Compare spending strategies</CardTitle>
        <CardDescription>
          Select a strategy to update the simulation. These comparisons use a constant{" "}
          {result.realReturnPct.toFixed(2)}% real return and the same starting balance.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Strategy</TableHead>
              <TableHead className="text-right">Lowest annual spend</TableHead>
              <TableHead className="text-right">Highest</TableHead>
              <TableHead className="text-right">Final balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(Object.keys(strategies) as Strategy[]).map((strategy) => {
              const selected = strategy === plan.strategy
              const comparison = selected
                ? rows
                : retirementTable(
                    { ...plan, strategy },
                    result.retirementBalance,
                    result.realReturnPct,
                  )
              const spending = comparison.map((row) => row.spending)
              return (
                <TableRow key={strategy} data-state={selected ? "selected" : undefined}>
                  <TableCell>
                    <button
                      type="button"
                      aria-pressed={selected}
                      className="cursor-pointer underline-offset-4 hover:underline aria-pressed:font-bold aria-pressed:underline"
                      onClick={() => onChange({ strategy })}
                    >
                      {strategies[strategy].name}
                    </button>
                  </TableCell>
                  <TableCell className="text-right">{money(Math.min(...spending))}</TableCell>
                  <TableCell className="text-right">{money(Math.max(...spending))}</TableCell>
                  <TableCell className="text-right">
                    {money(defined(comparison.at(-1)).end)}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
        <p className="text-muted-foreground text-sm">{strategies[plan.strategy].description}</p>
      </CardContent>
    </Card>
  )
}

function CashFlow({
  plan,
  result,
  rows,
  money,
  year,
}: Pick<Props, "plan" | "result" | "year"> & { rows: Rows; money: Money }) {
  const firstGap = rows.find((row) => row.shortfall > 0)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Annual cash flow</CardTitle>
        <CardDescription>
          In the base case, withdrawals happen before growth. Spending includes net pension income
          used and withdrawals after tax. Excess pension income is excluded. Coverage shows the
          share of simulations meeting the full budget in that year alone.
        </CardDescription>
        {firstGap && (
          <p className="text-destructive text-sm">
            First essential spending gap of {money(firstGap.shortfall)} at age {firstGap.age}.
          </p>
        )}
      </CardHeader>
      <CardContent>
        <div className="max-h-96 overflow-auto [&_[data-slot=table-container]]:overflow-visible">
          <Table>
            <TableHeader className="bg-card sticky top-0">
              <TableRow>
                <TableHead>Year</TableHead>
                {[
                  "Age",
                  "Coverage",
                  "Start",
                  "Gross draw",
                  "Tax",
                  "Pension",
                  "Spending",
                  "Growth",
                  "End",
                  "Essentials gap",
                ].map((label) => (
                  <TableHead key={label} className="text-right">
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, index) => (
                <CashFlowRow
                  key={row.age}
                  row={row}
                  calendarYear={year + row.age - plan.currentAge}
                  coveragePct={defined(result.retirement[index + 1]).spendingPct}
                  money={money}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

function CashFlowRow({
  row,
  calendarYear,
  coveragePct,
  money,
}: {
  row: Rows[number]
  calendarYear: number
  coveragePct: number
  money: Money
}) {
  return (
    <TableRow className="text-right tabular-nums">
      <TableCell className="text-left">{calendarYear}</TableCell>
      <TableCell>{row.age}</TableCell>
      <TableCell>{coveragePct.toFixed(1)}%</TableCell>
      <TableCell>{money(row.start)}</TableCell>
      <TableCell>{money(row.withdrawal)}</TableCell>
      <TableCell>{money(row.tax)}</TableCell>
      <TableCell>{money(row.pension)}</TableCell>
      <TableCell className="font-medium">{money(row.spending)}</TableCell>
      <TableCell>{money(row.growth)}</TableCell>
      <TableCell>{money(row.end)}</TableCell>
      <TableCell className={row.shortfall > 0 ? "text-destructive" : undefined}>
        {row.shortfall > 0 ? money(row.shortfall) : "—"}
      </TableCell>
    </TableRow>
  )
}
