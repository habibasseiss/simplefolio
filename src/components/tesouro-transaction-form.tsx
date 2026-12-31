"use client";

import type { ActionResult } from "@/actions/types";
import { FormField, NativeSelect } from "@/components/form-field";
import {
  type BondResult,
  TesouroBondCombobox,
} from "@/components/tesouro-bond-combobox";
import {
  DateField,
  feeLabel,
  NumberField,
  TransactionFormShell,
} from "@/components/transaction-form-shell";
import { tickerToBondName } from "@/domain/tesouro/tesouro.schema";
import { useFormAction } from "@/hooks/use-form-action";
import { useState } from "react";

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
  defaultValues = {},
  accounts,
  defaultAccountId,
  submitLabel,
}: TesouroBondTransactionFormProps) {
  const form = useFormAction(action);
  const { errors } = form;

  const [selectedType, setSelectedType] = useState<"BUY" | "SELL">(
    defaultValues.type ?? "BUY",
  );
  // PU and rate are controlled, so that selecting a bond can fill them in.
  const [unitPrice, setUnitPrice] = useState<string>(
    defaultValues.unitPrice?.toString() ?? "",
  );
  const [purchaseRate, setPurchaseRate] = useState<string>(
    defaultValues.purchaseRate?.toString() ?? "",
  );

  // Derive the human-readable bond name from the stored ticker
  const defaultBondTitle = defaultValues.symbol
    ? tickerToBondName(defaultValues.symbol)
    : undefined;

  function handleBondSelect(bond: BondResult) {
    // Auto-fill PU compra and contracted rate when the user selects a bond
    setUnitPrice(bond.puCompra.toFixed(2));
    setPurchaseRate(bond.taxaCompra.toFixed(4));
  }

  return (
    <TransactionFormShell
      form={form}
      accounts={accounts}
      defaultAccountId={defaultAccountId}
      defaultNotes={defaultValues.notes}
      submitLabel={submitLabel}
    >
      <TypeField
        value={selectedType}
        onChange={setSelectedType}
        errors={errors.type}
      />

      <FormField id="bondName-display" label="Bond" errors={errors.bondName}>
        <TesouroBondCombobox
          defaultValue={defaultBondTitle}
          onBondSelect={handleBondSelect}
        />
      </FormField>

      <DateField defaultValue={defaultValues.date} errors={errors.date} />

      <AmountFields
        defaultQuantity={defaultValues.quantity}
        unitPrice={unitPrice}
        onUnitPrice={setUnitPrice}
        errors={errors}
      />

      <NumberField
        id="purchaseRate"
        label="Rate at Purchase — Taxa (optional)"
        errors={errors.purchaseRate}
        step="0.0001"
        min="0"
        placeholder="e.g. 6.1200"
        value={purchaseRate}
        onChange={(e) => setPurchaseRate(e.target.value)}
      />

      <NumberField
        id="fee"
        label={feeLabel(selectedType)}
        errors={errors.fee}
        step="0.01"
        min="0"
        placeholder="0.00"
        defaultValue={defaultValues.fee ?? 0}
      />
    </TransactionFormShell>
  );
}

function TypeField({
  value,
  onChange,
  errors,
}: {
  value: "BUY" | "SELL";
  onChange: (value: "BUY" | "SELL") => void;
  errors?: string[];
}) {
  return (
    <FormField id="type" label="Type" errors={errors}>
      <NativeSelect
        id="type"
        name="type"
        value={value}
        onChange={(e) => onChange(e.target.value as "BUY" | "SELL")}
      >
        <option value="BUY">Buy</option>
        <option value="SELL">Sell</option>
      </NativeSelect>
    </FormField>
  );
}

function AmountFields({
  defaultQuantity,
  unitPrice,
  onUnitPrice,
  errors,
}: {
  defaultQuantity?: number;
  unitPrice: string;
  onUnitPrice: (value: string) => void;
  errors: ReturnType<typeof useFormAction>["errors"];
}) {
  return (
    <div className="grid grid-cols-2 gap-4">
      <NumberField
        id="quantity"
        label="Quantity (units)"
        errors={errors.quantity}
        step="0.01"
        min="0.01"
        placeholder="0.01"
        defaultValue={defaultQuantity}
        required
      />
      <NumberField
        id="unitPrice"
        label="Unit Price (BRL)"
        errors={errors.unitPrice}
        step="0.01"
        min="0"
        placeholder="0.00"
        value={unitPrice}
        onChange={(e) => onUnitPrice(e.target.value)}
        required
      />
    </div>
  );
}
