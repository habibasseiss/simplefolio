import { SetActions, SetHeader } from "@/components/header-context";
import { Page } from "@/components/page";
import { getCurrentUserId } from "@/data/user";
import { getTaxReport } from "@/services/tax-report";
import { AssetSummaryTable } from "./asset-summary-table";
import { CapitalGainsTable } from "./capital-gains-table";
import { DividendsTable } from "./dividends-table";
import {
  MissingRatesWarning,
  UncoveredSalesWarning,
  YearEndNote,
} from "./report-warnings";
import { SummaryCards } from "./summary-cards";
import { TaxResultsTable } from "./tax-results-table";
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
        <AssetSummaryTable data={data} />

        {/* GANHO DE CAPITAL */}
        <CapitalGainsTable data={data} />

        {/* DIVIDENDOS RECEBIDOS NO ANO */}
        <DividendsTable data={data} />

        {/* APURAÇÃO DO IMPOSTO */}
        <TaxResultsTable data={data} />

        {/* RESUMO FINAL */}
        <SummaryCards totals={data.totals} baseYear={baseYear} />
      </div>
    </Page>
  );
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
