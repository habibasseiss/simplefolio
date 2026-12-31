/** Typed access to environment variables. Read lazily so tests can stub them. */
import { maybe } from "./optional";

/** Withholding rate for non-US residents (0.3 = 30%), or null when not configured. */
export function getNraTaxRate(): number | null {
  const rate = Number.parseFloat(maybe(process.env.NRA_TAX) ?? "");
  return Number.isFinite(rate) ? rate : null;
}
