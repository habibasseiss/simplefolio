"use client"

import * as React from "react"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { FireAssumptions } from "@/domain/fire/fire.types"

export function AssumptionsCard({
  assumptions,
  onChange,
}: {
  assumptions: FireAssumptions
  onChange: (key: keyof FireAssumptions, value: string) => void
}) {
  return (
    <Card className="h-fit xl:sticky xl:top-20">
      <CardHeader>
        <CardTitle>Assumptions</CardTitle>
        <CardDescription>Adjust model inputs</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <NumberField
          label="Annual Expenses"
          value={assumptions.annualExpenses}
          onChange={(value) => onChange("annualExpenses", value)}
        />
        <NumberField
          label="Monthly Savings"
          value={assumptions.monthlySavings}
          onChange={(value) => onChange("monthlySavings", value)}
        />
        <NumberField
          label="Expected Return %"
          value={assumptions.expectedReturnPct}
          onChange={(value) => onChange("expectedReturnPct", value)}
        />
        <NumberField
          label="Inflation %"
          value={assumptions.inflationPct}
          onChange={(value) => onChange("inflationPct", value)}
        />
        <NumberField
          label="Current Age"
          value={assumptions.currentAge}
          onChange={(value) => onChange("currentAge", value)}
        />
      </CardContent>
    </Card>
  )
}

function NumberField({
  label,
  value,
  onChange,
}: {
  label: string
  value: number
  onChange: (value: string) => void
}) {
  const id = React.useId()
  // Holds the typed text while focused, so partial input such as "1." survives.
  const [draft, setDraft] = React.useState<string | null>(null)

  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        value={draft ?? String(value)}
        onFocus={() => {
          setDraft(String(value))
        }}
        onBlur={() => {
          setDraft(null)
        }}
        onChange={(event) => {
          setDraft(event.target.value)
          onChange(event.target.value)
        }}
      />
    </div>
  )
}
