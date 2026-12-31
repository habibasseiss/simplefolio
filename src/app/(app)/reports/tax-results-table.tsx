import { TableCell, TableRow } from "@/components/ui/table";
import { RefundableCheckbox } from "./refundable-checkbox";
import { formatBRL, gainColor } from "./format";
import { ReportTable } from "./report-table";
import type { getTaxReport } from "@/services/tax-report";

type TaxReport = Awaited<ReturnType<typeof getTaxReport>>;

export function TaxResultsTable({ data }: { data: TaxReport }) {
  const { totals } = data;
  return (
    <>
      <ReportTable
        title="Apuração do Imposto por Ativo – Lei 14.754/2023"
        columns={[
          { label: "Ativo" },
          { label: "Rendimento ou Perda (BRL)", numeric: true },
          { label: "Imposto Pago no Exterior (BRL)", numeric: true },
          { label: "Retenção Reembolsável" },
          { label: "Imposto (15%) (BRL)", numeric: true },
          { label: "Crédito do Exterior (BRL)", numeric: true },
          { label: "Base de Cálculo (BRL)", numeric: true },
        ]}
        emptyMessage="Nenhuma venda ou dividendo no ano-base."
      >
        {data.assetResults.map((asset) => (
          <TableRow key={asset.symbol}>
            <TableCell className="font-medium">{asset.symbol}</TableCell>
            <TableCell className={`text-right ${gainColor(asset.incomeBrl)}`}>{formatBRL(asset.incomeBrl)}</TableCell>
            <TableCell className="text-right">{formatBRL(asset.foreignTaxBrl)}</TableCell>
            <TableCell>
              {(asset.foreignTaxBrl > 0 || asset.isWithholdingRefundable) && (
                <RefundableCheckbox symbol={asset.symbol} isRefundable={asset.isWithholdingRefundable} />
              )}
            </TableCell>
            <TableCell className="text-right">{formatBRL(asset.taxBrl)}</TableCell>
            <TableCell className="text-right">{formatBRL(asset.foreignTaxCreditBrl)}</TableCell>
            <TableCell className="text-right">{formatBRL(asset.resultBrl)}</TableCell>
          </TableRow>
        ))}
        {data.assetResults.length > 0 && (
          <TableRow className="font-bold bg-muted/50">
            <TableCell colSpan={5}>RESULTADO DO ANO</TableCell>
            <TableCell className="text-right">{formatBRL(totals.foreignTaxCreditBrl)}</TableCell>
            <TableCell className="text-right">{formatBRL(totals.resultBrl)}</TableCell>
          </TableRow>
        )}
      </ReportTable>
      <p className="-mt-6 text-xs text-muted-foreground">
        Marque &quot;Retenção Reembolsável&quot; quando o imposto retido puder
        ser recuperado no exterior, como em ETFs de títulos do Tesouro dos
        EUA. Ele não gera crédito no Brasil. A marcação vale para todos os anos.
      </p>
    </>
  );
}
