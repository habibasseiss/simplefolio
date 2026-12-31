import { z } from "zod";
import type { PricePoint } from "@/domain/portfolio/types";
import type { PtaxRate } from "@/integrations/ptax";
import type { Dividend, Quote, SymbolMatch } from "@/integrations/types";

export const REQUIRED_PROBES = [
  "symbolSearch",
  "metadata",
  "quote",
  "historicalPrices",
  "dividends",
  "fx",
  "ptax",
] as const;

export type ProbeName = (typeof REQUIRED_PROBES)[number];
export type ProviderGroup = "yahoo" | "ptax";

export const EXPECTED_PROBE_PROVIDERS = {
  symbolSearch: "yahoo",
  metadata: "yahoo",
  quote: "yahoo",
  historicalPrices: "yahoo",
  dividends: "yahoo",
  fx: "yahoo",
  ptax: "ptax",
} as const satisfies Record<ProbeName, ProviderGroup>;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KNOWN_SYMBOL = "AAPL";
const KNOWN_FX_CURRENCY = "BRL";
const KNOWN_HISTORY_FROM = new Date("2020-08-01T00:00:00.000Z");
const KNOWN_DIVIDENDS_FROM = new Date("2024-01-01T00:00:00.000Z");
const KNOWN_PTAX_DATES = [11, 12, 13, 14, 15].map(
  (day) => new Date(Date.UTC(2024, 2, day)),
);
/** Good Friday, a bank holiday: the rate of the day before applies. */
const KNOWN_PTAX_HOLIDAY = "2024-03-29";
const KNOWN_PTAX_HOLIDAY_RATE_DATE = "2024-03-28";
const KNOWN_PTAX_DATE = "2024-03-15";

/**
 * Verified public provenance (2026-12-29) for AAPL weekly split-only close:
 * - Source: Yahoo Finance v8 chart API
 *   `https://query1.finance.yahoo.com/v8/finance/chart/AAPL?period1=1596240000&period2=1598918400&interval=1wk`
 *   and `yahoo-finance2@4.1.0` `yahoo.chart("AAPL", { period1: 2020-08-01, interval: "1wk" })`.
 * - Weekly bar `2020-08-03T04:00:00.000Z` -> UTC midnight `2020-08-03` (week ending Fri 2020-08-07).
 * - Historical pre-split Fri 2020-08-07 close was $444.45; after the 4-for-1 split on 2020-08-31:
 *   `$444.45 / 4 = 111.1125` (Yahoo float32 `close`: `111.11250305175781`).
 * - Dividend-adjusted `adjclose` on the same bar was `107.60159301757812` (~$3.51 / 3.16% lower,
 *   decreasing further with each subsequent quarterly dividend).
 * A +/-$0.05 tolerance accepts float32 rounding on split-only `close` while rejecting both
 * unsplit (~$444.45) and dividend-adjusted (`adjclose` <= ~$107.60) series.
 */
export const KNOWN_SPLIT_ONLY_DATE = "2020-08-03";
export const KNOWN_SPLIT_ONLY_CLOSE = 111.1125;
export const KNOWN_SPLIT_ONLY_TOLERANCE = 0.05;

export interface ProbeSummaryMap {
  symbolSearch: {
    query: typeof KNOWN_SYMBOL;
    matchCount: number;
    topTicker: string;
  };
  metadata: {
    symbol: typeof KNOWN_SYMBOL;
    name: string;
    exchange: string;
  };
  quote: {
    symbol: typeof KNOWN_SYMBOL;
    price: number;
    currency: "USD";
    tradingDay: string;
  };
  historicalPrices: {
    symbol: typeof KNOWN_SYMBOL;
    pointCount: number;
    pointsIn2024: number;
    knownSplitOnlyDate: typeof KNOWN_SPLIT_ONLY_DATE;
    knownSplitOnlyClose: number;
    firstDate: string;
    lastDate: string;
  };
  dividends: {
    symbol: typeof KNOWN_SYMBOL;
    eventCount: number;
    countIn2024: number;
    latestExDate: string;
  };
  fx: {
    pair: "USD/BRL";
    rate: number;
  };
  ptax: {
    range: "2024-03-11..2024-03-15";
    usdCount: number;
    eurCount: number;
    usdKnownDate: typeof KNOWN_PTAX_DATE;
    holidayRequested: typeof KNOWN_PTAX_HOLIDAY;
    holidayRateDate: typeof KNOWN_PTAX_HOLIDAY_RATE_DATE;
    usdBuy: number;
    usdSell: number;
    eurBuy: number;
    eurSell: number;
  };
}

export type ProbeResultFor<N extends ProbeName> =
  | {
      name: N;
      provider: (typeof EXPECTED_PROBE_PROVIDERS)[N];
      ok: true;
      durationMs: number;
      summary: ProbeSummaryMap[N];
      error?: undefined;
    }
  | {
      name: N;
      provider: (typeof EXPECTED_PROBE_PROVIDERS)[N];
      ok: false;
      durationMs: number;
      summary?: undefined;
      error: string;
    };

export type ProbeResult = { [N in ProbeName]: ProbeResultFor<N> }[ProbeName];

export interface ProviderProbeReport {
  ok: boolean;
  runtime: "workerd" | "node";
  checkedAt: string;
  totalDurationMs: number;
  memory?: {
    rssBytes?: number;
    heapUsedBytes?: number;
  };
  probes: ProbeResult[];
}

export interface ProviderProbeDeps {
  searchSymbols: (query: string) => Promise<SymbolMatch[]>;
  fetchSymbolInfo: (ticker: string) => Promise<Omit<SymbolMatch, "ticker">>;
  fetchQuote: (symbol: string) => Promise<Quote | null>;
  fetchPrices: (ticker: string, from: Date) => Promise<PricePoint[]>;
  fetchDividends: (symbol: string, from?: Date) => Promise<Dividend[]>;
  fetchUsdRate: (currency: string) => Promise<number>;
  fetchPtaxRates: (
    currency: string,
    dates: readonly Date[],
  ) => Promise<Map<string, PtaxRate>>;
}

export interface RunProviderProbesOptions {
  redactSecrets?: readonly string[];
}

export interface ValidateProbeReportOptions {
  requireWorkerRuntime?: boolean;
}

export interface ProbeEndpointOptions {
  url: string;
  probeToken?: string;
  accessClientId?: string;
  accessClientSecret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  requireWorkerRuntime?: boolean;
}

export interface ProbeEndpointOutcome {
  ok: boolean;
  status?: number;
  durationMs: number;
  report?: ProviderProbeReport;
  error?: string;
}

function formatIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function loadDefaultDeps(): Promise<ProviderProbeDeps> {
  const [yahoo, ptax] = await Promise.all([
    import("@/integrations/yahoo"),
    import("@/integrations/ptax"),
  ]);
  return {
    searchSymbols: yahoo.searchSymbols,
    fetchSymbolInfo: yahoo.fetchSymbolInfo,
    fetchQuote: yahoo.fetchQuote,
    fetchPrices: (ticker, from) => yahoo.yahooPrices.fetchPrices(ticker, from),
    fetchDividends: yahoo.fetchDividends,
    fetchUsdRate: yahoo.fetchUsdRate,
    fetchPtaxRates: ptax.fetchPtaxRates,
  };
}

const symbolSearchSummarySchema = z
  .object({
    query: z.literal(KNOWN_SYMBOL),
    matchCount: z.number().int().min(1),
    topTicker: z.string().trim().min(1),
  })
  .strict();

const metadataSummarySchema = z
  .object({
    symbol: z.literal(KNOWN_SYMBOL),
    name: z.string().trim().min(1),
    exchange: z.string().trim().min(1),
  })
  .strict();

const quoteSummarySchema = z
  .object({
    symbol: z.literal(KNOWN_SYMBOL),
    price: z.number().finite().positive(),
    currency: z.literal("USD"),
    tradingDay: z.string().regex(ISO_DATE_RE),
  })
  .strict();

const historicalPricesSummarySchema = z
  .object({
    symbol: z.literal(KNOWN_SYMBOL),
    pointCount: z.number().int().min(46),
    pointsIn2024: z.number().int().min(45),
    knownSplitOnlyDate: z.literal(KNOWN_SPLIT_ONLY_DATE),
    knownSplitOnlyClose: z
      .number()
      .finite()
      .refine(
        (close) =>
          Math.abs(close - KNOWN_SPLIT_ONLY_CLOSE) <=
          KNOWN_SPLIT_ONLY_TOLERANCE,
        {
          message: `knownSplitOnlyClose must be within +/-${KNOWN_SPLIT_ONLY_TOLERANCE} of ${KNOWN_SPLIT_ONLY_CLOSE}`,
        },
      ),
    firstDate: z.string().regex(ISO_DATE_RE),
    lastDate: z.string().regex(ISO_DATE_RE),
  })
  .strict()
  .refine(
    (s) =>
      s.pointCount >= s.pointsIn2024 &&
      s.firstDate <= s.knownSplitOnlyDate &&
      s.lastDate >= "2024-12-01" &&
      s.firstDate <= s.lastDate,
    {
      message: "historicalPrices summary date range or counts are inconsistent",
    },
  );

const dividendsSummarySchema = z
  .object({
    symbol: z.literal(KNOWN_SYMBOL),
    eventCount: z.number().int().min(4),
    countIn2024: z.number().int().min(4),
    latestExDate: z.string().regex(ISO_DATE_RE),
  })
  .strict()
  .refine((s) => s.eventCount >= s.countIn2024 && s.latestExDate >= "2024-01-01", {
    message: "dividends summary counts or latestExDate are inconsistent",
  });

const fxSummarySchema = z
  .object({
    pair: z.literal(`USD/${KNOWN_FX_CURRENCY}`),
    rate: z.number().finite().positive(),
  })
  .strict();

const ptaxSummarySchema = z
  .object({
    range: z.literal("2024-03-11..2024-03-15"),
    usdCount: z.number().int().min(5),
    eurCount: z.number().int().min(5),
    usdKnownDate: z.literal(KNOWN_PTAX_DATE),
    holidayRequested: z.literal(KNOWN_PTAX_HOLIDAY),
    holidayRateDate: z.literal(KNOWN_PTAX_HOLIDAY_RATE_DATE),
    usdBuy: z.number().finite().positive(),
    usdSell: z.number().finite().positive(),
    eurBuy: z.number().finite().positive(),
    eurSell: z.number().finite().positive(),
  })
  .strict()
  .refine((s) => s.usdSell >= s.usdBuy && s.eurSell >= s.eurBuy, {
    message: "PTAX sell rates must be >= buy rates",
  });

function makeProbeSchemas<N extends ProbeName, S extends z.ZodTypeAny>(
  name: N,
  summarySchema: S,
) {
  const provider = EXPECTED_PROBE_PROVIDERS[name];
  return [
    z
      .object({
        name: z.literal(name),
        provider: z.literal(provider),
        ok: z.literal(true),
        durationMs: z.number().finite().nonnegative(),
        summary: summarySchema,
      })
      .strict(),
    z
      .object({
        name: z.literal(name),
        provider: z.literal(provider),
        ok: z.literal(false),
        durationMs: z.number().finite().nonnegative(),
        error: z.string().trim().min(1),
      })
      .strict(),
  ] as const;
}

const probeResultSchema = z.union([
  ...makeProbeSchemas("symbolSearch", symbolSearchSummarySchema),
  ...makeProbeSchemas("metadata", metadataSummarySchema),
  ...makeProbeSchemas("quote", quoteSummarySchema),
  ...makeProbeSchemas("historicalPrices", historicalPricesSummarySchema),
  ...makeProbeSchemas("dividends", dividendsSummarySchema),
  ...makeProbeSchemas("fx", fxSummarySchema),
  ...makeProbeSchemas("ptax", ptaxSummarySchema),
]);

const providerProbeReportSchema = z.object({
  ok: z.boolean(),
  runtime: z.enum(["workerd", "node"]),
  checkedAt: z.iso.datetime({ offset: true }),
  totalDurationMs: z.number().finite().nonnegative(),
  memory: z
    .object({
      rssBytes: z.number().finite().nonnegative().optional(),
      heapUsedBytes: z.number().finite().nonnegative().optional(),
    })
    .optional(),
  probes: z.array(probeResultSchema),
});

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

export function validateProbeUrl(
  rawUrl: string,
  label = "probe endpoint URL",
): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label}: must be an absolute http(s) URL`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid ${label}: protocol must be http or https`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error(
      `Invalid ${label}: embedded URL credentials are not allowed`,
    );
  }
  if (parsedUrl.protocol === "http:" && !isLoopbackHostname(parsedUrl.hostname)) {
    throw new Error(
      `Invalid ${label}: HTTPS is required outside loopback hosts`,
    );
  }
  return parsedUrl;
}

export function validateInvalidProbeUrl(
  rawInvalidUrl: string,
  primaryUrl: URL,
): URL {
  const parsedInvalid = validateProbeUrl(rawInvalidUrl, "invalid endpoint URL");
  if (parsedInvalid.origin !== primaryUrl.origin) {
    throw new Error(
      "Invalid invalid endpoint URL: --invalid-url must share the same origin as --url",
    );
  }
  return parsedInvalid;
}

function isUtcMidnight(date: Date): boolean {
  return (
    date instanceof Date &&
    !Number.isNaN(date.getTime()) &&
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  );
}

function detectRuntime(): "workerd" | "node" {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  if (nav?.userAgent === "Cloudflare-Workers") {
    return "workerd";
  }
  return "node";
}

function readMemoryUsage(): ProviderProbeReport["memory"] {
  if (
    typeof process !== "undefined" &&
    typeof process.memoryUsage === "function"
  ) {
    try {
      const mem = process.memoryUsage();
      return {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function sanitizeProbeError(
  raw: unknown,
  redactSecrets: readonly string[] = [],
): string {
  let text =
    raw instanceof Error
      ? raw.message || raw.name
      : typeof raw === "string"
        ? raw
        : String(raw);

  // Strip explicit secrets (raw, URI-encoded, and JSON-escaped)
  for (const secret of redactSecrets) {
    if (!secret) continue;
    text = text.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      text = text.split(encoded).join("[REDACTED]");
    }
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret) {
      text = text.split(jsonEscaped).join("[REDACTED]");
    }
  }

  // Strip URL basic auth credentials: https://user:pass@host -> https://[REDACTED]@host
  text = text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi,
    "$1[REDACTED]@",
  );

  // Strip sensitive query parameter values
  text = text.replace(
    /([?&](?:token|api[_-]?key|key|secret|password|passwd|auth|access_token|client_secret|cf_access_client_id|cf_access_client_secret|x_probe_token)=)([^&\s]+)/gi,
    "$1[REDACTED]",
  );

  // Strip Bearer / Basic auth tokens
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");

  // Strip sensitive header values if echoed
  text = text.replace(
    /\b(Authorization|CF-Access-Client-Secret|CF-Access-Client-Id|X-Probe-Token|Cookie|Set-Cookie)\s*[:=]\s*([^\r\n,;]+)/gi,
    "$1: [REDACTED]",
  );

  return text;
}

export function sanitizeProbeValue<T>(
  value: T,
  redactSecrets: readonly string[] = [],
): T {
  if (typeof value === "string") {
    return sanitizeProbeError(value, redactSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeProbeValue(item, redactSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const sanitizedKey = sanitizeProbeError(k, redactSecrets);
      out[sanitizedKey] = sanitizeProbeValue(v, redactSecrets);
    }
    return out as T;
  }
  return value;
}

async function runSingleProbe<N extends ProbeName>(
  name: N,
  fn: () => Promise<ProbeSummaryMap[N]>,
  redactSecrets: readonly string[],
): Promise<ProbeResultFor<N>> {
  const provider = EXPECTED_PROBE_PROVIDERS[name];
  const started = performance.now();
  try {
    const summary = sanitizeProbeValue(await fn(), redactSecrets);
    return {
      name,
      provider,
      ok: true,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      summary,
    };
  } catch (error) {
    return {
      name,
      provider,
      ok: false,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      error: sanitizeProbeError(error, redactSecrets),
    };
  }
}

export async function runProviderProbes(
  deps?: ProviderProbeDeps,
  options: RunProviderProbesOptions = {},
): Promise<ProviderProbeReport> {
  const resolvedDeps = deps ?? (await loadDefaultDeps());
  const redactSecrets = options.redactSecrets ?? [];
  const totalStart = performance.now();
  const probes: ProbeResult[] = [];

  probes.push(
    await runSingleProbe(
      "symbolSearch",
      async () => {
        const matches = await resolvedDeps.searchSymbols(KNOWN_SYMBOL);
        if (!Array.isArray(matches) || matches.length === 0) {
          throw new Error(`Symbol search for ${KNOWN_SYMBOL} returned no matches`);
        }
        const exact = matches.find((m) => m.ticker === KNOWN_SYMBOL);
        if (!exact) {
          throw new Error(
            `Symbol search for ${KNOWN_SYMBOL} did not include ${KNOWN_SYMBOL}`,
          );
        }
        const topTicker = matches[0]?.ticker?.trim();
        if (!topTicker) {
          throw new Error(
            `Symbol search for ${KNOWN_SYMBOL} returned empty top ticker`,
          );
        }
        return {
          query: KNOWN_SYMBOL,
          matchCount: matches.length,
          topTicker,
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "metadata",
      async () => {
        const info = await resolvedDeps.fetchSymbolInfo(KNOWN_SYMBOL);
        if (!info.name || info.name.trim().length === 0) {
          throw new Error(`Metadata probe returned empty name for ${KNOWN_SYMBOL}`);
        }
        if (!info.exchange || info.exchange.trim().length === 0) {
          throw new Error(
            `Metadata probe returned empty exchange for ${KNOWN_SYMBOL}`,
          );
        }
        return {
          symbol: KNOWN_SYMBOL,
          name: info.name,
          exchange: info.exchange,
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "quote",
      async () => {
        const quote = await resolvedDeps.fetchQuote(KNOWN_SYMBOL);
        if (!quote) {
          throw new Error(`Quote probe returned null for ${KNOWN_SYMBOL}`);
        }
        if (!Number.isFinite(quote.price) || quote.price <= 0) {
          throw new Error(`Quote probe returned non-positive price for ${KNOWN_SYMBOL}`);
        }
        if (quote.currency !== "USD") {
          throw new Error(
            `Quote probe returned unexpected currency ${quote.currency} for ${KNOWN_SYMBOL}`,
          );
        }
        if (!ISO_DATE_RE.test(quote.tradingDay)) {
          throw new Error(
            `Quote probe returned invalid tradingDay for ${KNOWN_SYMBOL}`,
          );
        }
        if (
          !Number.isFinite(quote.change) ||
          !Number.isFinite(quote.changePercent)
        ) {
          throw new Error(
            `Quote probe returned non-finite change metrics for ${KNOWN_SYMBOL}`,
          );
        }
        return {
          symbol: KNOWN_SYMBOL,
          price: quote.price,
          currency: quote.currency,
          tradingDay: quote.tradingDay,
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "historicalPrices",
      async () => {
        const points = await resolvedDeps.fetchPrices(KNOWN_SYMBOL, KNOWN_HISTORY_FROM);
        if (!Array.isArray(points) || points.length === 0) {
          throw new Error(`Historical prices returned empty series for ${KNOWN_SYMBOL}`);
        }

        let prevTime = -Infinity;
        let pointsIn2024 = 0;
        let knownSplitOnlyClose: number | null = null;

        for (const point of points) {
          if (!isUtcMidnight(point.date)) {
            throw new Error("Historical price date is not UTC midnight");
          }
          if (!Number.isFinite(point.close) || point.close <= 0) {
            throw new Error("Historical price contains non-positive or non-finite close");
          }
          if (point.currency !== "USD") {
            throw new Error(
              `Historical price returned unexpected currency ${point.currency}`,
            );
          }
          const time = point.date.getTime();
          if (time < prevTime) {
            throw new Error("Historical prices are not sorted oldest-first");
          }
          prevTime = time;

          const iso = formatIsoDate(point.date);
          if (iso >= "2024-01-01" && iso <= "2024-12-31") {
            pointsIn2024++;
          }
          if (iso === KNOWN_SPLIT_ONLY_DATE) {
            knownSplitOnlyClose = point.close;
          }
        }

        if (knownSplitOnlyClose === null) {
          throw new Error(
            `Historical prices missing known weekly bar ${KNOWN_SPLIT_ONLY_DATE} for ${KNOWN_SYMBOL}`,
          );
        }
        if (
          Math.abs(knownSplitOnlyClose - KNOWN_SPLIT_ONLY_CLOSE) >
          KNOWN_SPLIT_ONLY_TOLERANCE
        ) {
          throw new Error(
            `Historical prices failed split-only close check for ${KNOWN_SYMBOL} on ${KNOWN_SPLIT_ONLY_DATE}: expected ${KNOWN_SPLIT_ONLY_CLOSE} +/- ${KNOWN_SPLIT_ONLY_TOLERANCE}, got ${knownSplitOnlyClose} (possible unsplit or dividend-adjusted series)`,
          );
        }
        if (pointsIn2024 < 45) {
          throw new Error(
            `Historical prices missing expected 2024 trading weeks (got ${pointsIn2024})`,
          );
        }

        return {
          symbol: KNOWN_SYMBOL,
          pointCount: points.length,
          pointsIn2024,
          knownSplitOnlyDate: KNOWN_SPLIT_ONLY_DATE,
          knownSplitOnlyClose,
          firstDate: formatIsoDate(points[0]!.date),
          lastDate: formatIsoDate(points[points.length - 1]!.date),
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "dividends",
      async () => {
        const dividends = await resolvedDeps.fetchDividends(
          KNOWN_SYMBOL,
          KNOWN_DIVIDENDS_FROM,
        );
        if (!Array.isArray(dividends) || dividends.length === 0) {
          throw new Error(`Dividends probe returned no events for ${KNOWN_SYMBOL}`);
        }

        let prevTime = -Infinity;
        let countIn2024 = 0;

        for (const div of dividends) {
          if (!isUtcMidnight(div.exDate)) {
            throw new Error("Dividend exDate is not UTC midnight");
          }
          if (!Number.isFinite(div.amount) || div.amount <= 0) {
            throw new Error("Dividend amount is non-positive or non-finite");
          }
          const time = div.exDate.getTime();
          if (time < prevTime) {
            throw new Error("Dividends are not sorted oldest-first");
          }
          prevTime = time;
          const iso = formatIsoDate(div.exDate);
          if (iso >= "2024-01-01" && iso <= "2024-12-31") {
            countIn2024++;
          }
        }

        if (countIn2024 < 4) {
          throw new Error(
            `Dividends probe expected at least 4 quarterly payouts in 2024 for ${KNOWN_SYMBOL} (got ${countIn2024})`,
          );
        }

        return {
          symbol: KNOWN_SYMBOL,
          eventCount: dividends.length,
          countIn2024,
          latestExDate: formatIsoDate(dividends[dividends.length - 1]!.exDate),
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "fx",
      async () => {
        const rate = await resolvedDeps.fetchUsdRate(KNOWN_FX_CURRENCY);
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(
            `FX probe returned non-positive rate for USD/${KNOWN_FX_CURRENCY}`,
          );
        }
        return {
          pair: `USD/${KNOWN_FX_CURRENCY}`,
          rate,
        };
      },
      redactSecrets,
    ),
  );

  probes.push(
    await runSingleProbe(
      "ptax",
      async () => {
        const usdRates = await resolvedDeps.fetchPtaxRates(
          "USD",
          KNOWN_PTAX_DATES,
        );
        const eurRates = await resolvedDeps.fetchPtaxRates(
          "EUR",
          KNOWN_PTAX_DATES,
        );

        const validateSeries = (label: string, rates: Map<string, PtaxRate>) => {
          if (!(rates instanceof Map) || rates.size < 5) {
            throw new Error(
              `PTAX ${label} returned fewer than 5 rates for 2024-03-11..2024-03-15 (got ${rates instanceof Map ? rates.size : 0})`,
            );
          }
          const known = rates.get(KNOWN_PTAX_DATE);
          if (!known) {
            throw new Error(
              `PTAX ${label} missing known trading date ${KNOWN_PTAX_DATE}`,
            );
          }
          for (const [date, rate] of rates) {
            if (!ISO_DATE_RE.test(date)) {
              throw new Error(`PTAX ${label} returned invalid date key ${date}`);
            }
            if (
              !Number.isFinite(rate.buy) ||
              !Number.isFinite(rate.sell) ||
              rate.buy <= 0 ||
              rate.sell <= 0 ||
              rate.sell < rate.buy
            ) {
              throw new Error(`PTAX ${label} returned invalid buy/sell rate on ${date}`);
            }
          }
          return known;
        };

        const usdKnown = validateSeries("USD", usdRates);
        const eurKnown = validateSeries("EUR", eurRates);

        const holidayRates = await resolvedDeps.fetchPtaxRates("USD", [
          new Date(KNOWN_PTAX_HOLIDAY),
        ]);
        if (
          holidayRates.size !== 1 ||
          !holidayRates.has(KNOWN_PTAX_HOLIDAY_RATE_DATE)
        ) {
          throw new Error(
            `PTAX holiday ${KNOWN_PTAX_HOLIDAY} did not return the rate of ${KNOWN_PTAX_HOLIDAY_RATE_DATE}`,
          );
        }

        return {
          range: "2024-03-11..2024-03-15",
          usdCount: usdRates.size,
          eurCount: eurRates.size,
          usdKnownDate: KNOWN_PTAX_DATE,
          holidayRequested: KNOWN_PTAX_HOLIDAY,
          holidayRateDate: KNOWN_PTAX_HOLIDAY_RATE_DATE,
          usdBuy: usdKnown.buy,
          usdSell: usdKnown.sell,
          eurBuy: eurKnown.buy,
          eurSell: eurKnown.sell,
        };
      },
      redactSecrets,
    ),
  );

  const totalDurationMs =
    Math.round((performance.now() - totalStart) * 100) / 100;
  const memory = readMemoryUsage();

  return {
    ok: probes.every((p) => p.ok),
    runtime: detectRuntime(),
    checkedAt: new Date().toISOString(),
    totalDurationMs,
    ...(memory ? { memory } : {}),
    probes,
  };
}

export function validateProbeReport(
  payload: unknown,
  options: ValidateProbeReportOptions = {},
): { ok: true; report: ProviderProbeReport } | { ok: false; error: string } {
  const parsed = providerProbeReportSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid probe report payload: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
        .join("; ")}`,
    };
  }

  const report = parsed.data as ProviderProbeReport;
  const seen = new Set<ProbeName>();
  const duplicates: ProbeName[] = [];
  for (const probe of report.probes) {
    if (seen.has(probe.name)) {
      duplicates.push(probe.name);
    } else {
      seen.add(probe.name);
    }
  }
  if (duplicates.length > 0) {
    return {
      ok: false,
      error: `Invalid probe report payload: duplicate probes (${duplicates.join(", ")})`,
    };
  }

  const missing = REQUIRED_PROBES.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Invalid probe report payload: missing required probes (${missing.join(", ")})`,
    };
  }

  const allProbesPassed = report.probes.every((p) => p.ok);
  if (report.ok !== allProbesPassed) {
    return {
      ok: false,
      error: "Invalid probe report payload: top-level ok does not match probe statuses",
    };
  }

  const requireWorkerRuntime = options.requireWorkerRuntime ?? true;
  if (requireWorkerRuntime && report.runtime !== "workerd") {
    return {
      ok: false,
      error: `Invalid probe report payload: expected Cloudflare Workers runtime ("workerd"), got "${report.runtime}"`,
    };
  }

  return { ok: true, report };
}

export async function probeEndpoint(
  options: ProbeEndpointOptions,
): Promise<ProbeEndpointOutcome> {
  const secrets = [
    options.probeToken,
    options.accessClientId,
    options.accessClientSecret,
  ].filter((v): v is string => Boolean(v));

  const parsedUrl = validateProbeUrl(options.url, "probe endpoint URL");

  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (options.probeToken) {
    headers["x-probe-token"] = options.probeToken;
  }
  if (options.accessClientId) {
    headers["CF-Access-Client-Id"] = options.accessClientId;
  }
  if (options.accessClientSecret) {
    headers["CF-Access-Client-Secret"] = options.accessClientSecret;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const started = performance.now();

  let response: Response;
  try {
    response = await fetchImpl(parsedUrl.toString(), {
      method: "POST",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      error: sanitizeProbeError(error, secrets),
    };
  }

  const durationMs = Math.round((performance.now() - started) * 100) / 100;

  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    return {
      ok: false,
      status: response.status,
      durationMs,
      error: sanitizeProbeError(
        `Probe endpoint returned HTTP ${response.status} redirect; redirects are not followed to protect credentials`,
        secrets,
      ),
    };
  }

  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();

  if (!contentType.toLowerCase().includes("application/json")) {
    return {
      ok: false,
      status: response.status,
      durationMs,
      error: sanitizeProbeError(
        `Probe endpoint returned HTTP ${response.status} with non-JSON content-type (${contentType || "missing"})`,
        secrets,
      ),
    };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      status: response.status,
      durationMs,
      error: `Probe endpoint returned malformed JSON (HTTP ${response.status})`,
    };
  }

  const sanitizedBody = sanitizeProbeValue(parsedBody, secrets);
  const validated = validateProbeReport(sanitizedBody, {
    requireWorkerRuntime: options.requireWorkerRuntime ?? true,
  });
  if (!validated.ok) {
    if (response.status !== 200) {
      const upstreamError =
        typeof sanitizedBody === "object" &&
        sanitizedBody !== null &&
        "error" in sanitizedBody &&
        typeof (sanitizedBody as { error?: unknown }).error === "string"
          ? (sanitizedBody as { error: string }).error
          : undefined;
      return {
        ok: false,
        status: response.status,
        durationMs,
        error: sanitizeProbeError(
          upstreamError
            ? `Probe endpoint returned HTTP ${response.status}: ${upstreamError}`
            : `Probe endpoint returned HTTP ${response.status}`,
          secrets,
        ),
      };
    }
    return {
      ok: false,
      status: response.status,
      durationMs,
      error: sanitizeProbeError(
        `HTTP ${response.status}: ${validated.error}`,
        secrets,
      ),
    };
  }

  const sanitizedReport = sanitizeProbeValue(validated.report, secrets);

  if (response.status !== 200 || !sanitizedReport.ok) {
    const failedProbes = sanitizedReport.probes
      .filter((p) => !p.ok)
      .map((p) => `${p.name} (${p.provider}): ${p.error ?? "failed"}`);
    return {
      ok: false,
      status: response.status,
      durationMs,
      report: sanitizedReport,
      error: sanitizeProbeError(
        failedProbes.length > 0
          ? `Provider probes failed (HTTP ${response.status}): ${failedProbes.join("; ")}`
          : `Probe endpoint returned unexpected HTTP ${response.status}`,
        secrets,
      ),
    };
  }

  return {
    ok: true,
    status: response.status,
    durationMs,
    report: sanitizedReport,
  };
}

interface ParsedCliArgs {
  url?: string;
  invalidUrl?: string;
  timeoutMs?: number;
  json: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--url" && argv[i + 1]) {
      parsed.url = argv[++i];
    } else if (arg === "--invalid-url" && argv[i + 1]) {
      parsed.invalidUrl = argv[++i];
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout-ms must be a positive number");
      }
      parsed.timeoutMs = value;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        "Usage: npm run smoke:providers -- --url <private-probe-url> [--invalid-url <invalid-url>] [--timeout-ms <ms>] [--json]\n" +
          "Env vars: SMOKE_PROBE_URL, SMOKE_PROBE_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET",
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

export async function runSmokeCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): Promise<number> {
  const probeToken = env.SMOKE_PROBE_TOKEN;
  const accessClientId = env.CF_ACCESS_CLIENT_ID;
  const accessClientSecret = env.CF_ACCESS_CLIENT_SECRET;
  const secrets = [probeToken, accessClientId, accessClientSecret].filter(
    (v): v is string => Boolean(v),
  );

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    console.error(sanitizeProbeError(error, secrets));
    return 2;
  }

  const url = args.url ?? env.SMOKE_PROBE_URL;
  if (!url) {
    console.error(
      "Missing probe endpoint URL. Pass --url <private-probe-url> or set SMOKE_PROBE_URL.\n" +
        "Set SMOKE_PROBE_TOKEN (and CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET for Access-protected endpoints) via environment variables.",
    );
    return 2;
  }

  let parsedPrimaryUrl: URL;
  let parsedInvalidUrl: URL | undefined;
  try {
    parsedPrimaryUrl = validateProbeUrl(url, "probe endpoint URL");
    if (args.invalidUrl) {
      parsedInvalidUrl = validateInvalidProbeUrl(
        args.invalidUrl,
        parsedPrimaryUrl,
      );
    }
  } catch (error) {
    console.error(sanitizeProbeError(error, secrets));
    return 2;
  }

  const outcome = await probeEndpoint({
    url: parsedPrimaryUrl.toString(),
    probeToken,
    accessClientId,
    accessClientSecret,
    timeoutMs: args.timeoutMs,
  });

  let invalidCheckPassed = true;
  let invalidOutcome: ProbeEndpointOutcome | undefined;
  if (parsedInvalidUrl) {
    invalidOutcome = await probeEndpoint({
      url: parsedInvalidUrl.toString(),
      probeToken,
      accessClientId,
      accessClientSecret,
      timeoutMs: args.timeoutMs,
    });
    invalidCheckPassed = !invalidOutcome.ok;
  }

  if (args.json) {
    const jsonOutput = sanitizeProbeValue(
      {
        ok: outcome.ok && invalidCheckPassed,
        status: outcome.status,
        durationMs: outcome.durationMs,
        report: outcome.report,
        error: outcome.error,
        ...(parsedInvalidUrl
          ? {
              invalidEndpointCheck: {
                passed: invalidCheckPassed,
                status: invalidOutcome?.status,
                error: invalidOutcome?.error,
              },
            }
          : {}),
      },
      secrets,
    );
    console.log(JSON.stringify(jsonOutput, null, 2));
  } else {
    if (outcome.report) {
      console.log(
        sanitizeProbeError(
          `Provider smoke probe (${outcome.report.runtime}, ${outcome.report.totalDurationMs}ms total, HTTP ${outcome.status}):`,
          secrets,
        ),
      );
      for (const probe of outcome.report.probes) {
        const statusLabel = probe.ok ? "PASS" : "FAIL";
        const detail = probe.ok
          ? JSON.stringify(probe.summary)
          : probe.error;
        console.log(
          sanitizeProbeError(
            `  [${statusLabel}] ${probe.name} (${probe.provider}, ${probe.durationMs}ms): ${detail}`,
            secrets,
          ),
        );
      }
    }
    if (!outcome.ok && outcome.error) {
      console.error(sanitizeProbeError(`Probe failed: ${outcome.error}`, secrets));
    }
    if (parsedInvalidUrl) {
      if (invalidCheckPassed) {
        console.log(
          sanitizeProbeError(
            `  [PASS] invalidEndpoint rejected as expected (${invalidOutcome?.error ?? "invalid endpoint"})`,
            secrets,
          ),
        );
      } else {
        console.error("  [FAIL] invalidEndpoint unexpectedly passed!");
      }
    }
  }

  return outcome.ok && invalidCheckPassed ? 0 : 1;
}

const isDirectCliExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  /tests[\\/]smoke[\\/]providers\.ts$/.test(process.argv[1]);

if (isDirectCliExecution) {
  runSmokeCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
