import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { PerformanceFilters } from "./performance-filters"
import { defined } from "@/domain/required";

const { push } = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams("tab=risk&period=1Y&currency=BRL&account=broker"),
}))

it("preserves the period and display currency when switching views or grouping accounts", () => {
  render(<PerformanceFilters accounts={[{ id: "broker", name: "Broker", currency: "USD" }]}
    tab="risk" period="1Y" filter={{ accountId: "broker" }} />)
  expect(screen.getByRole("link", { name: "risk" })).toHaveAttribute("aria-current", "page")
  const income = new URL(defined(screen.getByRole("link", { name: "income" }).getAttribute("href")), "http://localhost")
  expect(Object.fromEntries(income.searchParams)).toEqual({
    tab: "income", account: "broker", period: "1Y", currency: "BRL",
  })
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "currency:USD" } })
  const group = new URL(push.mock.calls[0]?.[0], "http://localhost")
  expect(Object.fromEntries(group.searchParams)).toEqual({
    tab: "risk", accountCurrency: "USD", period: "1Y", currency: "BRL",
  })
})
