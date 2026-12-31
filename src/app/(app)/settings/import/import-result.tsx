import { CheckCircle2Icon, XCircleIcon } from "lucide-react"

import type { BatchImportResult } from "@/services/import"

type Rows = BatchImportResult["results"]

export function ImportResult({ result }: { result: BatchImportResult }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-4 rounded-lg border p-4">
        <span className="flex items-center gap-1.5 text-sm text-green-600 dark:text-green-400">
          <CheckCircle2Icon className="size-4" />
          {result.imported} imported
        </span>
        {result.failed > 0 && (
          <span className="flex items-center gap-1.5 text-sm text-destructive">
            <XCircleIcon className="size-4" />
            {result.failed} failed
          </span>
        )}
      </div>

      <ErrorRows rows={result.results} />
      <ImportedRows rows={result.results} />
    </div>
  )
}

function ErrorRows({ rows }: { rows: Rows }) {
  if (!rows.some((r) => r.status === "error")) return null
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5">
      <p className="border-b border-destructive/20 px-4 py-2 text-xs font-medium text-destructive">
        Errors
      </p>
      <ul className="divide-y divide-destructive/10">
        {rows
          .filter((r) => r.status === "error")
          .map((r) => (
            <li key={r.row} className="px-4 py-2 text-sm">
              <span className="font-medium text-muted-foreground">
                Row {r.row}:
              </span>{" "}
              <span className="text-destructive">{r.reason}</span>
              {r.raw && (
                <p className="mt-0.5 font-mono text-xs text-muted-foreground truncate">
                  {r.raw}
                </p>
              )}
            </li>
          ))}
      </ul>
    </div>
  )
}

function ImportedRows({ rows }: { rows: Rows }) {
  if (!rows.some((r) => r.status === "ok")) return null
  return (
    <div className="rounded-lg border">
      <p className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">
        Imported Rows
      </p>
      <ul className="divide-y">
        {rows
          .filter((r) => r.status === "ok")
          .map((r) => (
            <li
              key={r.row}
              className="flex items-center gap-3 px-4 py-2 text-sm"
            >
              <CheckCircle2Icon className="size-4 shrink-0 text-green-600 dark:text-green-400" />
              <span className="font-mono font-medium">{r.symbol}</span>
              <span className="text-muted-foreground">→ {r.account}</span>
              {r.created && (
                <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
                  new account
                </span>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                row {r.row}
              </span>
            </li>
          ))}
      </ul>
    </div>
  )
}
