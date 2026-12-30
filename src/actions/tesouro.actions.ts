"use server";

import type { ActionResult } from "@/actions/types";
import { getCurrentUserId } from "@/data/user";
import { maintenanceActionError } from "@/lib/maintenance";
import {
  bondNameToTicker,
  createTesouroTransactionSchema,
  updateTesouroTransactionSchema,
} from "@/domain/tesouro/tesouro.schema";
import { createTransaction, updateTransaction } from "@/services/transactions";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

export async function createTesouroTransactionAction(
  routeAccountId: string,
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const blocked = maintenanceActionError();
  if (blocked) return blocked;

  const parsed = createTesouroTransactionSchema.safeParse(
    Object.fromEntries(formData),
  );
  if (!parsed.success) {
    return { fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const accountId = (formData.get("accountId") as string) || routeAccountId;
  const { bondName, ...fields } = parsed.data;
  await createTransaction(
    getCurrentUserId(),
    accountId,
    {
      ...fields,
      symbol: bondNameToTicker(bondName),
      reinvestDividends: false,
      isDrip: false,
    },
    { symbolName: bondName },
  );

  revalidatePath(`/accounts/${accountId}`);
  redirect(`/accounts/${accountId}`);
}

export async function updateTesouroTransactionAction(
  txId: string,
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const blocked = maintenanceActionError();
  if (blocked) return blocked;

  const parsed = updateTesouroTransactionSchema.safeParse(
    Object.fromEntries(formData),
  );
  if (!parsed.success) {
    return { fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const { bondName, ...fields } = parsed.data;
  const result = await updateTransaction(
    getCurrentUserId(),
    txId,
    (formData.get("accountId") as string) || null,
    { ...fields, symbol: bondName && bondNameToTicker(bondName) },
    { symbolName: bondName },
  );
  if ("error" in result) return result;

  revalidatePath(`/accounts/${result.accountId}`);
  revalidatePath(`/accounts/${result.previousAccountId}`);
  redirect(`/accounts/${result.accountId}`);
}
