"use client";

import type { ActionResult } from "@/actions/types";
import {
  AccountField,
  FormError,
  FormField,
  NativeSelect,
  toDateInputValue,
} from "@/components/form-field";
import {
  type BondResult,
  TesouroBondCombobox,
} from "@/components/tesouro-bond-combobox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import { useActionState, useState } from "react";

interface TesouroBondTransactionFormProps {
  action: (prev: ActionResult, formData: FormData) => Promise<ActionResult>;
  defaultValues?: {
    /** Canonical ticker, e.g. "TESOURO_SELIC_2029" — decoded to name for display */
    symbol?: string;
    type?: "BUY" | "SELL";
    date?: Date | string;
    quantity?: number;
    unitPrice?: number;
    purchaseRate?: number | null;
    fee?: number;
    notes?: string | null;
  };
  accounts?: { id: string; name: string }[];
  defaultAccountId?: string;
  submitLabel?: string;
}

/**
 * Form for creating or editing a Tesouro Direto bond transaction.
 *
 * Mirrors `TransactionForm` but:
 * - Uses `TesouroBondCombobox` instead of `SymbolCombobox`
 * - Restricts type to BUY / SELL only
 * - Auto-populates `unitPrice` when a bond is selected from the combobox
 * - No NRA tax or DRIP options (not applicable to TD bonds)
 */
export function TesouroBondTransactionForm({
  action,
  defaultValues,
  accounts,
  defaultAccountId,
  submitLabel = "Save",
}: TesouroBondTransactionFormProps) {
  const [state, formAction, isPending] = useActionState(action, {});
  const errors = state.fieldErrors;

  const [selectedType, setSelectedType] = useState<"BUY" | "SELL">(
    defaultValues?.type ?? "BUY",
  );
  const [unitPrice, setUnitPrice] = useState<string>(
    defaultValues?.unitPrice?.toString() ?? "",
  );
  const [purchaseRate, setPurchaseRate] = useState<string>(
    defaultValues?.purchaseRate?.toString() ?? "",
  );

  // Derive the human-readable bond name from the stored ticker
  const defaultBondTitle = defaultValues?.symbol
    ? tickerToBondName(defaultValues.symbol)
    : undefined;

  function handleBondSelect(bond: BondResult) {
    // Auto-fill PU compra and contracted rate when the user selects a bond
    setUnitPrice(bond.puCompra.toFixed(2));
    setPurchaseRate(bond.taxaCompra.toFixed(4));
  }

  return (
    <form action={formAction} className="flex flex-col gap-6">
      <AccountField
        accounts={accounts}
        defaultAccountId={defaultAccountId}
        errors={errors?.accountId}
      />

      <FormField id="type" label="Type" errors={errors?.type}>
        <NativeSelect
          id="type"
          name="type"
          value={selectedType}
          onChange={(e) => setSelectedType(e.target.value as "BUY" | "SELL")}
        >
          <option value="BUY">Buy</option>
          <option value="SELL">Sell</option>
        </NativeSelect>
      </FormField>

      <FormField id="bondName-display" label="Bond" errors={errors?.bondName}>
        <TesouroBondCombobox
          defaultValue={defaultBondTitle}
          onBondSelect={handleBondSelect}
        />
      </FormField>

      <FormField id="date" label="Date" errors={errors?.date}>
        <Input
          id="date"
          name="date"
          type="date"
          defaultValue={toDateInputValue(defaultValues?.date)}
          required
        />
      </FormField>

      <div className="grid grid-cols-2 gap-4">
        <FormField
          id="quantity"
          label="Quantity (units)"
          errors={errors?.quantity}
        >
          <Input
            id="quantity"
            name="quantity"
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.01"
            defaultValue={defaultValues?.quantity}
            required
          />
        </FormField>

        <FormField
          id="unitPrice"
          label="Unit Price (BRL)"
          errors={errors?.unitPrice}
        >
          <Input
            id="unitPrice"
            name="unitPrice"
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={unitPrice}
            onChange={(e) => setUnitPrice(e.target.value)}
            required
          />
        </FormField>
      </div>

      <FormField
        id="purchaseRate"
        label="Rate at Purchase — Taxa (optional)"
        errors={errors?.purchaseRate}
      >
        <Input
          id="purchaseRate"
          name="purchaseRate"
          type="number"
          step="0.0001"
          min="0"
          placeholder="e.g. 6.1200"
          value={purchaseRate}
          onChange={(e) => setPurchaseRate(e.target.value)}
        />
      </FormField>

      <FormField
        id="fee"
        label={
          selectedType === "SELL" ? "Fee / Tax (optional)" : "Fee (optional)"
        }
        errors={errors?.fee}
      >
        <Input
          id="fee"
          name="fee"
          type="number"
          step="0.01"
          min="0"
          placeholder="0.00"
          defaultValue={defaultValues?.fee ?? 0}
        />
      </FormField>

      <FormField id="notes" label="Notes (optional)" errors={errors?.notes}>
        <Input
          id="notes"
          name="notes"
          placeholder="Any additional notes"
          defaultValue={defaultValues?.notes ?? ""}
        />
      </FormField>

      <FormError message={state.error} />

      <Button type="submit" disabled={isPending} className="w-fit">
        {isPending ? "Saving…" : submitLabel}
      </Button>
    </form>
  );
}
