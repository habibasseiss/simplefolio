"use client"

import type { ActionResult } from "@/actions/types"
import { useActionState } from "react"

/** A server action as a form's state, with field and form errors apart. */
export function useFormAction(
  action: (prev: ActionResult, formData: FormData) => Promise<ActionResult>,
) {
  const [state, formAction, isPending] = useActionState(action, { ok: true })
  const fieldErrors = state.ok ? undefined : state.fieldErrors
  return {
    formAction,
    isPending,
    errors: fieldErrors ?? {},
    /** Set only when no field explains the failure. */
    formError: state.ok || fieldErrors ? undefined : state.error,
  }
}
