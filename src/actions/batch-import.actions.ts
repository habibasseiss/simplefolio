"use server";

import { getCurrentUserId } from "@/data/user";
import type { CsvRowOrderOption } from "@/domain/transaction/csv";
import { assertWritable } from "@/lib/maintenance";
import { batchImport, type BatchImportResult } from "@/services/import";
import { revalidatePath } from "next/cache";

export async function batchImportAction(
  csv: string,
  rowOrder?: CsvRowOrderOption,
): Promise<BatchImportResult> {
  assertWritable();
  const result = await batchImport(
    getCurrentUserId(),
    csv,
    rowOrder ? { rowOrder } : undefined,
  );
  revalidatePath("/", "layout");
  return result;
}
