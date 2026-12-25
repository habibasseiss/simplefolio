import { Suspense } from "react"

import { CurrencyToggle } from "@/components/currency-toggle"
import { DISPLAY_CURRENCIES } from "@/lib/display-currencies"

/** The currency switch, shown only when there is something to switch to. */
export function CurrencyActions({ currency }: { currency: string }) {
  if (DISPLAY_CURRENCIES.length <= 1) return null

  return (
    <Suspense>
      <CurrencyToggle
        currencies={DISPLAY_CURRENCIES}
        activeCurrency={currency}
      />
    </Suspense>
  )
}
