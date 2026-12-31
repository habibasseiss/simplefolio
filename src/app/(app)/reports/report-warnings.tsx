import {
  type MissingRate,
  type UncoveredSale,
  type YearEndTransaction,
} from "@/domain/tax/tax-report";
import { type ReactNode } from "react";

export function MissingRatesWarning({ missingRates }: { missingRates: MissingRate[] }) {
  if (missingRates.length === 0) return null;
  return (
    <ReportWarning
      title={`Relatório incompleto: falta a cotação PTAX de ${missingRates.length} ${
        missingRates.length === 1 ? "operação" : "operações"
      }`}
    >
      Estes ativos foram omitidos das tabelas e dos totais:{" "}
      <strong>{symbolList(missingRates)}</strong>. Execute &quot;Sync All&quot;
      em Settings para buscar as cotações e abra o relatório novamente. A
      cotação de uma venda recente só existe depois da liquidação.
    </ReportWarning>
  );
}

export function UncoveredSalesWarning({
  uncoveredSales,
}: {
  uncoveredSales: UncoveredSale[];
}) {
  if (uncoveredSales.length === 0) return null;
  return (
    <ReportWarning title="Relatório incompleto: vendas acima da quantidade registrada">
      Falta registrar alguma compra ou desdobramento de{" "}
      <strong>{symbolList(uncoveredSales)}</strong>. O custo e o ganho dessas
      vendas são desconhecidos e ficaram fora dos totais. O saldo desses ativos
      também pode estar errado.
    </ReportWarning>
  );
}

/** Not an error: these dates may be right, but the app cannot tell. */
export function YearEndNote({
  baseYear,
  transactions,
}: {
  baseYear: number;
  transactions: YearEndTransaction[];
}) {
  if (transactions.length === 0) return null;
  return (
    <div role="note" className="rounded-lg border bg-muted px-4 py-3 text-sm">
      <p className="font-medium">
        Confira os dividendos de dezembro de {baseYear - 1} e {baseYear}
      </p>
      <p className="mt-1">
        Os dividendos de <strong>{symbolList(transactions)}</strong> foram
        contados no ano da data registrada. Se foram pagos só em janeiro,
        pertencem ao ano seguinte. Dividendos importados usam a data ex.
      </p>
    </div>
  );
}

function ReportWarning({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm"
    >
      <p className="font-medium text-destructive">{title}</p>
      <p className="mt-1">{children}</p>
    </div>
  );
}

function symbolList(items: { symbol: string }[]): string {
  return [...new Set(items.map(({ symbol }) => symbol))].sort().join(", ");
}
