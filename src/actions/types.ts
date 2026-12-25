/** Outcome of a form action that did not redirect. */
export type ActionResult = {
  error?: string;
  fieldErrors?: Record<string, string[]>;
};
