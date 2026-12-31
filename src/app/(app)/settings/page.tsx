import { ClearCacheButton } from "@/components/clear-cache-button"
import { SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { SyncAllButton } from "@/components/sync-all-button"
import {
  ArrowRightIcon,
  DownloadIcon,
  EraserIcon,
  type LucideIcon,
  RefreshCwIcon,
  UploadIcon,
} from "lucide-react"
import Link from "next/link"
import type { ReactNode } from "react"

export default function SettingsPage() {
  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">Settings</h1>
      </SetHeader>

      <div className="flex flex-col gap-8">
        {/* Data Management */}
        <section className="flex flex-col gap-3">
          <div>
            <h2 className="text-sm font-semibold">Data Management</h2>
            <p className="text-sm text-muted-foreground">
              Import transactions and keep dividend data up to date.
            </p>
          </div>

          <div className="flex flex-col gap-3">
            {/* Batch Import — links to sub-page */}
            <SettingsLink href="/settings/import" icon={UploadIcon} title="Batch Import">
              Paste a CSV to bulk-import transactions across any account.
              New accounts are created automatically when a matching name
              is not found.
            </SettingsLink>

            {/* Export CSV — direct download */}
            <SettingsLink href="/api/export/transactions" icon={DownloadIcon} title="Export Transactions">
              Download all your transactions as a CSV file. The format
              is compatible with Batch Import so you can use it as a
              backup or migrate to another account.
            </SettingsLink>

            {/* Sync All — dividends, prices, PTAX rates & snapshots */}
            <SettingsAction
              icon={RefreshCwIcon}
              title="Sync All"
              description="Imports new dividends, fetches latest price history, syncs PTAX exchange rates from BCB, and backfills FX snapshots on any transactions that are missing them. Safe to run at any time — only missing data is downloaded."
            >
              <SyncAllButton />
            </SettingsAction>

            {/* Clear Cache — inline action */}
            <SettingsAction
              icon={EraserIcon}
              title="Clear Application Cache"
              description="Clears the Next.js server cache. This ensures you see the latest data across all pages if you notice stale information."
            >
              <ClearCacheButton />
            </SettingsAction>
          </div>
        </section>
      </div>
    </Page>
  )
}

function SettingsLink({
  href,
  icon: Icon,
  title,
  children,
}: {
  href: string
  icon: LucideIcon
  title: string
  children: ReactNode
}) {
  return (
    <Link href={href} className="group rounded-lg border p-4 transition-colors hover:bg-muted/50">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div>
            <p className="text-sm font-medium">{title}</p>
            <p className="mt-0.5 text-sm text-muted-foreground">{children}</p>
          </div>
        </div>
        <ArrowRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
      </div>
    </Link>
  )
}

function SettingsAction({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <div className="rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="flex flex-1 flex-col gap-3">
          <div>
            <p className="text-sm font-medium">{title}</p>
            <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
          </div>
          <div className="flex">{children}</div>
        </div>
      </div>
    </div>
  )
}
