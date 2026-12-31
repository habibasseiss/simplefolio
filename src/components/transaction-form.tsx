"use client"

import type { ActionResult } from "@/actions/types"
import { CheckboxField, FormField, NativeSelect } from "@/components/form-field"
import { SymbolCombobox } from "@/components/symbol-combobox"
import {
  DateField,
  feeLabel,
  NumberField,
  TransactionFormShell,
} from "@/components/transaction-form-shell"
import type { Transaction } from "@/domain/transaction/transaction.types"
import { TRANSACTION_TYPES } from "@/domain/transaction/transaction.types"
import { useFormAction } from "@/hooks/use-form-action"
import { useState } from "react"

interface TransactionFormProps {
  action: (prev: ActionResult, formData: FormData) => Promise<ActionResult>
  defaultValues?: Partial<Transaction>
  accounts?: { id: string; name: string }[]
  defaultAccountId?: string
  submitLabel?: string
  nraTaxRate?: number | null
}

export function TransactionForm({
  action,
  defaultValues = {},
  accounts,
  defaultAccountId,
  submitLabel,
  nraTaxRate,
}: TransactionFormProps) {
  const form = useFormAction(action)
  const { errors } = form
  const [selectedType, setSelectedType] = useState(
    defaultValues.type ?? "BUY",
  )

  return (
    <TransactionFormShell
      form={form}
      accounts={accounts}
      defaultAccountId={defaultAccountId}
      defaultNotes={defaultValues.notes}
      submitLabel={submitLabel}
    >
      <FormField id="type" label="Type" errors={errors.type}>
        <NativeSelect
          id="type"
          name="type"
          value={selectedType}
          onChange={(e) => setSelectedType(e.target.value as typeof selectedType)}
        >
          {TRANSACTION_TYPES.map((t) => (
            <option key={t} value={t}>
              {t.charAt(0) + t.slice(1).toLowerCase()}
            </option>
          ))}
        </NativeSelect>
      </FormField>

      <FormField id="symbol" label="Symbol / ISIN" errors={errors.symbol}>
        <SymbolCombobox defaultValue={defaultValues.symbol} />
      </FormField>

      <DateField defaultValue={defaultValues.date} errors={errors.date} />

      <div className="grid grid-cols-2 gap-4">
        <NumberField
          id="quantity"
          label="Quantity"
          errors={errors.quantity}
          step="any"
          min="0"
          placeholder="0"
          defaultValue={defaultValues.quantity}
          required
        />
        <NumberField
          id="unitPrice"
          label="Unit Price"
          errors={errors.unitPrice}
          step="any"
          min="0"
          placeholder="0.00"
          defaultValue={defaultValues.unitPrice}
          required
        />
      </div>

      <NumberField
        id="fee"
        label={feeLabel(selectedType)}
        errors={errors.fee}
        step="any"
        min="0"
        placeholder="0.00"
        defaultValue={defaultValues.fee ?? 0}
      />

      <TypeOptions
        type={selectedType}
        nraTaxRate={nraTaxRate}
        defaultValues={defaultValues}
      />
    </TransactionFormShell>
  )
}

/** The checkbox that only applies to the selected type. */
function TypeOptions({
  type,
  nraTaxRate,
  defaultValues,
}: {
  type: string
  nraTaxRate?: number | null
  defaultValues: Partial<Transaction>
}) {
  if (type === "DIVIDEND" && nraTaxRate != null) {
    return (
      <CheckboxField
        id="applyNraTax"
        value={nraTaxRate}
        label={<>Apply NRA tax withholding ({(nraTaxRate * 100).toFixed(0)}%)</>}
        defaultChecked={defaultValues.nraTax != null}
      />
    )
  }
  if (type !== "BUY") return null
  return (
    <CheckboxField
      id="reinvestDividends"
      label="Reinvest dividends (DRIP)"
      defaultChecked={defaultValues.reinvestDividends ?? false}
    />
  )
}
