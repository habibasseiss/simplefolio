import { useState } from "react"
import type { FireInputs } from "@/domain/fire/exposure"
import {
  LEGACY_KEY,
  STORAGE_KEY,
  restore,
  type Scenario,
  type Workspace,
} from "./saved-assumptions"

/** The active and saved plans, kept in browser storage when it works. */
export function useWorkspace(inputs: FireInputs) {
  const [workspace, setWorkspace] = useState(() => {
    try {
      return restore(localStorage.getItem(STORAGE_KEY), localStorage.getItem(LEGACY_KEY), inputs)
    } catch {
      return restore(null, null, inputs)
    }
  })
  const [persisted, setPersisted] = useState(true)

  function save(next: Workspace) {
    setWorkspace(next)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      setPersisted(true)
    } catch {
      setPersisted(false)
    }
  }
  const change = (patch: Partial<Scenario>) =>
    save({ saved: workspace.saved, active: { ...workspace.active, ...patch } })

  return { workspace, persisted, save, change }
}
