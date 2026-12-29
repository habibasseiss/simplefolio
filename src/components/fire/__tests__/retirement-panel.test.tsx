import { fireEvent, render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { DEFAULT_PLAN } from "@/domain/fire/model"
import { simulate } from "@/domain/fire/simulation"
import { RetirementPanel } from "../retirement-panel"

vi.mock("../projection-band", () => ({ ProjectionBand: () => null }))

it("distinguishes full-horizon coverage from annual income and lets users switch strategy", () => {
  const plan = {
    ...DEFAULT_PLAN,
    annualExpenses: 30_000,
    currentAge: 60,
    retirementAge: 60,
    endAge: 62,
    pensionAge: 61,
    pensionAnnual: 30_000,
    crashPct: 100,
  }
  const onChange = vi.fn()
  render(
    <RetirementPanel
      plan={plan}
      result={simulate(100_000, plan)}
      currency="USD"
      year={2030}
      onChange={onChange}
    />,
  )
  expect(screen.getByText(/First essential spending gap/)).toHaveTextContent("$24,000 at age 60")
  expect(screen.getByText(/100.0% of paths end/)).toBeInTheDocument()
  const first = screen.getByRole("row", { name: /^2030 / })
  const second = screen.getByRole("row", { name: /^2031 / })
  expect(within(first).getByText("0.0%")).toBeInTheDocument()
  expect(within(second).getByText("100.0%")).toBeInTheDocument()
  expect(screen.queryByRole("row", { name: /^2032 / })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Guardrails" }))
  expect(onChange).toHaveBeenCalledWith({ strategy: "guardrails" })
})
