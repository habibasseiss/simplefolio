import { formatCurrency } from "@/lib/format";

/** An unknown value is shown as a dash, never as zero. */
export const formatBRL = (value: number | null) =>
  value === null ? "–" : formatCurrency(value, "BRL");

export const formatDay = (date: Date) =>
  date.toLocaleDateString("pt-BR", { timeZone: "UTC" });

export function gainColor(value: number | null): string {
  if (value === null) return "";
  return value >= 0 ? "text-emerald-600" : "text-rose-600";
}
