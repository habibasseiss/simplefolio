"use server";

import { getCurrentUserId } from "@/data/user";
import type { CsvRowOrderOption } from "@/domain/transaction/csv";
import { batchImport, type BatchImportResult } from "@/services/import";
import { revalidatePath } from "next/cache";

export async function batchImportAction(
  csv: string,
  rowOrder?: CsvRowOrderOption,
): Promise<BatchImportResult> {
  const result = await batchImport(
    getCurrentUserId(),
    csv,
    rowOrder ? { rowOrder } : undefined,
  );
  revalidatePath("/", "layout");
  return result;
}
