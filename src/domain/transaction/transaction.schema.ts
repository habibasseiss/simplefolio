import { z } from "zod";
import { INSTRUMENT_TYPES, PROVIDER_IDS } from "@/domain/instrument";
import { TRANSACTION_TYPES } from "./transaction.types";

const transactionFields = z.object({
  type: z.enum(TRANSACTION_TYPES),
  symbol: z.string().min(1, "Symbol is required").toUpperCase(),
  instrumentType: z.enum(INSTRUMENT_TYPES),
  instrumentProvider: z.enum(PROVIDER_IDS),
  date: z.coerce.date(),
  quantity: z.coerce.number().positive("Quantity must be positive"),
  unitPrice: z.coerce.number().min(0, "Unit price cannot be negative"),
  fee: z.coerce.number().min(0, "Fee cannot be negative"),
  purchaseRate: z.number().min(0).nullable().optional(),
  nraTax: z.number().min(0).max(1).nullable().optional(),
  notes: z.string().max(500).optional(),
  reinvestDividends: z.boolean(),
  isDrip: z.boolean(),
});

export const createTransactionSchema = transactionFields.extend({
  instrumentType: transactionFields.shape.instrumentType.default("EQUITY"),
  instrumentProvider:
    transactionFields.shape.instrumentProvider.default("YAHOO"),
  fee: transactionFields.shape.fee.default(0),
  reinvestDividends: transactionFields.shape.reinvestDividends.default(false),
  isDrip: transactionFields.shape.isDrip.default(false),
});

/**
 * Built from the fields without defaults: `partial()` keeps defaults, so an
 * update that omits `isDrip` would otherwise silently reset it.
 */
export const updateTransactionSchema = transactionFields.partial();

export type CreateTransactionInput = z.infer<typeof createTransactionSchema>;
export type UpdateTransactionInput = z.infer<typeof updateTransactionSchema>;
