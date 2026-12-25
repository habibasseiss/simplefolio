import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import type { ComponentProps, ReactNode } from "react"

/** Label, control and first validation error. `id` is the control's id. */
export function FormField({
  id,
  label,
  errors,
  children,
}: {
  id: string
  label: ReactNode
  errors?: string[]
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      <FormError message={errors?.[0]} />
    </div>
  )
}

export function FormError({ message }: { message?: string }) {
  if (!message) return null
  return <p className="text-sm text-destructive">{message}</p>
}

export function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <select
      className={cn(
        "flex h-9 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
      {...props}
    />
  )
}

export function CheckboxField({
  id,
  label,
  value,
  defaultChecked,
}: {
  id: string
  /** Sent when checked; browsers default to "on". */
  value?: number
  label: ReactNode
  defaultChecked: boolean
}) {
  return (
    <div className="flex items-center gap-2">
      <input
        type="checkbox"
        id={id}
        name={id}
        value={value}
        className="size-4 rounded border-input accent-primary"
        defaultChecked={defaultChecked}
      />
      <Label htmlFor={id}>{label}</Label>
    </div>
  )
}

/** Hidden when there is no choice; the form then keeps its current account. */
export function AccountField({
  accounts,
  defaultAccountId,
  errors,
}: {
  accounts?: { id: string; name: string }[]
  defaultAccountId?: string
  errors?: string[]
}) {
  if (!accounts || accounts.length < 2) return null
  return (
    <FormField id="accountId" label="Account" errors={errors}>
      <NativeSelect id="accountId" name="accountId" defaultValue={defaultAccountId}>
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.name}
          </option>
        ))}
      </NativeSelect>
    </FormField>
  )
}

/** Value for `<input type="date">`. */
export function toDateInputValue(date: Date | string | undefined) {
  if (!date) return ""
  return new Date(date).toISOString().slice(0, 10)
}
