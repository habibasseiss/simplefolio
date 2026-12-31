"use server";

import { revalidatePath } from "next/cache";
import { getCurrentUserId } from "@/data/user";
import { syncAll } from "@/services/sync";
import { importAllDividends, importDividends } from "@/services/sync/dividends";
import { syncPrices } from "@/services/sync/prices";

export async function syncAllAction() {
  const report = await syncAll(getCurrentUserId());
  revalidatePath("/", "layout");
  return report;
}

/** A manual bond sync downloads even when the stored quotes look current. */
export async function syncBondPricesAction() {
  const result = await syncPrices(getCurrentUserId(), "TESOURO", {
    force: true,
  });
  revalidatePath("/", "layout");
  return result;
}

export async function importDividendsAction(symbol: string) {
  const result = await importDividends(getCurrentUserId(), symbol);
  revalidatePath("/", "layout");
  return result;
}

export async function importAllDividendsAction() {
  const result = await importAllDividends(getCurrentUserId());
  revalidatePath("/", "layout");
  return result;
}
