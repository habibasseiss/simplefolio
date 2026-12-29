import { describe, expect, it, vi } from "vitest"
import type { TransactionRow } from "@/data/transactions"
import { fetchUsdRate } from "@/integrations/yahoo"
import { fireInputs } from "../fire"
import { CurrencyConverter } from "../fx"
import type { Portfolio } from "../portfolio"

vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }))
vi.mock("@/integrations/yahoo")

const now = new Date("2026-01-01")
const buy = {
  type: "BUY",
  date: new Date("2025-12-02"),
  account: { currency: "BRL" },
  symbol: "ABC",
  fee: 0,
  quantity: 3,
  unitPrice: 500,
} as TransactionRow

function portfolio(converter: CurrencyConverter): Portfolio {
  return {
    currency: converter.target,
    converter,
    rateOf: converter.rateOf,
    prices: new Map(),
    transactions: [buy],
    allTransactions: [buy],
    warnings: [],
    holdings: [],
  }
}

describe("FIRE planner inputs", () => {
  it("keeps savings in USD and prices the starting portfolio in the effective currency", async () => {
    const data = portfolio(
      new CurrencyConverter(
        "BRL",
        new Map([
          ["USD", 1],
          ["BRL", 5],
        ]),
      ),
    )
    data.holdings = [
      {
        name: null,
        symbol: "ABC",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        shares: 3,
        price: 600,
        cost: 1500,
        averageCost: 500,
        value: 1800,
        pnl: 300,
        pnlPct: 20,
      },
    ]
    expect(await fireInputs(data, now)).toMatchObject({
      currency: "BRL",
      currentYear: 2026,
      currentMonth: 1,
      currentPortfolio: 1800,
      brlPerUsd: 5,
      displayRate: 5,
      savings: { 3: 100, 6: 50, 12: 25 },
      history: [],
    })
  })

  it("does not invent FX or use partially converted transactions", async () => {
    vi.mocked(fetchUsdRate).mockRejectedValueOnce(new Error("Offline"))
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const data = portfolio(new CurrencyConverter("USD", new Map()))
      data.transactions = []
      expect(await fireInputs(data, now)).toMatchObject({
        brlPerUsd: null,
        savings: { 3: null, 6: null, 12: null },
        history: [],
      })
    } finally {
      error.mockRestore()
    }
  })
})
