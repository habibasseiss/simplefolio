import { expect, it } from "vitest"
import { performanceFilters } from "../performance-filters"

const accounts = [{ id: "a", currency: "BRL", name: "Savings" }, { id: "b", currency: "USD", name: "Broker" }]

it("keeps account currency separate from display currency", () => {
  expect(performanceFilters({ tab: "income", accountCurrency: "BRL", period: "YTD", currency: "USD" }, accounts))
    .toEqual({ tab: "income", period: "YTD", filter: { accountCurrency: "BRL" } })
})

it("prefers a specific account and ignores unrecognized or repeated parameters", () => {
  expect(performanceFilters({ account: "b", accountCurrency: "BRL" }, accounts).filter).toEqual({ accountId: "b" })
  expect(performanceFilters({ period: ["1M", "1Y"], account: "unknown", tab: "invalid" }, accounts))
    .toEqual({ tab: "returns", period: "ALL", filter: {} })
})
