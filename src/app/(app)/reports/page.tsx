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
import {
  FIRST_ANNUAL_TAX_YEAR,
  type MissingRate,
  type UncoveredSale,
  type YearEndTransaction,
} from "@/domain/tax/tax-report";
import { formatCurrency } from "@/lib/format";
import { getTaxReport } from "@/services/tax-report";
import { Children, type ReactNode } from "react";
import { RefundableCheckbox } from "./refundable-checkbox";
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

  const { totals } = data;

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
        <UncoveredSalesWarning uncoveredSales={data.uncoveredSales} />
        <YearEndNote baseYear={baseYear} transactions={data.yearEndTransactions} />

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
              <TableCell className="text-right">{formatBRL(totals.costBrl)}</TableCell>
              <TableCell className="text-right">-</TableCell>
              <TableCell className="text-right">{formatBRL(totals.prevYearCostBrl)}</TableCell>
              <TableCell className="text-right">{formatBRL(totals.costBrl - totals.prevYearCostBrl)}</TableCell>
            </TableRow>
          )}
        </ReportTable>

        {/* GANHO DE CAPITAL */}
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

        {/* DIVIDENDOS RECEBIDOS NO ANO */}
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

        {/* APURAÇÃO DO IMPOSTO */}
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

        {/* RESUMO FINAL */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Card className="bg-muted">
            <CardContent className="p-6">
              <p className="text-sm opacity-80">Patrimônio (Bens e Direitos)</p>
              <p className="text-3xl font-bold mt-2">{formatBRL(totals.costBrl)}</p>
              <p className="text-xs opacity-60 mt-1">Valor a declarar em 31/12/{baseYear}</p>
            </CardContent>
          </Card>

          <Card className="bg-muted">
            <CardContent className="p-6">
              <p className="text-sm text-muted-foreground">Imposto Estimado no Ano</p>
              <p className="text-3xl font-bold mt-2">{formatBRL(totals.taxOwedBrl)}</p>
              <p className="text-xs text-muted-foreground mt-1">
                {totals.taxOwedBrl === null
                  ? `Não calculado: a Lei 14.754/2023 vale a partir de ${FIRST_ANNUAL_TAX_YEAR}`
                  : `15% de ${formatBRL(totals.taxableBrl)}. Prejuízo de anos anteriores: ${formatBRL(totals.previousLossesBrl)} · A compensar nos próximos: ${formatBRL(totals.lossCarriedForwardBrl)}`}
              </p>
            </CardContent>
          </Card>
        </div>

      </div>
    </Page>
  );
}

/** An unknown value is shown as a dash, never as zero. */
const formatBRL = (value: number | null) =>
  value === null ? "–" : formatCurrency(value, "BRL");

const formatDay = (date: Date) =>
  date.toLocaleDateString("pt-BR", { timeZone: "UTC" });

function gainColor(value: number | null): string {
  if (value === null) return "";
  return value >= 0 ? "text-emerald-600" : "text-rose-600";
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

function UncoveredSalesWarning({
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
function YearEndNote({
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
