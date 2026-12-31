"use client"

import { batchImportAction } from "@/actions/batch-import.actions"
import { SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { Button } from "@/components/ui/button"
import type { CsvRowOrderOption } from "@/domain/transaction/csv"
import type { BatchImportResult } from "@/services/import"
import { Loader2Icon, UploadIcon } from "lucide-react"
import { type RefObject, useRef, useState, useTransition } from "react"
import { ImportResult } from "./import-result"

const EXAMPLE_CSV = `type,symbol,date,quantity,currency,unitPrice,fee,nraTax,account,reinvestDividends,isDrip
BUY,VT,2025-11-17,7.19580283,USD,138.9699,0.0,,Schwab,true,false`

export default function BatchImportPage() {
  const [result, setResult] = useState<BatchImportResult | null>(null)
  const [rowOrder, setRowOrder] = useState<CsvRowOrderOption>("auto")
  const [isPending, startTransition] = useTransition()
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  function handleImport() {
    const csv = textareaRef.current?.value ?? ""
    if (!csv.trim()) return
    setResult(null)
    startTransition(async () => {
      const res = await batchImportAction(csv, rowOrder)
      setResult(res)
    })
  }

  return (
    <Page>
      <SetHeader back="/settings">
        <h1 className="text-base font-medium">Batch Import</h1>
      </SetHeader>

      <div className="flex flex-col gap-6 max-w-3xl w-full">
        <p className="text-sm text-muted-foreground">
          Paste a CSV with your transactions below. The{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">account</code>{" "}
          column must match an existing account name (case-insensitive). If no
          match is found a new account is created using the provided{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">currency</code>.
        </p>

        <CsvField textareaRef={textareaRef} />

        <RowOrderField value={rowOrder} onChange={setRowOrder} />

        <Button
          onClick={handleImport}
          disabled={isPending}
          className="self-start"
        >
          {isPending ? (
            <Loader2Icon className="size-4 animate-spin" />
          ) : (
            <UploadIcon className="size-4" />
          )}
          {isPending ? "Importing…" : "Import"}
        </Button>

        {result && <ImportResult result={result} />}
      </div>
    </Page>
  )
}

function CsvField({
  textareaRef,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          CSV Data
        </p>
        <p className="text-xs text-muted-foreground">
          Required columns:{" "}
          <code className="rounded bg-muted px-1 text-xs">
            type, symbol, date, quantity, currency, unitPrice, fee, account
          </code>
        </p>
      </div>
      <textarea
        ref={textareaRef}
        defaultValue={EXAMPLE_CSV}
        spellCheck={false}
        className="min-h-48 w-full rounded-lg border bg-background px-3 py-2 font-mono text-sm resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        placeholder="Paste CSV here…"
      />
    </div>
  )
}

function RowOrderField({
  value,
  onChange,
}: {
  value: CsvRowOrderOption
  onChange: (value: CsvRowOrderOption) => void
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label
        htmlFor="csv-row-order"
        className="text-xs font-medium text-muted-foreground uppercase tracking-wide"
      >
        Row Order
      </label>
      <select
        id="csv-row-order"
        value={value}
        onChange={(event) =>
          onChange(event.target.value as CsvRowOrderOption)
        }
        className="w-full max-w-md rounded-lg border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <option value="auto">
          Auto (detect multi-day exports; requires explicit order for
          ambiguous same-day trades)
        </option>
        <option value="oldest-first">
          Oldest first (chronological recorded order)
        </option>
        <option value="newest-first">
          Newest first (Simplefolio CSV export order)
        </option>
      </select>
    </div>
  )
}
