"use server";

import { getCurrentUserId } from "@/data/user";
import { batchImport, type BatchImportResult } from "@/services/import";
import { revalidatePath } from "next/cache";

export async function batchImportAction(
  csv: string,
): Promise<BatchImportResult> {
  const result = await batchImport(getCurrentUserId(), csv);
  revalidatePath("/", "layout");
  return result;
}
