"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"

import type { FireAssumptions } from "@/domain/fire/fire.types"

const STORAGE_KEY = "simplefolio.fire.assumptions.v1"

const KEYS = [
  "annualExpenses",
  "monthlySavings",
  "expectedReturnPct",
  "inflationPct",
  "currentAge",
  "withdrawalRatePct",
] as const

/** Returns only the finite numbers found; a corrupt value yields nothing. */
export function parseSavedAssumptions(
  saved: string | null,
): Partial<FireAssumptions> {
  const next: Partial<FireAssumptions> = {}
  if (!saved) return next

  try {
    const parsed = JSON.parse(saved) as Record<string, unknown> | null
    for (const key of KEYS) {
      const value = parsed?.[key]
      if (typeof value === "number" && Number.isFinite(value)) {
        next[key] = value
      }
    }
  } catch {
    // Ignored: the next write replaces it.
  }
  return next
}

const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const readSaved = () => window.localStorage.getItem(STORAGE_KEY)

function write(assumptions: FireAssumptions) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(assumptions))
  listeners.forEach((listener) => listener())
}

/**
 * Assumptions kept in localStorage. The server, and hydration, see `initial`;
 * saved values apply right after.
 */
export function useSavedAssumptions(initial: FireAssumptions) {
  const saved = useSyncExternalStore(subscribe, readSaved, () => null)
  const assumptions = useMemo(
    () => ({ ...initial, ...parseSavedAssumptions(saved) }),
    [initial, saved],
  )

  useEffect(() => {
    // Reads storage again: during hydration `assumptions` does not include it
    // yet, and writing that would erase what was saved.
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...initial, ...parseSavedAssumptions(readSaved()) }),
    )
  }, [initial])

  const update = (patch: Partial<FireAssumptions>) =>
    write({ ...assumptions, ...patch })

  return [assumptions, update] as const
}
