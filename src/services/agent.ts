/** Read-only views of the portfolio for AI agents, ready to send as JSON. */

import { findAccountById, findAccounts } from "@/data/accounts";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import type { InstrumentType } from "@/domain/instrument";
import { dividendsByYear } from "@/domain/portfolio/dividend-income";
import { summarizePortfolio } from "@/domain/portfolio/summary";
import {
  type AssetSummary,
  type AssetTaxResult,
  type CapitalGainEvent,
  type DividendSummary,
  FIRST_ANNUAL_TAX_YEAR,
  type MissingRate,
  type PtaxEvent,
  type TaxReport,
  type TaxTotals,
  type UncoveredSale,
  type YearEndTransaction,
} from "@/domain/tax/tax-report";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import type {
  PortfolioQuery,
  TaxReportQuery,
  TransactionsQuery,
} from "@/lib/agent-query";
import { resolveDisplayCurrency } from "@/lib/display-currencies";
import { isWithinRange, matchesType } from "@/lib/search-params";
import { loadPortfolio } from "./portfolio";
import { getTaxReport } from "./tax-report";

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

/** The same event with its dates as YYYY-MM-DD. */
type WithIsoDates<T> = { [K in keyof T]: T[K] extends Date ? string : T[K] };

export interface AgentTaxReport {
  asOf: string;
  baseYear: number;
  /** Of every field ending in `Brl`. */
  currency: "BRL";
  /** False if data is missing or the year is not over; `warnings` says why. */
  isComplete: boolean;
  warnings: string[];
  totals: TaxTotals;
  assets: AssetSummary[];
  sales: WithIsoDates<CapitalGainEvent>[];
  dividends: DividendSummary[];
  assetResults: AssetTaxResult[];
  conversions: WithIsoDates<PtaxEvent>[];
  missingRates: WithIsoDates<MissingRate>[];
  uncoveredSales: WithIsoDates<UncoveredSale>[];
  /** May belong to the year after their date; `warnings` explains it. */
  yearEndTransactions: WithIsoDates<YearEndTransaction>[];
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

/** The figures of the Reports page. Covers the last full year by default. */
export async function getAgentTaxReport(
  userId: string,
  { year }: TaxReportQuery,
  asOf: Date = new Date(),
): Promise<AgentTaxReport> {
  const currentYear = asOf.getUTCFullYear();
  const baseYear = year ?? currentYear - 1;
  const isYearOver = baseYear < currentYear;
  const report = await getTaxReport(userId, baseYear);

  return {
    asOf: toIsoDate(asOf),
    baseYear,
    currency: "BRL",
    isComplete:
      isYearOver &&
      report.missingRates.length === 0 &&
      report.uncoveredSales.length === 0,
    warnings: taxWarnings(report, baseYear, isYearOver),
    totals: report.totals,
    assets: report.assets,
    sales: report.capitalGains.map(withIsoDates),
    dividends: report.dividends,
    assetResults: report.assetResults,
    conversions: report.ptaxHistory.map(withIsoDates),
    missingRates: report.missingRates.map(withIsoDates),
    uncoveredSales: report.uncoveredSales.map(withIsoDates),
    yearEndTransactions: report.yearEndTransactions.map(withIsoDates),
  };
}

function taxWarnings(
  { missingRates, uncoveredSales, yearEndTransactions }: TaxReport,
  baseYear: number,
  isYearOver: boolean,
): string[] {
  const warnings: string[] = [];
  if (missingRates.length > 0) {
    warnings.push(
      `PTAX rates are missing, so these symbols are left out of every table and total: ${symbolsOf(missingRates)}. Run "Sync All" in Settings. The rate of a recent sale exists only after it settles.`,
    );
  }
  if (uncoveredSales.length > 0) {
    warnings.push(
      `Sales of more shares than recorded, so a purchase or stock split is missing: ${symbolsOf(uncoveredSales)}. Their cost and gain are unknown and left out of the totals, and the symbols' balances may be wrong.`,
    );
  }
  if (!isYearOver) {
    warnings.push(`${baseYear} is not over, so every figure can still change.`);
  }
  if (yearEndTransactions.length > 0) {
    warnings.push(
      `Dividends recorded in December of ${baseYear - 1} or ${baseYear} are counted in that year, but belong to the next one if they were paid in January: ${symbolsOf(yearEndTransactions)}. Check the payment dates.`,
    );
  }
  if (baseYear < FIRST_ANNUAL_TAX_YEAR) {
    warnings.push(
      `Tax is not calculated for ${baseYear}: Lei 14.754/2023 applies from ${FIRST_ANNUAL_TAX_YEAR}, and earlier years had other rules.`,
    );
  }
  return warnings;
}

function symbolsOf(items: readonly { symbol: string }[]): string {
  return [...new Set(items.map(({ symbol }) => symbol))].sort().join(", ");
}

function withIsoDates<T extends object>(item: T): WithIsoDates<T> {
  return Object.fromEntries(
    Object.entries(item).map(([key, value]) => [
      key,
      value instanceof Date ? toIsoDate(value) : value,
    ]),
  ) as WithIsoDates<T>;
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
