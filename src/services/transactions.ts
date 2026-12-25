import { findAccountById } from "@/data/accounts";
import { saveSymbol } from "@/data/symbols";
import {
  createTransactions,
  deleteTransaction as deleteStoredTransaction,
  findTransactionById,
  updateTransaction as updateStoredTransaction,
} from "@/data/transactions";
import { toIsoDate } from "@/domain/dates";
import type { Instrument } from "@/domain/instrument";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
} from "@/domain/transaction/transaction.schema";
import { fetchSymbolInfo } from "@/integrations/yahoo";
import { getPtaxSnapshot } from "@/services/sync/ptax";

const NOT_FOUND = { error: "Transaction not found" } as const;

type NotFound = typeof NOT_FOUND;

/** `symbolName` is the display name, when the caller already knows it. */
interface SaveOptions {
  symbolName?: string;
}

export async function createTransaction(
  userId: string,
  accountId: string,
  data: CreateTransactionInput,
  { symbolName }: SaveOptions = {},
): Promise<void> {
  const account = await getOwnedAccount(accountId, userId);
  const fxSnapshots = await getPtaxSnapshot(account.currency, data.date);

  await createTransactions([{ ...data, accountId, fxSnapshots }]);
  await registerInstrument(data, symbolName);
}

/** Moves the transaction as well when `accountId` names another account. */
export async function updateTransaction(
  userId: string,
  txId: string,
  accountId: string | null,
  data: UpdateTransactionInput,
  { symbolName }: SaveOptions = {},
): Promise<{ accountId: string; previousAccountId: string } | NotFound> {
  const existing = await findTransactionById(txId, userId);
  if (!existing) return NOT_FOUND;

  const account = await getOwnedAccount(
    accountId ?? existing.accountId,
    userId,
  );
  const date = data.date ?? existing.date;
  const isSnapshotStale =
    toIsoDate(date) !== toIsoDate(existing.date) ||
    account.currency !== existing.account.currency;

  await updateStoredTransaction(txId, {
    ...data,
    accountId: account.id,
    ...(isSnapshotStale && {
      fxSnapshots: await getPtaxSnapshot(account.currency, date),
    }),
  });

  if (data.symbol && data.symbol !== existing.symbol) {
    await registerInstrument(
      {
        symbol: data.symbol,
        instrumentType: data.instrumentType ?? existing.instrumentType,
        instrumentProvider:
          data.instrumentProvider ?? existing.instrumentProvider,
      },
      symbolName,
    );
  }
  return { accountId: account.id, previousAccountId: existing.accountId };
}

export async function deleteTransaction(
  userId: string,
  txId: string,
): Promise<{ accountId: string } | NotFound> {
  const existing = await findTransactionById(txId, userId);
  if (!existing) return NOT_FOUND;
  await deleteStoredTransaction(txId);
  return { accountId: existing.accountId };
}

/**
 * Stores the display name of a traded instrument. Best effort: it runs after
 * the transaction was saved, and an error would invite a duplicate retry.
 */
export async function registerInstrument(
  { symbol, instrumentType, instrumentProvider }: Instrument,
  knownName?: string,
): Promise<void> {
  try {
    const { name, exchange } =
      instrumentProvider === "TESOURO"
        ? {
            name: knownName ?? tickerToBondName(symbol),
            exchange: "Tesouro Direto",
          }
        : await fetchSymbolInfo(symbol);
    await saveSymbol({
      ticker: symbol,
      name,
      exchange,
      instrumentType,
      instrumentProvider,
    });
  } catch (error) {
    console.error(`[transactions] could not register ${symbol}:`, error);
  }
}

async function getOwnedAccount(accountId: string, userId: string) {
  const account = await findAccountById(accountId, userId);
  if (!account) throw new Error("Account not found");
  return account;
}
