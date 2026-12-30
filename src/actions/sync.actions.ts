"use server";

import { revalidatePath } from "next/cache";
import { getCurrentUserId } from "@/data/user";
import { assertWritable } from "@/lib/maintenance";
import { syncAll } from "@/services/sync";
import { importAllDividends, importDividends } from "@/services/sync/dividends";
import { syncPrices } from "@/services/sync/prices";

export async function syncAllAction() {
  assertWritable();
  const report = await syncAll(getCurrentUserId());
  revalidatePath("/", "layout");
  return report;
}

export async function syncBondPricesAction() {
  assertWritable();
  const result = await syncPrices(getCurrentUserId(), "TESOURO");
  revalidatePath("/", "layout");
  return result;
}

export async function importDividendsAction(symbol: string) {
  assertWritable();
  const result = await importDividends(getCurrentUserId(), symbol);
  revalidatePath("/", "layout");
  return result;
}

export async function importAllDividendsAction() {
  assertWritable();
  const result = await importAllDividends(getCurrentUserId());
  revalidatePath("/", "layout");
  return result;
}
