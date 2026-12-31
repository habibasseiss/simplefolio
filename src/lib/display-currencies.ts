import { maybe } from "./optional";

/**
 * Parses the comma-separated `CURRENCIES` configuration, preserving existing
 * semantics (first value is the default; falls back to `["USD"]`).
 */
export function parseDisplayCurrencies(raw: string | undefined): string[] {
  const parsed = (raw ?? "USD")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : ["USD"];
}

/**
 * Currencies available for display, driven by the CURRENCIES env var.
 * First value is the default (no URL param needed).
 */
export const DISPLAY_CURRENCIES = parseDisplayCurrencies(
  process.env.CURRENCIES,
);

/**
 * Reads configured display currencies lazily from `process.env.CURRENCIES` so
 * Cloudflare Workers runtime `vars` populated on first request are respected.
 */
export function getDisplayCurrencies(): string[] {
  const raw = maybe(process.env.CURRENCIES);
  return raw !== undefined
    ? parseDisplayCurrencies(raw)
    : DISPLAY_CURRENCIES;
}

/**
 * Resolves the active display currency from a raw URL param,
 * falling back to the first configured currency.
 */
export function resolveDisplayCurrency(
  rawCurrency: string | undefined,
): string {
  const currencies = getDisplayCurrencies();
  const defaultCurrency = currencies[0] ?? "USD";
  return rawCurrency && currencies.includes(rawCurrency)
    ? rawCurrency
    : defaultCurrency;
}
