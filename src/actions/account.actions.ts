"use server";

import type { ActionResult } from "@/actions/types";
import {
  createAccountSchema,
  updateAccountSchema,
} from "@/domain/account/account.schema";
import {
  createAccount,
  deleteAccount,
  updateAccount,
} from "@/data/accounts";
import { getCurrentUserId } from "@/data/user";
import { maintenanceActionError } from "@/lib/maintenance";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

export async function createAccountAction(
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const blocked = maintenanceActionError();
  if (blocked) return blocked;

  const parsed = createAccountSchema.safeParse(
    Object.fromEntries(formData),
  );
  if (!parsed.success) {
    return { fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const userId = getCurrentUserId();
  const account = await createAccount(userId, parsed.data);

  revalidatePath("/accounts");
  redirect(`/accounts/${account.id}`);
}

export async function updateAccountAction(
  id: string,
  _prev: ActionResult,
  formData: FormData,
): Promise<ActionResult> {
  const blocked = maintenanceActionError();
  if (blocked) return blocked;

  const parsed = updateAccountSchema.safeParse(
    Object.fromEntries(formData),
  );
  if (!parsed.success) {
    return { fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const userId = getCurrentUserId();
  await updateAccount(id, userId, parsed.data);

  revalidatePath("/accounts");
  revalidatePath(`/accounts/${id}`);
  redirect(`/accounts/${id}`);
}

export async function deleteAccountAction(id: string): Promise<ActionResult> {
  const blocked = maintenanceActionError();
  if (blocked) return blocked;

  const userId = getCurrentUserId();
  await deleteAccount(id, userId);

  revalidatePath("/accounts");
  redirect("/accounts");
}
