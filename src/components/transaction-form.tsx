"use client"

import type { ActionResult } from "@/actions/types"
import {
  AccountField,
  CheckboxField,
  FormError,
  FormField,
  NativeSelect,
  toDateInputValue,
} from "@/components/form-field"
import { SymbolCombobox } from "@/components/symbol-combobox"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { Transaction } from "@/domain/transaction/transaction.types"
import { TRANSACTION_TYPES } from "@/domain/transaction/transaction.types"
import { useActionState, useState } from "react"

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
  defaultValues,
  accounts,
  defaultAccountId,
  submitLabel = "Save",
  nraTaxRate,
}: TransactionFormProps) {
  const [state, formAction, isPending] = useActionState(action, {})
  const errors = state.fieldErrors
  const [selectedType, setSelectedType] = useState(
    defaultValues?.type ?? "BUY",
  )

  return (
    <form action={formAction} className="flex flex-col gap-6">
      <AccountField
        accounts={accounts}
        defaultAccountId={defaultAccountId}
        errors={errors?.accountId}
      />

      <FormField id="type" label="Type" errors={errors?.type}>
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

      <FormField id="symbol" label="Symbol / ISIN" errors={errors?.symbol}>
        <SymbolCombobox defaultValue={defaultValues?.symbol} />
      </FormField>

      <FormField id="date" label="Date" errors={errors?.date}>
        <Input
          id="date"
          name="date"
          type="date"
          defaultValue={toDateInputValue(defaultValues?.date)}
          required
        />
      </FormField>

      <div className="grid grid-cols-2 gap-4">
        <FormField id="quantity" label="Quantity" errors={errors?.quantity}>
          <Input
            id="quantity"
            name="quantity"
            type="number"
            step="any"
            min="0"
            placeholder="0"
            defaultValue={defaultValues?.quantity}
            required
          />
        </FormField>

        <FormField id="unitPrice" label="Unit Price" errors={errors?.unitPrice}>
          <Input
            id="unitPrice"
            name="unitPrice"
            type="number"
            step="any"
            min="0"
            placeholder="0.00"
            defaultValue={defaultValues?.unitPrice}
            required
          />
        </FormField>
      </div>

      <FormField
        id="fee"
        label={selectedType === "SELL" ? "Fee / Tax (optional)" : "Fee (optional)"}
        errors={errors?.fee}
      >
        <Input
          id="fee"
          name="fee"
          type="number"
          step="any"
          min="0"
          placeholder="0.00"
          defaultValue={defaultValues?.fee ?? 0}
        />
      </FormField>

      {selectedType === "DIVIDEND" && nraTaxRate != null && (
        <CheckboxField
          id="applyNraTax"
          value={nraTaxRate}
          label={<>Apply NRA tax withholding ({(nraTaxRate * 100).toFixed(0)}%)</>}
          defaultChecked={defaultValues?.nraTax != null}
        />
      )}

      {selectedType === "BUY" && (
        <CheckboxField
          id="reinvestDividends"
          label="Reinvest dividends (DRIP)"
          defaultChecked={defaultValues?.reinvestDividends ?? false}
        />
      )}

      <FormField id="notes" label="Notes (optional)" errors={errors?.notes}>
        <Input
          id="notes"
          name="notes"
          placeholder="Any additional notes"
          defaultValue={defaultValues?.notes ?? ""}
        />
      </FormField>

      <FormError message={state.error} />

      <Button type="submit" disabled={isPending} className="w-fit">
        {isPending ? "Saving…" : submitLabel}
      </Button>
    </form>
  )
}
