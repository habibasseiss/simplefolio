import type { ZodError } from "zod";

/** Outcome of a form action that did not redirect. */
export type ActionResult =
  | { ok: true }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

/** A submission the schema rejected; the form marks the fields. */
export function invalidInput(error: ZodError): ActionResult {
  return {
    ok: false,
    error: "Invalid input",
    fieldErrors: error.flatten().fieldErrors as Record<string, string[]>,
  };
}
