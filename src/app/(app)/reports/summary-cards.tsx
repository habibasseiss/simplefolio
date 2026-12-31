import { Card, CardContent } from "@/components/ui/card";
import { FIRST_ANNUAL_TAX_YEAR } from "@/domain/tax/tax-report";
import type { getTaxReport } from "@/services/tax-report";
import { formatBRL } from "./format";

type Totals = Awaited<ReturnType<typeof getTaxReport>>["totals"];

export function SummaryCards({
  totals,
  baseYear,
}: {
  totals: Totals;
  baseYear: number;
}) {
  return (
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
  );
}
