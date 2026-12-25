/** Read-only views of the portfolio for AI agents, ready to send as JSON. */

import { findAccountById } from "@/data/accounts";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import type { InstrumentType } from "@/domain/instrument";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import { calcTransactionTotal } from "@/domain/transaction/transaction.utils";
import type { TransactionsQuery } from "@/lib/agent-query";
import { isWithinRange, matchesType } from "@/lib/search-params";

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
  /** Cash effect: a purchase includes its fee; the rest is net of fee and tax. */
  total: number;
  withholdingTaxPct: number | null;
  purchaseRate: number | null;
  isDrip: boolean;
  notes: string | null;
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
    withholdingTaxPct: tx.nraTax === null ? null : tx.nraTax * 100,
    purchaseRate: tx.purchaseRate,
    isDrip: tx.isDrip,
    notes: tx.notes,
  };
}
