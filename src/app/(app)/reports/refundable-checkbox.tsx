"use client";

import { useOptimistic, useTransition } from "react";
import { toast } from "sonner";
import { setWithholdingRefundableAction } from "@/actions/tax.actions";
import { Checkbox } from "@/components/ui/checkbox";

export function RefundableCheckbox({
  symbol,
  isRefundable,
}: {
  symbol: string;
  isRefundable: boolean;
}) {
  const [isPending, startTransition] = useTransition();
  const [isChecked, setIsChecked] = useOptimistic(isRefundable);

  function onCheckedChange(checked: boolean) {
    startTransition(async () => {
      setIsChecked(checked);
      try {
        await setWithholdingRefundableAction(symbol, checked);
      } catch {
        toast.error(`Não foi possível salvar a opção de ${symbol}`);
      }
    });
  }

  return (
    <Checkbox
      className="mx-auto"
      aria-label={`Retenção de ${symbol} reembolsável no exterior`}
      checked={isChecked}
      disabled={isPending}
      onCheckedChange={(checked) => onCheckedChange(checked === true)}
    />
  );
}
