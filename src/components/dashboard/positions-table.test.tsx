import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it } from "vitest"

import type { Holding } from "@/domain/portfolio/holdings"
import { PositionsTable } from "./positions-table"

it("starts with five positions and opens the full holdings table on request", async () => {
  const user = userEvent.setup()
  const holdings = Array.from({ length: 6 }, (_, i): Holding => ({
    symbol: "Stock" + (i + 1),
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    name: null,
    shares: 1,
    price: 100,
    value: 100,
    cost: 100,
    averageCost: 100,
    pnl: 0,
    pnlPct: 0,
  }))
  render(<PositionsTable holdings={holdings} currency="USD" totalValue={600} />)
  expect(screen.getAllByRole("link")).toHaveLength(5)
  expect(screen.queryByText("Avg Cost")).toBeNull()
  await user.click(screen.getByRole("button", { name: "View all details" }))
  expect(screen.getByRole("link", { name: "Stock6" })).toBeTruthy()
  expect(screen.getByText("Avg Cost")).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Show summary" }))
  expect(screen.queryByText("Stock6")).toBeNull()
})
