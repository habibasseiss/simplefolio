import { DollarSignIcon, PlusIcon } from "lucide-react"
import Link from "next/link"
import { notFound } from "next/navigation"
import { Suspense } from "react"

import { AccountTypeFilter } from "@/components/account-type-filter"
import { EmptyState } from "@/components/empty-state"
import { SetActions, SetHeader } from "@/components/header-context"
import { Page } from "@/components/page"
import { PortfolioValueChart } from "@/components/portfolio-value-chart"
import { PortfolioWarnings } from "@/components/portfolio-warnings"
import { TransactionTable } from "@/components/transaction-table"
import { Button } from "@/components/ui/button"
import { findAccountById } from "@/data/accounts"
import { getCurrentUserId } from "@/data/user"
import { computeChart } from "@/domain/portfolio/chart"
import {
  matchesCategory,
  matchesType,
  parseCategories,
  parseTypes,
} from "@/lib/search-params"
import { loadPortfolio } from "@/services/portfolio"

export default async function AccountDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ types?: string; category?: string }>
}) {
  const { id } = await params
  const filters = await searchParams
  const types = parseTypes(filters.types)
  const categories = parseCategories(filters.category)
  const userId = getCurrentUserId()

  const account = await findAccountById(id, userId)
  if (!account) notFound()

  const portfolio = await loadPortfolio(userId, account.currency, {
    accountId: id,
  })
  const chart = computeChart(
    portfolio.transactions.filter((tx) =>
      matchesCategory(tx.instrumentType, categories),
    ),
    portfolio.prices,
    portfolio.rateOf,
  )
  const transactions = portfolio.allTransactions.filter(
    (tx) =>
      matchesCategory(tx.instrumentType, categories) &&
      matchesType(tx.type, types),
  )
  const addHref = `/accounts/${id}/transactions/new`

  return (
    <Page>
      <SetHeader back="/accounts">
        <div>
          <h1 className="text-base font-medium">{account.name}</h1>
          <p className="text-xs text-muted-foreground">{account.currency}</p>
        </div>
      </SetHeader>
      <SetActions>
        <Suspense>
          <AccountTypeFilter activeTypes={types} activeCategory={categories} />
        </Suspense>
        <Button asChild>
          <Link href={addHref}>
            <PlusIcon className="size-4" />
            Add Transaction
          </Link>
        </Button>
      </SetActions>
      <PortfolioWarnings warnings={portfolio.warnings} />

      {chart.length > 0 && (
        <PortfolioValueChart
          data={chart}
          description="Weekly account value vs cost basis"
          currency={portfolio.currency}
        />
      )}

      {transactions.length === 0 ? (
        <EmptyState
          icon={DollarSignIcon}
          title="No transactions yet"
          description="Add your first transaction to this account."
          action={
            <Button asChild size="sm">
              <Link href={addHref}>
                <PlusIcon className="size-4" />
                Add Transaction
              </Link>
            </Button>
          }
        />
      ) : (
        <div className="rounded-lg border">
          <TransactionTable
            transactions={transactions}
            showSymbol
            showDetails
            showEdit
          />
        </div>
      )}
    </Page>
  )
}
