import { SetActions, SetHeader } from "@/components/header-context";
import { Page } from "@/components/page";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getCurrentUserId } from "@/data/user";
import type { MissingRate } from "@/domain/tax/tax-report";
import { formatCurrency } from "@/lib/format";
import { getTaxReport } from "@/services/tax-report";
import { Children, type ReactNode } from "react";
import { YearSelector } from "./year-selector";

export default async function ReportsPage(props: {
  searchParams: Promise<{ year?: string | string[] }>;
}) {
  const { year } = await props.searchParams;
  const currentYear = new Date().getUTCFullYear();
  const baseYear = parseYear(year, currentYear) ?? currentYear - 1;

  // Provide a few recent years
  const availableYears = Array.from({ length: 5 }, (_, i) => currentYear - i);

  const data = await getTaxReport(getCurrentUserId(), baseYear);

  const totalAssetsBrl = sumOf(data.assets, (a) => a.totalCostBrl);
  const totalTaxesBrl = sumOf(data.capitalGains, (g) => g.tax15Brl);

  return (
    <Page>
      <SetHeader>
        <h1 className="text-base font-medium">Relatório para Declaração de IR</h1>
      </SetHeader>
      <SetActions>
        <YearSelector currentYear={baseYear} availableYears={availableYears} />
      </SetActions>

      <div className="flex flex-col gap-8 pb-12">
        <MissingRatesWarning missingRates={data.missingRates} />

        {/* RESUMO POR ATIVO */}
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
              <TableCell className="text-right">{formatBRL(totalAssetsBrl)}</TableCell>
              <TableCell className="text-right">-</TableCell>
              <TableCell className="text-right">{formatBRL(sumOf(data.assets, (a) => a.prevYearTotalCostBrl))}</TableCell>
              <TableCell className="text-right">{formatBRL(sumOf(data.assets, (a) => a.variationBrl))}</TableCell>
            </TableRow>
          )}
        </ReportTable>

        {/* GANHO DE CAPITAL */}
        <ReportTable
          title="Ganho de Capital (Venda)"
          columns={[
            { label: "Data da Venda" },
            { label: "Ativo" },
            { label: "Quantidade Vendida", numeric: true },
            { label: "Valor de Venda (BRL)", numeric: true },
            { label: "Custo (BRL)", numeric: true },
            { label: "Ganho/Prejuízo (BRL)", numeric: true },
            { label: "Imposto (15%) (BRL)", numeric: true },
          ]}
          emptyMessage="Nenhuma venda registrada no ano-base."
        >
          {data.capitalGains.map((gain, i) => (
            <TableRow key={i}>
              <TableCell>{gain.date.toLocaleDateString("pt-BR", { timeZone: "UTC" })}</TableCell>
              <TableCell className="font-medium">{gain.symbol}</TableCell>
              <TableCell className="text-right">{gain.quantity.toFixed(4)}</TableCell>
              <TableCell className="text-right">{formatBRL(gain.saleValueBrl)}</TableCell>
              <TableCell className="text-right">{formatBRL(gain.costBrl)}</TableCell>
              <TableCell className={`text-right ${gain.gainLossBrl >= 0 ? "text-emerald-600" : "text-rose-600"}`}>
                {formatBRL(gain.gainLossBrl)}
              </TableCell>
              <TableCell className="text-right">{formatBRL(gain.tax15Brl)}</TableCell>
            </TableRow>
          ))}
        </ReportTable>

        {/* DIVIDENDOS RECEBIDOS NO ANO */}
        <ReportTable
          title="Dividendos Recebidos no Ano"
          columns={[
            { label: "Ativo" },
            { label: "Valor Bruto (USD)", numeric: true },
            { label: "Valor Bruto (BRL)", numeric: true },
            { label: "Imposto Retido no Exterior (USD)", numeric: true },
            { label: "Imposto Retido no Exterior (BRL)", numeric: true },
            { label: "Valor Líquido (BRL)", numeric: true },
          ]}
          emptyMessage="Nenhum dividendo recebido no ano-base."
        >
          {data.dividends.map((div, i) => (
            <TableRow key={i}>
              <TableCell className="font-medium">{div.symbol}</TableCell>
              <TableCell className="text-right">{formatUSD(div.grossUsd)}</TableCell>
              <TableCell className="text-right">{formatBRL(div.grossBrl)}</TableCell>
              <TableCell className="text-right text-rose-600">{formatUSD(div.taxWithheldUsd)}</TableCell>
              <TableCell className="text-right text-rose-600">{formatBRL(div.taxWithheldBrl)}</TableCell>
              <TableCell className="text-right font-medium text-emerald-600">{formatBRL(div.grossBrl - div.taxWithheldBrl)}</TableCell>
            </TableRow>
          ))}
        </ReportTable>

        {/* RESUMO FINAL */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Card className="bg-muted">
            <CardContent className="p-6">
              <p className="text-sm opacity-80">Patrimônio (Bens e Direitos)</p>
              <p className="text-3xl font-bold mt-2">{formatBRL(totalAssetsBrl)}</p>
              <p className="text-xs opacity-60 mt-1">Valor a declarar em 31/12/{baseYear}</p>
            </CardContent>
          </Card>

          <Card className="bg-muted">
            <CardContent className="p-6">
              <p className="text-sm text-muted-foreground">Impostos no Ano</p>
              <p className="text-3xl font-bold mt-2">{formatBRL(totalTaxesBrl)}</p>
              <p className="text-xs text-muted-foreground mt-1">Baseado em operações de venda</p>
            </CardContent>
          </Card>
        </div>

      </div>
    </Page>
  );
}

const formatBRL = (value: number) => formatCurrency(value, "BRL");
const formatUSD = (value: number) => formatCurrency(value, "USD");

function sumOf<T>(items: T[], pick: (item: T) => number): number {
  return items.reduce((sum, item) => sum + pick(item), 0);
}

/** Null unless `value` is a year from 1900 to the current one. */
function parseYear(
  value: string | string[] | undefined,
  currentYear: number,
): number | null {
  if (typeof value !== "string" || !/^\d{4}$/.test(value)) return null;
  const year = Number(value);
  return year >= 1900 && year <= currentYear ? year : null;
}

/** `children` are the body rows; without any, `emptyMessage` is shown. */
function ReportTable({
  title,
  columns,
  emptyMessage,
  children,
}: {
  title: string;
  columns: { label: string; numeric?: boolean }[];
  emptyMessage: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base font-semibold text-primary">
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map(({ label, numeric }) => (
                <TableHead key={label} className={numeric ? "text-right" : undefined}>
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {/* Unlike count(), toArray() ignores `false` */}
            {Children.toArray(children).length > 0 ? children : (
              <TableRow>
                <TableCell colSpan={columns.length} className="text-center py-6 text-muted-foreground">
                  {emptyMessage}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function MissingRatesWarning({ missingRates }: { missingRates: MissingRate[] }) {
  if (missingRates.length === 0) return null;
  const symbols = [...new Set(missingRates.map(({ symbol }) => symbol))].sort();

  return (
    <div
      role="alert"
      className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm"
    >
      <p className="font-medium text-destructive">
        Relatório incompleto: falta a cotação PTAX de {missingRates.length}{" "}
        {missingRates.length === 1 ? "operação" : "operações"}
      </p>
      <p className="mt-1">
        Estes ativos foram omitidos das tabelas e dos totais:{" "}
        <strong>{symbols.join(", ")}</strong>. Execute &quot;Sync All&quot; em
        Settings para buscar as cotações e abra o relatório novamente.
      </p>
    </div>
  );
}
