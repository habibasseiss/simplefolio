import type { getTesouroFreshness } from "@/integrations/tesouro/freshness";

/** What a page says about bond quotes that are old or missing. */
export function tesouroWarnings(
  status: ReturnType<typeof getTesouroFreshness> | null,
  unavailableMessage: string,
): string[] {
  if (status?.status === "stale") return [status.reason];
  if (status?.status === "unavailable") return [unavailableMessage];
  return [];
}
