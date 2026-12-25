import { getCurrencyLocale } from "@/lib/format"

export function currencyFormatter(currency: string) {
  return new Intl.NumberFormat(getCurrencyLocale(currency), {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  })
}

export function yearLabelFormatter(label: unknown) {
  return `Year ${String(label)}`
}

export function sanitizeMoney(value: number) {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}
