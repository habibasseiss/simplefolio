"use server";

import { type ActionResult, invalidInput } from "@/actions/types";
import { getCurrentUserId } from "@/data/user";
import {
  createTransactionSchema,
  updateTransactionSchema,
} from "@/domain/transaction/transaction.schema";
import {
  createTransaction,
  deleteTransaction,
  updateTransaction,
} from "@/services/transactions";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

export async function createTransactionAction(
  routeAccountId: string,
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = createTransactionSchema.safeParse(readFields(formData));
  if (!parsed.success) {
    return invalidInput(parsed.error);
  }

  const accountId = (formData.get("accountId") as string) || routeAccountId;
  await createTransaction(getCurrentUserId(), accountId, parsed.data);

  revalidatePath(`/accounts/${accountId}`);
  redirect(`/accounts/${accountId}`);
}

export async function updateTransactionAction(
  txId: string,
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = updateTransactionSchema.safeParse({
    ...readFields(formData),
    // The form only offers the tax for dividends; keep it on reinvested buys.
    ...(formData.get("type") !== "DIVIDEND" && { nraTax: undefined }),
  });
  if (!parsed.success) {
    return invalidInput(parsed.error);
  }

  const result = await updateTransaction(
    getCurrentUserId(),
    txId,
    (formData.get("accountId") as string) || null,
    parsed.data,
  );
  if ("error" in result) return { ok: false, error: result.error };

  revalidatePath(`/accounts/${result.accountId}`);
  revalidatePath(`/accounts/${result.previousAccountId}`);
  redirect(`/accounts/${result.accountId}`);
}

/** Works for every kind of transaction, bonds included. */
export async function deleteTransactionAction(
  txId: string,
): Promise<ActionResult> {
  const result = await deleteTransaction(getCurrentUserId(), txId);
  if ("error" in result) return { ok: false, error: result.error };

  revalidatePath(`/accounts/${result.accountId}`);
  redirect(`/accounts/${result.accountId}`);
}

/** Unchecked boxes are not sent. The tax checkbox carries its rate as value. */
function readFields(formData: FormData) {
  const nraTax = formData.get("applyNraTax");
  return {
    ...Object.fromEntries(formData),
    nraTax: nraTax === null ? null : Number(nraTax),
    reinvestDividends: formData.get("reinvestDividends") === "on",
  };
}
