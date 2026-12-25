/** Typed access to environment variables. Read lazily so tests can stub them. */

/** Withholding rate for non-US residents (0.3 = 30%), or null when not configured. */
export function getNraTaxRate(): number | null {
  const rate = Number.parseFloat(process.env.NRA_TAX ?? "");
  return Number.isFinite(rate) ? rate : null;
}

export function getCronSecret(): string | null {
  return process.env.CRON_SECRET || null;
}
