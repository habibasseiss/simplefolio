import { TableCell, TableRow } from "@/components/ui/table";
import { formatCurrency } from "@/lib/format";
import { formatBRL } from "./format";
import { ReportTable } from "./report-table";
import type { getTaxReport } from "@/services/tax-report";

type TaxReport = Awaited<ReturnType<typeof getTaxReport>>;

export function DividendsTable({ data }: { data: TaxReport }) {
  const { totals } = data;
  return (
    <ReportTable
      title="Dividendos Recebidos no Ano"
      columns={[
        { label: "Ativo" },
        { label: "Valor Bruto (moeda original)", numeric: true },
        { label: "Valor Bruto (BRL)", numeric: true },
        { label: "Imposto Retido no Exterior (moeda original)", numeric: true },
        { label: "Imposto Retido no Exterior (BRL)", numeric: true },
        { label: "Valor Líquido (BRL)", numeric: true },
      ]}
      emptyMessage="Nenhum dividendo recebido no ano-base."
    >
      {data.dividends.map((div, i) => (
        <TableRow key={i}>
          <TableCell className="font-medium">{div.symbol}</TableCell>
          <TableCell className="text-right">{formatCurrency(div.gross, div.currency)}</TableCell>
          <TableCell className="text-right">{formatBRL(div.grossBrl)}</TableCell>
          <TableCell className="text-right text-rose-600">{formatCurrency(div.taxWithheld, div.currency)}</TableCell>
          <TableCell className="text-right text-rose-600">{formatBRL(div.taxWithheldBrl)}</TableCell>
          <TableCell className="text-right font-medium text-emerald-600">{formatBRL(div.grossBrl - div.taxWithheldBrl)}</TableCell>
        </TableRow>
      ))}
      {data.dividends.length > 0 && (
        <TableRow className="font-bold bg-muted/50">
          <TableCell colSpan={2}>TOTAL</TableCell>
          <TableCell className="text-right">{formatBRL(totals.dividendsGrossBrl)}</TableCell>
          <TableCell />
          <TableCell className="text-right">{formatBRL(totals.taxWithheldBrl)}</TableCell>
          <TableCell className="text-right">{formatBRL(totals.dividendsGrossBrl - totals.taxWithheldBrl)}</TableCell>
        </TableRow>
      )}
    </ReportTable>
  );
}
