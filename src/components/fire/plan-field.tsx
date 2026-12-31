import { useState } from "react"
import { Input } from "@/components/ui/input"
import type { Plan } from "@/domain/fire/model"

export const selectClass = "w-full min-w-0 rounded-md border bg-background px-2 py-2 text-sm"

export function Field({
  label,
  value,
  min,
  max,
  onChange,
  step = 0.01,
  slider,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (value: number) => void
  slider?: { max: number; step: number }
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const invalid =
    draft !== null &&
    (!draft ||
      Number(draft) < min ||
      Number(draft) > max ||
      (step === 1 && !Number.isInteger(Number(draft))))
  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5 text-xs font-medium">
        {label}
        <Input
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft ?? Number(value.toFixed(2))}
          aria-invalid={invalid}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur()
          }}
          onBlur={() => {
            if (draft !== null && !invalid) onChange(Number(draft))
            setDraft(null)
          }}
        />
      </label>
      {invalid && (
        <small role="alert">
          Enter {min} to {max}. Invalid edits revert.
        </small>
      )}
      {slider && (
        <input
          type="range"
          aria-label={label + " slider"}
          min={min}
          max={Math.max(slider.max, value)}
          step={slider.step}
          value={value}
          className="h-3 w-full cursor-pointer accent-primary"
          onChange={(e) => onChange(Number(e.target.value))}
        />
      )}
    </div>
  )
}

/** A `Field` bound to one numeric value of the plan. */
export function PlanField({
  plan,
  update,
  name,
  min,
  max,
  ...field
}: {
  plan: Plan
  update: (patch: Partial<Plan>) => void
  name: Exclude<keyof Plan, "strategy">
  label: string
  min: number
  max: number
  step?: number
  slider?: { max: number; step: number }
}) {
  return (
    <Field
      {...field}
      min={min}
      max={max}
      value={plan[name]}
      onChange={(v) => update({ [name]: v })}
    />
  )
}
