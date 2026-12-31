/**
 * Filters of the `/api/agent` endpoints. Unlike the pages, they reject what
 * they don't understand: an agent would take an ignored filter for an answer.
 */

import { z } from "zod";
import { TRANSACTION_TYPES } from "@/domain/transaction/transaction.types";
import * as displayCurrencies from "@/lib/display-currencies";
import { defined } from "@/domain/required";

const account = z.string().min(1, "Must not be empty").optional();
const isoDate = z.iso.date("Must be a valid date (YYYY-MM-DD)").optional();

function configuredCurrencies(): readonly string[] {
  return Object.hasOwn(displayCurrencies, "getDisplayCurrencies")
    ? displayCurrencies.getDisplayCurrencies()
    : displayCurrencies.DISPLAY_CURRENCIES;
}

export const portfolioQuerySchema = z.strictObject({
  currency: z
    .string()
    .superRefine((value, ctx) => {
      const allowed = configuredCurrencies();
      if (!allowed.includes(value)) {
        ctx.addIssue({
          code: "custom",
          message: `Must be one of ${allowed.join(", ")}`,
        });
      }
    })
    .optional(),
  account,
});

export const transactionsQuerySchema = z
  .strictObject({
    /** Stored symbols are uppercase. Bonds contain `+`, a space in a URL. */
    symbol: z
      .string()
      .regex(/^\S+$/, "Must not be empty or contain spaces; encode + as %2B")
      .toUpperCase()
      .optional(),
    account,
    type: z
      .string()
      .transform((value) => value.split(","))
      .pipe(
        z.array(
          z.enum(
            TRANSACTION_TYPES,
            `Must be a comma-separated list of ${TRANSACTION_TYPES.join(", ")}`,
          ),
        ),
      )
      .optional(),
    from: isoDate,
    to: isoDate,
  })
  .refine(({ from, to }) => !from || !to || from <= to, {
    path: ["from"],
    message: "Must not be after `to`",
  });

/** One calendar year. The report covers every account, so it has no filter. */
export const taxReportQuerySchema = z.strictObject({
  year: z
    .string()
    .regex(/^\d{4}$/, "Must be a year (YYYY)")
    .transform(Number)
    .refine(
      (year) => year >= 1900 && year <= new Date().getUTCFullYear(),
      "Must be from 1900 to the current year",
    )
    .optional(),
});

export type PortfolioQuery = z.infer<typeof portfolioQuerySchema>;
export type TransactionsQuery = z.infer<typeof transactionsQuerySchema>;
export type TaxReportQuery = z.infer<typeof taxReportQuerySchema>;

export type ParsedQuery<T> = { data: T } | { error: string };

export function parseAgentQuery<S extends z.ZodType>(
  schema: S,
  params: URLSearchParams,
): ParsedQuery<z.infer<S>> {
  const names = [...params.keys()];
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) return { error: `${repeated}: Must appear only once` };

  const result = schema.safeParse(Object.fromEntries(params));
  if (result.success) return { data: result.data };

  const { path, message } = defined(result.error.issues[0], "a Zod issue");
  return { error: path.length > 0 ? `${String(path[0])}: ${message}` : message };
}
