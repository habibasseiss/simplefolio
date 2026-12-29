import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { formatCurrency } from "@/lib/format"

export function CurrencyAllocation({
  amounts,
  totalValue,
  currency,
}: {
  amounts: { currency: string; value: number }[] | null
  totalValue: number
  currency: string
}) {
  const segments = amounts?.map((amount, i) => ({
    ...amount,
    pct: (amount.value / totalValue) * 100,
    backgroundColor: `var(--chart-${(i % 5) + 1})`,
  }))

  return (
    <Card>
      <CardHeader>
        <CardTitle>Allocation by Account Currency</CardTitle>
      </CardHeader>
      <CardContent>
        {segments ? (
          <>
            <div className="flex h-2.5 overflow-hidden rounded-full" aria-hidden>
              {segments.map(({ currency, pct, backgroundColor }) => (
                <div key={currency} style={{ width: `${pct}%`, backgroundColor }} />
              ))}
            </div>
            <ul className="mt-3 flex flex-wrap justify-between gap-3 tabular-nums">
              {segments.map(({ currency: code, value, pct, backgroundColor }) => (
                <li className="flex items-center gap-2" key={code}>
                  <span className="size-2.5 rounded-full" style={{ backgroundColor }} />
                  <span className="font-medium">{code} {pct.toFixed(1)}%</span>
                  <span className="text-muted-foreground">{formatCurrency(value, currency)}</span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>Allocation unavailable because sales exceed purchases in an account currency.</p>
        )}
      </CardContent>
    </Card>
  )
}
