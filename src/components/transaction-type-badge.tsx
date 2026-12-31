import { Badge } from "@/components/ui/badge";
import type { TransactionType } from "@/domain/transaction/transaction.types";

interface Variant {
  label: string
  variant: "default" | "destructive" | "secondary"
}

/** Partial, so that a type unknown to this table is shown as it is. */
const VARIANTS: Partial<Record<string, Variant>> = {
  BUY: { label: "Buy", variant: "default" },
  SELL: { label: "Sell", variant: "destructive" },
  DIVIDEND: { label: "Dividend", variant: "secondary" },
} satisfies Record<TransactionType, Variant>

export function TransactionTypeBadge({
  type,
  isDrip,
}: {
  type: string;
  isDrip?: boolean;
}) {
  if (type === "BUY" && isDrip) {
    return <Badge variant="secondary">DRIP</Badge>;
  }
  const config = VARIANTS[type]
  return (
    <Badge variant={config?.variant ?? "secondary"}>{config?.label ?? type}</Badge>
  )
}
