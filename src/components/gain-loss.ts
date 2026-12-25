/** Green for gains (zero included), red for losses. */
export function gainLossClass(value: number): string {
  return value >= 0
    ? "text-green-600 dark:text-green-400"
    : "text-red-600 dark:text-red-400";
}

/** Prefix for amounts whose sign should always show. */
export function plusSign(value: number): string {
  return value >= 0 ? "+" : "";
}
