import { TableCell, TableRow } from "@/components/ui/table";
import { formatBRL, formatDay, gainColor } from "./format";
import { ReportTable } from "./report-table";
import type { getTaxReport } from "@/services/tax-report";

type TaxReport = Awaited<ReturnType<typeof getTaxReport>>;

export function CapitalGainsTable({ data }: { data: TaxReport }) {
  const { totals } = data;
  return (
    <ReportTable
      title="Ganho de Capital (Venda)"
      columns={[
        { label: "Data da Venda" },
        { label: "Liquidação (estimada)" },
        { label: "Ativo" },
        { label: "Quantidade Vendida", numeric: true },
        { label: "Valor de Venda (BRL)", numeric: true },
        { label: "Custo (BRL)", numeric: true },
        { label: "Ganho/Prejuízo (BRL)", numeric: true },
      ]}
      emptyMessage="Nenhuma venda registrada no ano-base."
    >
      {data.capitalGains.map((gain, i) => (
        <TableRow key={i}>
          <TableCell>{formatDay(gain.date)}</TableCell>
          <TableCell>{formatDay(gain.settlementDate)}</TableCell>
          <TableCell className="font-medium">{gain.symbol}</TableCell>
          <TableCell className="text-right">{gain.quantity.toFixed(4)}</TableCell>
          <TableCell className="text-right">{formatBRL(gain.saleValueBrl)}</TableCell>
          <TableCell className="text-right">{formatBRL(gain.costBrl)}</TableCell>
          <TableCell className={`text-right ${gainColor(gain.gainLossBrl)}`}>
            {formatBRL(gain.gainLossBrl)}
          </TableCell>
        </TableRow>
      ))}
      {data.capitalGains.length > 0 && (
        <TableRow className="font-bold bg-muted/50">
          <TableCell colSpan={6}>RESULTADO LÍQUIDO DO ANO</TableCell>
          <TableCell className={`text-right ${gainColor(totals.salesNetGainBrl)}`}>{formatBRL(totals.salesNetGainBrl)}</TableCell>
        </TableRow>
      )}
    </ReportTable>
  );
}
