import { toIsoDate } from "@/domain/dates";

/**
 * Client for the Banco Central do Brasil PTAX API.
 * Responses are not HTTP-cached: today's rate is published during the day, and
 * the `FxRateHistory` table already stores everything we fetch.
 */
const BASE_URL =
  "https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata";

export interface PtaxRate {
  buy: number;
  sell: number;
}

interface PtaxRow {
  cotacaoCompra: number;
  cotacaoVenda: number;
  /** e.g. "2024-03-15 13:07:42.923" */
  dataHoraCotacao: string;
  /** Absent on the USD endpoint, which only returns closing rates. */
  tipoBoletim?: string;
}

/** The API expects quoted 'MM-DD-YYYY' dates. */
function formatParam(date: Date): string {
  const [year, month, day] = toIsoDate(date).split("-");
  return `'${month}-${day}-${year}'`;
}

function buildUrl(currency: string, from: Date, to: Date): string {
  const range = `@dataInicial=${formatParam(from)}&@dataFinalCotacao=${formatParam(to)}&$format=json`;
  const rangeArgs =
    "dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao";
  return currency === "USD"
    ? `${BASE_URL}/CotacaoDolarPeriodo(${rangeArgs})?${range}`
    : `${BASE_URL}/CotacaoMoedaPeriodo(moeda=@moeda,${rangeArgs})?@moeda='${encodeURIComponent(currency)}'&${range}`;
}

/**
 * Official closing rates for `currency`/BRL, keyed by ISO date. Weekends and
 * Brazilian holidays are absent.
 */
export async function fetchPtaxRates(
  currency: string,
  from: Date,
  to: Date,
): Promise<Map<string, PtaxRate>> {
  const response = await fetch(buildUrl(currency, from, to), {
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`PTAX request for ${currency} failed: ${response.status}`);
  }

  const { value } = (await response.json()) as { value: PtaxRow[] };
  return new Map(
    value
      .filter((row) => (row.tipoBoletim ?? "Fechamento") === "Fechamento")
      .map((row) => [
        row.dataHoraCotacao.slice(0, 10),
        { buy: row.cotacaoCompra, sell: row.cotacaoVenda },
      ]),
  );
}
