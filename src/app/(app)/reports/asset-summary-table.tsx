import { TableCell, TableRow } from "@/components/ui/table";
import { formatBRL } from "./format";
import { ReportTable } from "./report-table";
import type { getTaxReport } from "@/services/tax-report";

type TaxReport = Awaited<ReturnType<typeof getTaxReport>>;

export function AssetSummaryTable({ data }: { data: TaxReport }) {
  const { totals } = data;
  return (
    <ReportTable
      title="Resumo por Ativo – Bens e Direitos"
      columns={[
        { label: "Ativo" },
        { label: "Quantidade Atual", numeric: true },
        { label: "Custo Total (BRL)", numeric: true },
        { label: "Custo Médio (BRL)", numeric: true },
        { label: "Situação Ano Anterior (BRL)", numeric: true },
        { label: "Variação (BRL)", numeric: true },
      ]}
      emptyMessage="Nenhum ativo encontrado para o ano-base."
    >
      {data.assets.map((asset) => (
        <TableRow key={asset.symbol}>
          <TableCell className="font-medium">{asset.symbol}</TableCell>
          <TableCell className="text-right">{asset.quantity.toFixed(4)}</TableCell>
          <TableCell className="text-right">{formatBRL(asset.totalCostBrl)}</TableCell>
          <TableCell className="text-right">{formatBRL(asset.avgCostBrl)}</TableCell>
          <TableCell className="text-right">{formatBRL(asset.prevYearTotalCostBrl)}</TableCell>
          <TableCell className={`text-right ${asset.variationBrl >= 0 ? "text-emerald-600" : "text-rose-600"}`}>
            {asset.variationBrl > 0 ? "+" : ""}{formatBRL(asset.variationBrl)}
          </TableCell>
        </TableRow>
      ))}
      {data.assets.length > 0 && (
        <TableRow className="font-bold bg-muted/50">
          <TableCell colSpan={2}>TOTAL GERAL</TableCell>
          <TableCell className="text-right">{formatBRL(totals.costBrl)}</TableCell>
          <TableCell className="text-right">-</TableCell>
          <TableCell className="text-right">{formatBRL(totals.prevYearCostBrl)}</TableCell>
          <TableCell className="text-right">{formatBRL(totals.costBrl - totals.prevYearCostBrl)}</TableCell>
        </TableRow>
      )}
    </ReportTable>
  );
}
