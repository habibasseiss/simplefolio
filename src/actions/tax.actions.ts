"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { saveWithholdingRefundable } from "@/data/symbols";
import { assertWritable } from "@/lib/maintenance";

/** Marks tax withheld from a symbol's dividends as recoverable abroad. */
export async function setWithholdingRefundableAction(
  symbol: string,
  isRefundable: boolean,
): Promise<void> {
  assertWritable();
  await saveWithholdingRefundable(
    z.string().min(1).parse(symbol),
    z.boolean().parse(isRefundable),
  );
  revalidatePath("/reports");
}
