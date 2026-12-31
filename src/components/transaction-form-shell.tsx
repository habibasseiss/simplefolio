"use client"

import {
  AccountField,
  FormError,
  FormField,
  toDateInputValue,
} from "@/components/form-field"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { useFormAction } from "@/hooks/use-form-action"
import type { ComponentProps, ReactNode } from "react"

/**
 * What every transaction form shares: the account, the notes, the form error
 * and the submit button. `children` are the fields in between.
 */
export function TransactionFormShell({
  form,
  accounts,
  defaultAccountId,
  defaultNotes,
  submitLabel = "Save",
  children,
}: {
  form: ReturnType<typeof useFormAction>
  accounts?: { id: string; name: string }[]
  defaultAccountId?: string
  defaultNotes?: string | null
  submitLabel?: string
  children: ReactNode
}) {
  const { formAction, isPending, errors, formError } = form
  return (
    <form action={formAction} className="flex flex-col gap-6">
      <AccountField
        accounts={accounts}
        defaultAccountId={defaultAccountId}
        errors={errors.accountId}
      />

      {children}

      <FormField id="notes" label="Notes (optional)" errors={errors.notes}>
        <Input
          id="notes"
          name="notes"
          placeholder="Any additional notes"
          defaultValue={defaultNotes ?? ""}
        />
      </FormField>

      <FormError message={formError} />

      <Button type="submit" disabled={isPending} className="w-fit">
        {isPending ? "Saving…" : submitLabel}
      </Button>
    </form>
  )
}

export function DateField({
  defaultValue,
  errors,
}: {
  defaultValue?: Date | string
  errors?: string[]
}) {
  return (
    <FormField id="date" label="Date" errors={errors}>
      <Input
        id="date"
        name="date"
        type="date"
        defaultValue={toDateInputValue(defaultValue)}
        required
      />
    </FormField>
  )
}

/** A labelled number input whose `id` is also the name it is sent under. */
export function NumberField({
  id,
  label,
  errors,
  ...input
}: ComponentProps<typeof Input> & {
  id: string
  label: string
  errors?: string[]
}) {
  return (
    <FormField id={id} label={label} errors={errors}>
      <Input id={id} name={id} type="number" {...input} />
    </FormField>
  )
}

/** A sale's cost is often a tax, and the label says so. */
export function feeLabel(type: string) {
  return type === "SELL" ? "Fee / Tax (optional)" : "Fee (optional)"
}
