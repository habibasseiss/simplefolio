"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { saveWithholdingRefundable } from "@/data/symbols";

/** Marks tax withheld from a symbol's dividends as recoverable abroad. */
export async function setWithholdingRefundableAction(
  symbol: string,
  isRefundable: boolean,
): Promise<void> {
  await saveWithholdingRefundable(
    z.string().min(1).parse(symbol),
    z.boolean().parse(isRefundable),
  );
  revalidatePath("/reports");
}
