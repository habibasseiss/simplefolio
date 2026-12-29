import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { expect, it } from "vitest"
import type { ExposureOverrides } from "@/domain/fire/exposure"
import { ExposurePanel } from "../exposure-panel"

function Example() {
  const [overrides, setOverrides] = useState<ExposureOverrides>({})
  return (
    <ExposurePanel
      currency="USD"
      holdings={[{ symbol: "ABC", instrumentType: "EQUITY", value: 100, name: "Balanced Fund" }]}
      overrides={overrides}
      onChange={setOverrides}
    />
  )
}

it("recalculates exposure when changing and clearing a symbol override", () => {
  render(<Example />)
  fireEvent.click(screen.getByText(/Review classifications/))
  const select = screen.getByRole("combobox", { name: "Exposure for ABC" })
  fireEvent.change(select, { target: { value: "bonds" } })
  expect(screen.getByText(/Illustrative annual volatility of 7.0%/)).toBeTruthy()
  fireEvent.change(select, { target: { value: "" } })
  expect(screen.getByText(/Classify all priced holdings/)).toBeTruthy()
})
