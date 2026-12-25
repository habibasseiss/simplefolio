/**
 * Simplefolio is single-user. This is the only place that knows it, so adding
 * real accounts later means changing this function.
 */
export function getCurrentUserId(): string {
  return "default";
}
