"use client"

import type { ActionResult } from "@/actions/types"
import { FormError, FormField, NativeSelect } from "@/components/form-field"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useActionState } from "react"
import { DeleteAccountButton } from './delete-account-button'

const CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "CHF", "JPY", "BRL"]

interface AccountFormProps {
  action: (prev: ActionResult, formData: FormData) => Promise<ActionResult>
  defaultValues?: {
    id?: string
    name?: string
    currency?: string
    website?: string | null
  }
  submitLabel?: string
}

export function AccountForm({
  action,
  defaultValues,
  submitLabel = "Save",
}: AccountFormProps) {
  const [state, formAction, isPending] = useActionState(action, {})
  const errors = state.fieldErrors

  return (
    <form action={formAction} className="flex flex-col gap-6 max-w-md">
      <FormField id="name" label="Account Name" errors={errors?.name}>
        <Input
          id="name"
          name="name"
          placeholder="e.g. Brokerage Account"
          defaultValue={defaultValues?.name}
          required
        />
      </FormField>

      <FormField id="currency" label="Currency" errors={errors?.currency}>
        <NativeSelect
          id="currency"
          name="currency"
          defaultValue={defaultValues?.currency ?? "USD"}
          className="w-full"
        >
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </NativeSelect>
      </FormField>

      <FormField id="website" label="Website" errors={errors?.website}>
        <Input
          id="website"
          name="website"
          type="url"
          placeholder="e.g. https://www.chase.com"
          defaultValue={defaultValues?.website ?? ""}
        />
      </FormField>

      <FormError message={state.error} />

      <div className="flex-1 flex items-center gap-2">
        {defaultValues?.id && (
          <DeleteAccountButton accountId={defaultValues.id} />
        )}

        <Button type="submit" disabled={isPending} className="w-fit">
          {isPending ? "Saving…" : submitLabel}
        </Button>
      </div>
    </form>
  )
}
