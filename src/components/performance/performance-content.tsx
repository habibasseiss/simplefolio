import { DividendIncomeChart } from "@/components/dividend-income-chart"
import { gainLossClass } from "@/components/gain-loss"
import { StatCard } from "@/components/stat-card"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { Performance } from "@/domain/performance"
import { formatCurrency } from "@/lib/format"
import { HistoryChart } from "./history-chart"

type Props = {
  metrics: Performance
  currency: string
}

function percent(value: number | null) {
  return value === null ? "—" : `${(value * 100).toFixed(2)}%`
}

function Rate({ label, value, hint }: { label: string; value: number | null; hint: string }) {
  return (
    <StatCard label={label} value={percent(value)}
      valueClassName={value !== null && value !== 0 ? gainLossClass(value) : undefined}>
      <CardDescription>{hint}</CardDescription>
    </StatCard>
  )
}

function Panel({ title, description, children }: {
  title: string
  description: string
  children: React.ReactNode
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

function WeeklyChart({ metrics, risk = false }: { metrics: Performance; risk?: boolean }) {
  const title = risk ? "Drawdown history" : "Cumulative return"
  return (
    <Panel title={title} description={risk
      ? "Weekly decline from the highest time-weighted return reached in this period."
      : "Weekly time-weighted return, adjusted for contributions and withdrawals."}>
      {metrics.twr === null || !metrics.chart.length ? (
        <CardDescription>There are too few weekly valuations to chart this period.</CardDescription>
      ) : (
        <HistoryChart
          series={risk ? "drawdown" : "return"}
          label={title}
          data={metrics.chart.map(({ date, drawdown, twr }) => ({ date, value: risk ? drawdown : twr }))}
        />
      )}
    </Panel>
  )
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function heatColor(value: number | null) {
  if (!value) return "bg-muted/50"
  if (value > 0) return value >= 0.05 ? "bg-green-500/25" : "bg-green-500/10"
  return value <= -0.05 ? "bg-red-500/25" : "bg-red-500/10"
}

function ReturnCalendar({ metrics }: { metrics: Performance }) {
  const monthly = new Map(metrics.monthly.map(({ month, twr }) => [month, twr]))
  return (
    <Panel title="Returns by month"
      description="Darker cells mark gains or losses of at least 5%. Totals include only the selected dates.">
      <Table className="text-right text-xs tabular-nums">
        <TableHeader>
          <TableRow>
            <TableHead>Year</TableHead>
            {months.map((month) => <TableHead key={month} className="text-center">{month}</TableHead>)}
            <TableHead className="text-right">Total</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {metrics.yearly.toReversed().map(({ year, twr }) => (
            <TableRow key={year}>
              <TableCell className="text-left font-medium">{year}</TableCell>
              {months.map((month, i) => {
                const key = `${year}-${String(i + 1).padStart(2, "0")}`
                const value = monthly.get(key)
                return (
                  <TableCell key={month} className="p-0.5">
                    {value !== undefined && (
                      <span className={`block rounded px-1.5 py-2 text-center ${heatColor(value)}`}>
                        {percent(value)}
                      </span>
                    )}
                  </TableCell>
                )
              })}
              <TableCell className="font-semibold">{percent(twr)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Panel>
  )
}

function Returns({ metrics, currency }: Props) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Rate label="Time-weighted return" value={metrics.twr} hint="Cumulative for this period" />
        <Rate label="Annualized return" value={metrics.annualizedReturn} hint="Money-weighted return (XIRR)" />
        <StatCard label="Net contributions" value={formatCurrency(metrics.netContributions, currency)} />
        <StatCard label="Net dividends" value={formatCurrency(metrics.income.net, currency)} />
      </div>
      <WeeklyChart metrics={metrics} />
      {metrics.yearly.length > 0 && <ReturnCalendar metrics={metrics} />}
      {metrics.monthly.length > 0 && (
        <Panel title="Monthly net contributions" description="Purchases less sales, including fees and excluding dividend reinvestments.">
          <HistoryChart label="Net contributions" series="contributions" currency={currency}
            data={metrics.monthly.map(({ month, contributions }) => ({ date: month, value: contributions }))} />
        </Panel>
      )}
    </>
  )
}

function Risk({ metrics }: { metrics: Performance }) {
  const { maxDrawdown, currentDrawdown, recoveryDays, volatility } = metrics
  const unrecovered = maxDrawdown !== null && maxDrawdown < 0 && recoveryDays === null
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Rate label="Maximum drawdown" value={maxDrawdown} hint="Largest peak-to-trough decline" />
        <Rate label="Current drawdown" value={currentDrawdown} hint="Below the high for this period" />
        <StatCard label="Annualized volatility" value={percent(volatility)}>
          <CardDescription>Based on weekly returns</CardDescription>
        </StatCard>
        <StatCard label="Recovery time"
          value={unrecovered ? "Ongoing" : recoveryDays === null ? "—" : `${recoveryDays} days`}>
          <CardDescription>From the peak before the largest decline</CardDescription>
        </StatCard>
      </div>
      <WeeklyChart metrics={metrics} risk />
    </>
  )
}

function Income({ metrics, currency }: Props) {
  const { income } = metrics
  const money = (value: number | null) => value === null ? "—" : formatCurrency(value, currency)
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Net dividends" value={money(income.net)}>
          <CardDescription>{money(income.withheld)} withheld in this period</CardDescription>
        </StatCard>
        <StatCard label="Monthly average" value={money(income.averageMonthly)}>
          <CardDescription>Includes partial months</CardDescription>
        </StatCard>
        <StatCard label="Trailing 12-month income" value={money(income.ttm)}>
          <CardDescription>Net dividends over the last year</CardDescription>
        </StatCard>
        <Rate label="Dividend growth" value={income.growth} hint="Last 12 months vs. previous 12" />
      </div>
      {income.bySymbol.length > 0 && (
        <div className={metrics.yearly.length > 1 ? "grid gap-4 xl:grid-cols-2" : undefined}>
          <Panel title="Monthly dividends" description="Net of withholding tax, grouped by recorded date.">
            <HistoryChart series="income" label="Net dividends" currency={currency}
              data={metrics.monthly.map(({ month, income }) => ({ date: month, value: income }))} />
          </Panel>
          {metrics.yearly.length > 1 && (
            <DividendIncomeChart currency={currency}
              data={metrics.yearly.map(({ year, income }) => ({ year, amount: income }))} />
          )}
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Income by asset" description={`Account currencies shown alongside net dividends in ${currency}.`}>
          {income.bySymbol.length === 0 ? (
            <CardDescription>No dividends recorded in this period.</CardDescription>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Asset</TableHead>
                  <TableHead>Currency</TableHead>
                  <TableHead className="text-right">Net ({currency})</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {income.bySymbol.map((row) => (
                  <TableRow key={`${row.symbol}-${row.currency}`}>
                    <TableCell className="font-medium">{row.symbol}</TableCell>
                    <TableCell>{row.currency}</TableCell>
                    <TableCell className="text-right tabular-nums">{money(row.amount)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Panel>
        <Panel title="Trailing 12-month yield"
          description="Net dividends over the last 12 months, independent of the selected period.">
          <dl className="divide-y">
            {[
              ["On current market value", percent(income.ttmYield)],
              ["On average market value", percent(income.ttmYieldOnAverageValue)],
              ["On current cost basis", percent(income.yieldOnCost)],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4 py-3">
                <dt>{label}</dt>
                <dd className="font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <CardDescription>Accrued interest and distributions retained inside a fund are excluded.</CardDescription>
        </Panel>
      </div>
    </>
  )
}

export function PerformanceContent({ tab, ...props }: Props & { tab: "returns" | "risk" | "income" }) {
  if (tab === "income") return <Income {...props} />
  if (tab === "risk") return <Risk metrics={props.metrics} />
  return <Returns {...props} />
}
