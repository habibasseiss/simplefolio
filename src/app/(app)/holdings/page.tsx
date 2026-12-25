import { EmptyState } from "@/components/empty-state"
import { SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { Card } from "@/components/ui/card"
import { findSymbolNames } from "@/data/symbols"
import { findTradedInstruments } from "@/data/transactions"
import { getCurrentUserId } from "@/data/user"
import { splitByPosition } from "@/domain/portfolio/holdings"
import {
  ArrowRightIcon,
  LandmarkIcon,
  LayersIcon,
  TrendingUpIcon,
} from "lucide-react"
import Link from "next/link"

export default async function HoldingsPage() {
  const symbols = await findTradedInstruments(getCurrentUserId())
  const symbolNameMap = await findSymbolNames(symbols.map((s) => s.symbol))

  const { active, zeroed } = splitByPosition(symbols)

  const bonds = active.filter((s) => s.instrumentType === "BOND")
  const stocks = active.filter((s) => s.instrumentType === "EQUITY")

  // Group bonds by provider for section headings
  const bondsByProvider = bonds.reduce<Record<string, typeof bonds>>((acc, s) => {
    if (!acc[s.instrumentProvider]) acc[s.instrumentProvider] = []
    acc[s.instrumentProvider].push(s)
    return acc
  }, {})

  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">Holdings</h1>
      </SetHeader>

      {symbols.length === 0 ? (
        <EmptyState
          icon={TrendingUpIcon}
          title="No holdings yet"
          description="Add buy transactions to an account to see your holdings here."
        />
      ) : (
        <div className="space-y-8">
          <section>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Link href="/holdings/all">
                <Card className="h-full transition-colors hover:bg-muted/50">
                  <div className="flex items-center justify-between gap-2 px-4">
                    <div className="flex items-center gap-2">
                      <LayersIcon className="size-4 text-muted-foreground" />
                      <span className="text-base font-semibold">All Holdings</span>
                    </div>
                    <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
                  </div>
                </Card>
              </Link>
              {stocks.map(({ symbol }) => (
                <Link key={symbol} href={`/symbol/${symbol}`}>
                  <Card className="h-full transition-colors hover:bg-muted/50">
                    <div className="flex items-center gap-2 px-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-base font-semibold">{symbol}</p>
                        {symbolNameMap.get(symbol) && (
                          <p className="text-xs text-muted-foreground mt-0.5 truncate">
                            {symbolNameMap.get(symbol)}
                          </p>
                        )}
                      </div>
                      <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
                    </div>
                  </Card>
                </Link>
              ))}
            </div>
          </section>

          {Object.entries(bondsByProvider).map(([provider, providerBonds]) => (
            <section key={provider}>
              <div className="flex items-center gap-2 mb-4">
                <LandmarkIcon className="size-4 text-muted-foreground" />
                <h2 className="text-sm font-medium text-muted-foreground">
                  {/* Use name from Symbol table once available, fall back to provider ID */}
                  {provider === "TESOURO" ? "Tesouro Direto" : provider}
                </h2>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {providerBonds.map(({ symbol }) => {
                  const name = symbolNameMap.get(symbol)
                  return (
                    <Link key={symbol} href={`/symbol/${symbol}`}>
                      <Card className="h-full transition-colors hover:bg-muted/50">
                        <div className="flex items-center gap-2 px-4">
                          <p className="min-w-0 flex-1 truncate text-base font-semibold">{name ?? symbol}</p>
                          <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
                        </div>
                      </Card>
                    </Link>
                  )
                })}
              </div>
            </section>
          ))}

          {zeroed.length > 0 && (
            <section>
              <div className="mb-4">
                <h2 className="text-sm font-medium text-muted-foreground">
                  Zeroed positions
                </h2>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {zeroed.map(({ symbol }) => {
                  const name = symbolNameMap.get(symbol)
                  return (
                    <Link key={symbol} href={`/symbol/${symbol}`}>
                      <Card className="h-full border-dashed bg-muted/20 transition-colors hover:bg-muted/50">
                        <div className="flex items-center gap-2 px-4">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-base font-semibold">
                              {name ?? symbol}
                            </p>
                            {name && (
                              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                {symbol}
                              </p>
                            )}
                          </div>
                          <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
                        </div>
                      </Card>
                    </Link>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </Page>
  )
}
