/** Typed access to environment variables. Read lazily so tests can stub them. */

function parseBooleanFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** Withholding rate for non-US residents (0.3 = 30%), or null when not configured. */
export function getNraTaxRate(): number | null {
  const rate = Number.parseFloat(process.env.NRA_TAX ?? "");
  return Number.isFinite(rate) ? rate : null;
}

export function getCronSecret(): string | null {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.trim().length === 0) return null;
  return secret;
}

/** Temporary read-only write-freeze toggle used during migration cutover. */
export function isMaintenanceMode(): boolean {
  return parseBooleanFlag(process.env.MAINTENANCE_MODE);
}

/**
 * When true (default in Cloudflare Workers via `wrangler.jsonc`), `/api/cron/sync`
 * only accepts internal service-binding requests (`https://cron.simplefolio.internal`)
 * and rejects even loopback HTTP requests.
 */
export function isCronInternalOnly(): boolean {
  return parseBooleanFlag(process.env.CRON_INTERNAL_ONLY);
}
