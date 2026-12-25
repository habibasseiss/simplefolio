/** Read-only views of the portfolio for AI agents, ready to send as JSON. */

import { findAccountById, findAccounts } from "@/data/accounts";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import type { InstrumentType } from "@/domain/instrument";
import { dividendsByYear } from "@/domain/portfolio/dividend-income";
import { summarizePortfolio } from "@/domain/portfolio/summary";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import type { PortfolioQuery, TransactionsQuery } from "@/lib/agent-query";
import { resolveDisplayCurrency } from "@/lib/display-currencies";
import { isWithinRange, matchesType } from "@/lib/search-params";
import { loadPortfolio } from "./portfolio";

export interface AgentPortfolio {
  asOf: string;
  /** Every amount uses it; may differ from the currency requested. */
  currency: string;
  warnings: string[];
  /** Holdings without a price are left out of value, cost and profit. */
  totals: {
    value: number;
    cost: number;
    unrealizedProfit: number;
    netDividends: number;
    annualizedReturnPct: number | null;
    timeWeightedReturnPct: number | null;
  };
  accounts: { id: string; name: string; currency: string }[];
  holdings: AgentHolding[];
  dividendsByYear: { year: string; amount: number }[];
}

export interface AgentHolding {
  symbol: string;
  name: string | null;
  instrumentType: InstrumentType;
  shares: number;
  averageCost: number;
  cost: number;
  price: number | null;
  priceDate: string | null;
  value: number | null;
  unrealizedProfit: number | null;
  unrealizedProfitPct: number | null;
  allocationPct: number | null;
}

export interface AgentTransaction {
  date: string;
  type: TransactionType;
  symbol: string;
  instrumentType: InstrumentType;
  account: { id: string; name: string };
  /** The account's currency; every amount below uses it. */
  currency: string;
  quantity: number;
  unitPrice: number;
  fee: number;
  /** Paid for a purchase, received for a sale (net of fee) or dividend (net of tax) */
  total: number;
  withholdingTaxPct: number | null;
  purchaseRate: number | null;
  isDrip: boolean;
  notes: string | null;
}

/** Null when the requested account does not exist. */
export async function getAgentPortfolio(
  userId: string,
  { currency, account }: PortfolioQuery,
  asOf: Date = new Date(),
): Promise<AgentPortfolio | null> {
  const accounts = (await findAccounts(userId)).filter(
    ({ id }) => !account || id === account,
  );
  if (account && accounts.length === 0) return null;

  const portfolio = await loadPortfolio(
    userId,
    resolveDisplayCurrency(currency),
    { accountId: account },
  );
  const { value, cost, dividends, annualizedReturn, twr } = summarizePortfolio(
    portfolio,
    asOf,
  );

  return {
    asOf: toIsoDate(asOf),
    currency: portfolio.currency,
    warnings: portfolio.warnings,
    totals: {
      value,
      cost,
      unrealizedProfit: value - cost,
      netDividends: dividends.net,
      annualizedReturnPct: toPct(annualizedReturn),
      timeWeightedReturnPct: toPct(twr),
    },
    accounts: accounts.map(({ id, name, currency }) => ({
      id,
      name,
      currency,
    })),
    holdings: portfolio.holdings.map((holding) => {
      const latestPrice = portfolio.prices.get(holding.symbol)?.at(-1);
      return {
        symbol: holding.symbol,
        name: holding.name,
        instrumentType: holding.instrumentType,
        shares: holding.shares,
        averageCost: holding.averageCost,
        cost: holding.cost,
        price: holding.price,
        priceDate: latestPrice ? toIsoDate(latestPrice.date) : null,
        value: holding.value,
        unrealizedProfit: holding.pnl,
        unrealizedProfitPct: holding.pnlPct,
        allocationPct:
          holding.value !== null && value > 0
            ? (holding.value / value) * 100
            : null,
      };
    }),
    dividendsByYear: dividendsByYear(portfolio.transactions, portfolio.rateOf),
  };
}

/** Newest first. Null when the requested account does not exist. */
export async function getAgentTransactions(
  userId: string,
  { symbol, account, type, from, to }: TransactionsQuery,
): Promise<{ transactions: AgentTransaction[] } | null> {
  if (account && !(await findAccountById(account, userId))) return null;

  const rows = await findTransactions(userId, { symbol, accountId: account });
  return {
    transactions: rows
      .filter(
        (tx) =>
          matchesType(tx.type, type ?? null) &&
          isWithinRange(tx.date, { from, to }),
      )
      .map(toAgentTransaction),
  };
}

function toAgentTransaction(tx: TransactionRow): AgentTransaction {
  return {
    date: toIsoDate(tx.date),
    type: tx.type,
    symbol: tx.symbol,
    instrumentType: tx.instrumentType,
    account: { id: tx.account.id, name: tx.account.name },
    currency: tx.account.currency,
    quantity: tx.quantity,
    unitPrice: tx.unitPrice,
    fee: tx.fee,
    total: calcTransactionTotal(tx),
    withholdingTaxPct: toPct(tx.nraTax),
    purchaseRate: tx.purchaseRate,
    isDrip: tx.isDrip,
    notes: tx.notes,
  };
}

/** 0.125 becomes 12.5; an unknown value stays unknown. */
function toPct(fraction: number | null): number | null {
  return fraction === null ? null : fraction * 100;
}
