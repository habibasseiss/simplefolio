"use client"

import { maybe } from "@/lib/optional"
import { deleteAccountAction } from "@/actions/account.actions"
import { Button } from "@/components/ui/button"
import { Trash2Icon } from "lucide-react"
import { useTransition } from "react"
import { toast } from "sonner"

export function DeleteAccountButton({ accountId }: { accountId: string }) {
  const [isPending, startTransition] = useTransition()

  function handleDelete() {
    if (!confirm("Delete this account and all its transactions? This cannot be undone.")) return
    startTransition(async () => {
      const result = maybe(await deleteAccountAction(accountId))
      if (result?.ok === false) toast.error(result.error)
    })
  }

  return (
    <Button
      type="button"
      variant="outline"
      className="text-destructive hover:text-destructive"
      onClick={handleDelete}
      disabled={isPending}
    >
      <Trash2Icon className="size-4" />
      {isPending ? "Deleting…" : "Delete"}
    </Button>
  )
}
