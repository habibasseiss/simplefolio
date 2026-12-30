import { Suspense } from "react"

import { CurrencyToggle } from "@/components/currency-toggle"
import { getDisplayCurrencies } from "@/lib/display-currencies"

/** The currency switch, shown only when there is something to switch to. */
export function CurrencyActions({ currency }: { currency: string }) {
  const currencies = getDisplayCurrencies()
  if (currencies.length <= 1) return null

  return (
    <Suspense>
      <CurrencyToggle
        currencies={currencies}
        activeCurrency={currency}
      />
    </Suspense>
  )
}
