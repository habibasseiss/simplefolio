import { z } from "zod";
import { addDays, toIsoDate } from "@/domain/dates";
import {
  PTAX_LOOKBACK_DAYS,
  PTAX_MAX_DATES_PER_RUN,
  PtaxFetchError,
  type PtaxRate,
} from "@/domain/transaction/ptax";
import { defined } from "@/domain/required";

export type { PtaxRate };

/**
 * Banco Central do Brasil PTAX rates, read through BrasilAPI because the
 * official API refuses requests from Cloudflare Workers.
 * Responses are not HTTP-cached: the `FxRateHistory` table already stores
 * everything we fetch.
 */
const BASE_URL = "https://brasilapi.com.br/api/cambio/v1/cotacao";

const CLOSING_BULLETIN = "FECHAMENTO PTAX";
const MAX_PARALLEL_REQUESTS = 2;
const TIMEOUT_MS = 15_000;
/** Refused or throttled: asking again would only make it worse. */
const STOP_STATUSES = new Set([403, 429]);

const responseSchema = z.object({
  moeda: z.string(),
  data: z.iso.date(),
  cotacoes: z.array(z.looseObject({ tipo_boletim: z.string() })),
});

const closingSchema = z.object({
  cotacao_compra: z.number().finite().positive(),
  cotacao_venda: z.number().finite().positive(),
});

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`failed: ${status}`);
  }
}

/** The closing rate that applies to `isoDate`, and the day it was published. */
async function fetchRate(currency: string, isoDate: string) {
  const response = await fetch(
    `${BASE_URL}/${encodeURIComponent(currency)}/${isoDate}`,
    {
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; PortfolioSync/1.0)",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!response.ok) throw new HttpError(response.status);

  const body = responseSchema.safeParse(
    await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) throw new Error("returned invalid JSON");
      throw error;
    }),
  );
  if (!body.success) throw new Error("returned an unexpected response");

  const { moeda, data, cotacoes } = body.data;
  if (moeda !== currency) throw new Error("returned another currency");
  const oldest = toIsoDate(addDays(new Date(isoDate), -PTAX_LOOKBACK_DAYS));
  if (data > isoDate || data < oldest) {
    throw new Error(`returned a rate of ${data}, outside the accepted days`);
  }
  const closing = cotacoes.filter(
    (row) => row.tipo_boletim === CLOSING_BULLETIN,
  );
  if (closing.length !== 1) {
    throw new Error(`returned ${closing.length} closing rates`);
  }
  const rate = closingSchema.safeParse(closing[0]);
  if (!rate.success) throw new Error("returned an invalid closing rate");

  return {
    date: data,
    rate: { buy: rate.data.cotacao_compra, sell: rate.data.cotacao_venda },
  };
}

/**
 * Official closing rates for `currency`/BRL that apply to `dates`, keyed by the
 * ISO date they were published on: weekends and holidays get the business day
 * before. Today and future dates are not requested, as there is no rate yet.
 * Throws `PtaxFetchError`, holding the rates it did get, when a date fails or
 * is left for the next run.
 */
export async function fetchPtaxRates(
  currency: string,
  dates: readonly Date[],
): Promise<Map<string, PtaxRate>> {
  const today = toIsoDate(new Date());
  const past = [...new Set(dates.map(toIsoDate))]
    .filter((date) => date < today)
    .sort();
  // Oldest first, so that successive runs make progress.
  const queue = past.slice(0, PTAX_MAX_DATES_PER_RUN);

  const rates = new Map<string, PtaxRate>();
  const unresolved = new Set(past);
  const failures: string[] = [];
  let next = 0;
  let stopped = false;
  let status: number | undefined;

  function recordFailure(isoDate: string, error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    const failure = `${isoDate} ${reason}`;
    if (error instanceof HttpError && STOP_STATUSES.has(error.status)) {
      stopped = true;
      failures.unshift(failure);
      status = error.status;
      return;
    }
    // The status belongs to the failure that gets reported: the first.
    if (failures.length === 0 && error instanceof HttpError) {
      status = error.status;
    }
    failures.push(failure);
  }

  async function worker() {
    while (!stopped && next < queue.length) {
      const isoDate = defined(queue[next++]);
      try {
        const { date, rate } = await fetchRate(currency, isoDate);
        rates.set(date, rate);
        unresolved.delete(isoDate);
      } catch (error) {
        recordFailure(isoDate, error);
      }
    }
  }
  await Promise.all(Array.from({ length: MAX_PARALLEL_REQUESTS }, worker));

  if (unresolved.size > 0) {
    const problem = failures.length
      ? `: ${failures[0]}`
      : ` is limited to ${PTAX_MAX_DATES_PER_RUN} dates per run`;
    throw new PtaxFetchError(
      `PTAX request for ${currency}${problem} (${unresolved.size} date(s) without an answer)`,
      rates,
      unresolved,
      status,
    );
  }
  return rates;
}
