import { render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { computePerformance } from "@/domain/performance"
import { PerformanceContent } from "./performance-content"

vi.mock("./history-chart", () => ({
  HistoryChart: ({ label }: { label: string }) => <div aria-label={label} />,
}))

const empty = computePerformance(
  { transactions: [], holdings: [], prices: new Map(), rateOf: () => 1 },
  "ALL",
  new Date("2026-03-01"),
)

it("distinguishes zero returns from missing observations in the calendar", () => {
  const metrics = {
    ...empty,
    yearly: [{ year: "2026", income: 0, twr: 0.04 }],
    monthly: [
      { month: "2026-01", twr: 0, contributions: 10, income: 0 },
      { month: "2026-02", twr: null, contributions: 0, income: 0 },
      { month: "2026-03", twr: 0.04, contributions: 0, income: 0 },
    ],
  }
  render(<PerformanceContent tab="returns" metrics={metrics} currency="USD" />)
  const cells = within(screen.getByRole("table")).getAllByRole("cell")
  expect(cells[1]).toHaveTextContent("0.00%")
  expect(cells[2]).toHaveTextContent("—")
  expect(cells[3]).toHaveTextContent("4.00%")
  expect(cells[4]).toBeEmptyDOMElement()
})

it("shows ongoing recovery only when a decline actually occurred", () => {
  const { rerender } = render(<PerformanceContent tab="risk" metrics={empty} currency="USD" />)
  expect(screen.queryByText("Ongoing")).not.toBeInTheDocument()
  rerender(<PerformanceContent tab="risk" metrics={{ ...empty, maxDrawdown: -0.2 }} currency="USD" />)
  expect(screen.getByText("Ongoing")).toBeInTheDocument()
  expect(screen.getByText("-20.00%")).toBeInTheDocument()
})

it("labels the account currency separately from the dividend display currency", () => {
  const income = {
    ...empty.income,
    bySymbol: [{ symbol: "ACME", currency: "BRL", amount: 75 }],
    net: 75,
    ttm: 100,
    ttmYield: 0.012,
  }
  render(<PerformanceContent tab="income" metrics={{ ...empty, income }} currency="USD" />)
  const table = screen.getByRole("table")
  expect(table).toHaveTextContent("BRL")
  expect(table).toHaveTextContent("$75.00")
  expect(screen.getByText("$100.00")).toBeInTheDocument()
  expect(screen.getByText("1.20%")).toBeInTheDocument()
})
