import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { StoredFxRateRow } from "@/data/fx-rates";
import type { StoredPriceRow } from "@/data/prices";
import type { TransactionRow } from "@/data/transactions";
import type { TaxReport } from "@/domain/tax/tax-report";
import {
  PROVIDER_INPUTS_FILENAME,
  SNAPSHOT_FILENAME,
  SNAPSHOT_SCHEMA_VERSION,
  SanitizedParityError,
  assertValidSnapshot,
  canonicalizeJson,
  compare,
  deriveExpectedCoverage,
  formatSanitizedCliError,
  formatSanitizedZodIssues,
  isoTimestampSchema,
  nullablePositiveFiniteNumberSchema,
  type PortfolioSnapshot,
  type SnapshotAccount,
  type SnapshotPortfolioView,
  type SnapshotRawFxRate,
  type SnapshotRawPrice,
  type SnapshotRawTransaction,
  type SnapshotTaxReport,
  type SnapshotTimestampTie,
} from "./compare";
import { MigrationError } from "../migration/shared";
import type { OpenedD1 } from "../migration/target";

export { PROVIDER_INPUTS_FILENAME, SNAPSHOT_FILENAME };

export const DEFAULT_CAPTURE_AS_OF = new Date("2026-01-15T00:00:00.000Z");
export const DEFAULT_MISSING_RATE_CURRENCY = "ZZZ";

export interface CaptureOptions {
  /** Display currencies to capture. Defaults to configured DISPLAY_CURRENCIES. */
  currencies?: readonly string[];
  /**
   * Currency code intentionally omitted from recorded FX rates to exercise the
   * missing-rate fallback path on every capture.
   */
  missingRateCurrency?: string;
  /** Explicit list of tax years to capture. Defaults to all trade & settlement years. */
  taxYears?: readonly number[];
  /**
   * Recorded USD-based FX rates (units per 1 USD). A `null` entry explicitly
   * marks a rate as unavailable so the provider throws instead of inventing 1/0.
   * Any non-null rate must be a finite positive number.
   */
  recordedFxRates?: Readonly<Record<string, number | null>>;
  /**
   * When true, currencies absent from `recordedFxRates` (except
   * `missingRateCurrency`) are fetched once via the live FX fetcher and
   * recorded in the snapshot for deterministic replay on subsequent runs.
   */
  recordLiveFx?: boolean;
  /** Optional live FX fetcher override (used by tests to avoid network calls). */
  liveFxFetcher?: (currency: string) => Promise<number>;
  /** Optional pre-built runtime (isolated per-call when omitted). */
  runtime?: ParityRuntime;
}

export interface RecordedProviderInputsFile {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  asOf: string;
  userId: string;
  configuredCurrencies: string[];
  missingRateCurrency: string;
  taxYears: number[];
  recordedFxRates: Record<string, number | null>;
}

interface ActiveFxController {
  getRate(currency: string): Promise<number>;
  snapshot(): Record<string, number | null>;
  getFatalError(): Error | null;
}

const PARITY_FX_SYMBOL = Symbol.for("simplefolio.parity.activeFxController");

type GlobalWithParityFx = typeof globalThis & {
  [PARITY_FX_SYMBOL]?: ActiveFxController;
};

function getActiveFxController(): ActiveFxController | undefined {
  return (globalThis as GlobalWithParityFx)[PARITY_FX_SYMBOL];
}

function setActiveFxController(controller: ActiveFxController | undefined): void {
  const g = globalThis as GlobalWithParityFx;
  if (controller === undefined) {
    delete g[PARITY_FX_SYMBOL];
  } else {
    g[PARITY_FX_SYMBOL] = controller;
  }
}

function assertValidFxRateValue(value: unknown): void {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new SanitizedParityError(
      "Invalid FX rate: expected a positive finite number or null",
    );
  }
}

/**
 * Resolves a USD exchange rate from the currently active parity FX controller.
 * Used by both the CLI module hook and Vitest mocks of `@/integrations/yahoo`.
 */
export async function resolveParityFxRate(currency: string): Promise<number> {
  const controller = getActiveFxController();
  if (!controller) {
    throw new Error(
      `No active parity FX controller while resolving USD/${currency}`,
    );
  }
  return controller.getRate(currency);
}

function createRecordedFxController(
  initialRates: Readonly<Record<string, number | null>>,
  missingRateCurrency: string,
  liveFetcher?: (currency: string) => Promise<number>,
): ActiveFxController {
  for (const value of Object.values(initialRates)) {
    assertValidFxRateValue(value);
  }

  const recorded: Record<string, number | null> = {
    ...initialRates,
    USD: 1,
    [missingRateCurrency]: null,
  };
  let fatalError: Error | null = null;

  return {
    async getRate(currency: string): Promise<number> {
      if (currency === "USD") {
        recorded.USD = 1;
        return 1;
      }
      if (currency === missingRateCurrency) {
        recorded[currency] = null;
        throw new Error(
          `Recorded FX rate unavailable for USD/${currency} (missing-rate case)`,
        );
      }
      if (Object.prototype.hasOwnProperty.call(recorded, currency)) {
        const value = recorded[currency];
        if (value === null) {
          throw new Error(`Recorded FX rate unavailable for USD/${currency}`);
        }
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          const err = new SanitizedParityError(
            "Invalid FX rate: expected a positive finite number",
          );
          fatalError ??= err;
          throw err;
        }
        return value;
      }
      if (liveFetcher) {
        let liveRate: number;
        try {
          liveRate = await liveFetcher(currency);
        } catch (error) {
          recorded[currency] = null;
          throw error;
        }
        if (
          typeof liveRate !== "number" ||
          !Number.isFinite(liveRate) ||
          liveRate <= 0
        ) {
          const err = new SanitizedParityError(
            "Invalid live FX rate: expected a positive finite number",
          );
          fatalError ??= err;
          throw err;
        }
        recorded[currency] = liveRate;
        return liveRate;
      }
      recorded[currency] = null;
      throw new Error(`No recorded FX rate provided for USD/${currency}`);
    },
    snapshot(): Record<string, number | null> {
      const sorted: Record<string, number | null> = {};
      for (const key of Object.keys(recorded).sort()) {
        sorted[key] = recorded[key];
      }
      return sorted;
    },
    getFatalError(): Error | null {
      return fatalError;
    },
  };
}

export interface ParityRuntime {
  findAccounts: typeof import("@/data/accounts").findAccounts;
  findAllFxRates: typeof import("@/data/fx-rates").findAllFxRates;
  findAllPriceHistory: typeof import("@/data/prices").findAllPriceHistory;
  findTransactions: typeof import("@/data/transactions").findTransactions;
  getCurrentUserId: typeof import("@/data/user").getCurrentUserId;
  toIsoDate: typeof import("@/domain/dates").toIsoDate;
  computeContributionChart: typeof import("@/domain/portfolio/chart").computeContributionChart;
  sortLedger: typeof import("@/domain/portfolio/position").sortLedger;
  summarizePortfolio: typeof import("@/domain/portfolio/summary").summarizePortfolio;
  rateDateOf: typeof import("@/domain/tax/tax-report").rateDateOf;
  serializeTransactions: typeof import("@/domain/transaction/csv").serializeTransactions;
  DISPLAY_CURRENCIES: typeof import("@/lib/display-currencies").DISPLAY_CURRENCIES;
  getAgentPortfolio: typeof import("@/services/agent").getAgentPortfolio;
  getAgentTaxReport: typeof import("@/services/agent").getAgentTaxReport;
  getAgentTransactions: typeof import("@/services/agent").getAgentTransactions;
  loadPortfolio: typeof import("@/services/portfolio").loadPortfolio;
  usesExchangeRates: typeof import("@/services/portfolio").usesExchangeRates;
  getTaxReport: typeof import("@/services/tax-report").getTaxReport;
  liveFetchUsdRate?: (currency: string) => Promise<number>;
  dispose?: () => Promise<void>;
}

export interface CreateCliRuntimeOptions {
  recordLiveFx?: boolean;
  currencies?: readonly string[];
  liveFxFetcher?: (currency: string) => Promise<number>;
  virtualModules?: Record<string, unknown>;
  /** The D1 database the repositories read; required to query anything. */
  d1Binding?: D1Database;
}

/**
 * Loads an isolated CLI parity runtime using a private jiti module cache
 * (`moduleCache: false`) and `virtualModules`, without mutating Node's shared
 * `require.cache` or reusing stale state across offline and live modes.
 */
export async function createCliParityRuntime(
  options: CreateCliRuntimeOptions = {},
): Promise<ParityRuntime> {
  const { createJiti } = await import("jiti");
  const srcRoot = resolve(process.cwd(), "src");
  const yahooPath = resolve(srcRoot, "integrations/yahoo.ts");

  const yahooShim = {
    fetchUsdRate: (currency: string) => resolveParityFxRate(currency),
  };

  let liveFetchUsdRate: ((currency: string) => Promise<number>) | undefined =
    options.recordLiveFx ? options.liveFxFetcher : undefined;

  if (options.recordLiveFx && !liveFetchUsdRate) {
    const liveJiti = createJiti(import.meta.url, {
      alias: { "@": srcRoot },
      fsCache: false,
      moduleCache: false,
      tryNative: false,
    });
    const realYahoo = (await liveJiti.import(yahooPath)) as {
      fetchUsdRate: (currency: string) => Promise<number>;
    };
    liveFetchUsdRate = realYahoo.fetchUsdRate;
  }

  const jiti = createJiti(import.meta.url, {
    alias: { "@": srcRoot },
    fsCache: false,
    moduleCache: false,
    tryNative: false,
    virtualModules: {
      "next/cache": {
        unstable_cache: <T extends (...args: unknown[]) => unknown>(fn: T) =>
          fn,
      },
      "@/integrations/yahoo": yahooShim,
      [yahooPath]: yahooShim,
      // Repositories resolve D1 through the Cloudflare context.
      ...(options.d1Binding
        ? {
            "@opennextjs/cloudflare": {
              getCloudflareContext: () => ({
                env: { DB: options.d1Binding },
              }),
            },
          }
        : {}),
      ...(options.virtualModules ?? {}),
    },
  });

  const hadCurrenciesEnv = Object.prototype.hasOwnProperty.call(
    process.env,
    "CURRENCIES",
  );
  const previousCurrenciesEnv = process.env.CURRENCIES;
  if (options.currencies && options.currencies.length > 0) {
    process.env.CURRENCIES = options.currencies.join(",");
  }

  try {
    const [
      accountsMod,
      fxRatesMod,
      pricesMod,
      transactionsMod,
      userMod,
      datesMod,
      chartMod,
      positionMod,
      summaryMod,
      taxDomainMod,
      csvMod,
      displayCurrenciesMod,
      agentMod,
      portfolioMod,
      taxServiceMod,
    ] = (await Promise.all([
      jiti.import("@/data/accounts"),
      jiti.import("@/data/fx-rates"),
      jiti.import("@/data/prices"),
      jiti.import("@/data/transactions"),
      jiti.import("@/data/user"),
      jiti.import("@/domain/dates"),
      jiti.import("@/domain/portfolio/chart"),
      jiti.import("@/domain/portfolio/position"),
      jiti.import("@/domain/portfolio/summary"),
      jiti.import("@/domain/tax/tax-report"),
      jiti.import("@/domain/transaction/csv"),
      jiti.import("@/lib/display-currencies"),
      jiti.import("@/services/agent"),
      jiti.import("@/services/portfolio"),
      jiti.import("@/services/tax-report"),
    ])) as [
      typeof import("@/data/accounts"),
      typeof import("@/data/fx-rates"),
      typeof import("@/data/prices"),
      typeof import("@/data/transactions"),
      typeof import("@/data/user"),
      typeof import("@/domain/dates"),
      typeof import("@/domain/portfolio/chart"),
      typeof import("@/domain/portfolio/position"),
      typeof import("@/domain/portfolio/summary"),
      typeof import("@/domain/tax/tax-report"),
      typeof import("@/domain/transaction/csv"),
      typeof import("@/lib/display-currencies"),
      typeof import("@/services/agent"),
      typeof import("@/services/portfolio"),
      typeof import("@/services/tax-report"),
    ];

    return {
      findAccounts: accountsMod.findAccounts,
      findAllFxRates: fxRatesMod.findAllFxRates,
      findAllPriceHistory: pricesMod.findAllPriceHistory,
      findTransactions: transactionsMod.findTransactions,
      getCurrentUserId: userMod.getCurrentUserId,
      toIsoDate: datesMod.toIsoDate,
      computeContributionChart: chartMod.computeContributionChart,
      sortLedger: positionMod.sortLedger,
      summarizePortfolio: summaryMod.summarizePortfolio,
      rateDateOf: taxDomainMod.rateDateOf,
      serializeTransactions: csvMod.serializeTransactions,
      DISPLAY_CURRENCIES: displayCurrenciesMod.DISPLAY_CURRENCIES,
      getAgentPortfolio: agentMod.getAgentPortfolio,
      getAgentTaxReport: agentMod.getAgentTaxReport,
      getAgentTransactions: agentMod.getAgentTransactions,
      loadPortfolio: portfolioMod.loadPortfolio,
      usesExchangeRates: portfolioMod.usesExchangeRates,
      getTaxReport: taxServiceMod.getTaxReport,
      liveFetchUsdRate,
    };
  } finally {
    if (options.currencies && options.currencies.length > 0) {
      if (hadCurrenciesEnv) {
        process.env.CURRENCIES = previousCurrenciesEnv;
      } else {
        Reflect.deleteProperty(process.env, "CURRENCIES");
      }
    }
  }
}

async function loadVitestRuntime(
  options: Pick<CaptureOptions, "recordLiveFx" | "liveFxFetcher">,
): Promise<ParityRuntime> {
  const [
    accountsMod,
    fxRatesMod,
    pricesMod,
    transactionsMod,
    userMod,
    datesMod,
    chartMod,
    positionMod,
    summaryMod,
    taxDomainMod,
    csvMod,
    displayCurrenciesMod,
    agentMod,
    portfolioMod,
    taxServiceMod,
  ] = await Promise.all([
    import("@/data/accounts"),
    import("@/data/fx-rates"),
    import("@/data/prices"),
    import("@/data/transactions"),
    import("@/data/user"),
    import("@/domain/dates"),
    import("@/domain/portfolio/chart"),
    import("@/domain/portfolio/position"),
    import("@/domain/portfolio/summary"),
    import("@/domain/tax/tax-report"),
    import("@/domain/transaction/csv"),
    import("@/lib/display-currencies"),
    import("@/services/agent"),
    import("@/services/portfolio"),
    import("@/services/tax-report"),
  ]);

  return {
    findAccounts: accountsMod.findAccounts,
    findAllFxRates: fxRatesMod.findAllFxRates,
    findAllPriceHistory: pricesMod.findAllPriceHistory,
    findTransactions: transactionsMod.findTransactions,
    getCurrentUserId: userMod.getCurrentUserId,
    toIsoDate: datesMod.toIsoDate,
    computeContributionChart: chartMod.computeContributionChart,
    sortLedger: positionMod.sortLedger,
    summarizePortfolio: summaryMod.summarizePortfolio,
    rateDateOf: taxDomainMod.rateDateOf,
    serializeTransactions: csvMod.serializeTransactions,
    DISPLAY_CURRENCIES: displayCurrenciesMod.DISPLAY_CURRENCIES,
    getAgentPortfolio: agentMod.getAgentPortfolio,
    getAgentTaxReport: agentMod.getAgentTaxReport,
    getAgentTransactions: agentMod.getAgentTransactions,
    loadPortfolio: portfolioMod.loadPortfolio,
    usesExchangeRates: portfolioMod.usesExchangeRates,
    getTaxReport: taxServiceMod.getTaxReport,
    liveFetchUsdRate: options.recordLiveFx ? options.liveFxFetcher : undefined,
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Identifies every group of transactions that share an identical `(date, createdAt)`
 * timestamp within an account or symbol, recording both the DB-observed order and
 * the `sortLedger` order.
 */
export function detectTimestampTies(
  observedTransactions: readonly TransactionRow[],
  ledgerTransactions: readonly TransactionRow[],
  toIsoDate: (date: Date) => string,
): SnapshotTimestampTie[] {
  const ledgerRank = new Map(
    ledgerTransactions.map((tx, index) => [tx.id, index]),
  );

  const collect = (
    scope: "account" | "symbol",
    keyOf: (tx: TransactionRow) => string,
  ): SnapshotTimestampTie[] => {
    const groups = new Map<string, TransactionRow[]>();
    for (const tx of observedTransactions) {
      const key = keyOf(tx);
      const list = groups.get(key) ?? [];
      list.push(tx);
      groups.set(key, list);
    }

    const ties: SnapshotTimestampTie[] = [];
    for (const key of [...groups.keys()].sort()) {
      const rows = groups.get(key)!;
      if (rows.length <= 1) continue;
      const observedIds = rows.map((tx) => tx.id);
      const ledgerIds = [...rows]
        .sort(
          (a, b) =>
            (ledgerRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
            (ledgerRank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
        )
        .map((tx) => tx.id);
      const types = rows.map((tx) => tx.type);
      const hasDuplicateType = new Set(types).size < types.length;

      ties.push({
        scope,
        key,
        observedIds,
        ledgerIds,
        types,
        ambiguous: scope === "symbol" ? hasDuplicateType : true,
      });
    }
    return ties;
  };

  return [
    ...collect(
      "account",
      (tx) =>
        `${tx.accountId}|${toIsoDate(tx.date)}|${tx.createdAt.toISOString()}`,
    ),
    ...collect(
      "symbol",
      (tx) => `${tx.symbol}|${toIsoDate(tx.date)}|${tx.createdAt.toISOString()}`,
    ),
  ];
}

function serializeRawTransaction(
  tx: TransactionRow,
  toIsoDate: (date: Date) => string,
): SnapshotRawTransaction {
  return {
    id: tx.id,
    accountId: tx.accountId,
    type: tx.type,
    symbol: tx.symbol,
    instrumentType: tx.instrumentType,
    instrumentProvider: tx.instrumentProvider,
    date: toIsoDate(tx.date),
    quantity: tx.quantity,
    unitPrice: tx.unitPrice,
    fee: tx.fee,
    purchaseRate: tx.purchaseRate,
    nraTax: tx.nraTax,
    notes: tx.notes,
    fxSnapshots: tx.fxSnapshots,
    reinvestDividends: tx.reinvestDividends,
    isDrip: tx.isDrip,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
  };
}

function serializeRawPriceHistory(
  rows: readonly StoredPriceRow[],
  toIsoDate: (date: Date) => string,
): SnapshotRawPrice[] {
  return rows
    .map((row) => ({
      symbol: row.symbol,
      instrumentProvider: row.instrumentProvider,
      date: toIsoDate(row.date),
      close: row.close,
      currency: row.currency,
      dividendAdjusted: row.dividendAdjusted,
    }))
    .sort(
      (a, b) =>
        compareStrings(a.symbol, b.symbol) ||
        compareStrings(a.instrumentProvider, b.instrumentProvider) ||
        compareStrings(a.date, b.date),
    );
}

function serializeRawFxRates(
  rows: readonly StoredFxRateRow[],
  toIsoDate: (date: Date) => string,
): SnapshotRawFxRate[] {
  return rows
    .map((row) => ({
      date: toIsoDate(row.date),
      currency: row.currency,
      source: row.source,
      buyRate: row.buyRate,
      sellRate: row.sellRate,
    }))
    .sort(
      (a, b) =>
        compareStrings(a.source, b.source) ||
        compareStrings(a.currency, b.currency) ||
        compareStrings(a.date, b.date),
    );
}

function serializeTaxReport(
  report: TaxReport,
  toIsoDate: (date: Date) => string,
): SnapshotTaxReport {
  return {
    assets: report.assets,
    capitalGains: report.capitalGains.map((event) => ({
      ...event,
      date: toIsoDate(event.date),
      settlementDate: toIsoDate(event.settlementDate),
    })),
    dividends: report.dividends,
    assetResults: report.assetResults,
    totals: report.totals,
    ptaxHistory: report.ptaxHistory.map((event) => ({
      ...event,
      date: toIsoDate(event.date),
      rateDate: toIsoDate(event.rateDate),
    })),
    missingRates: report.missingRates.map((missing) => ({
      ...missing,
      date: toIsoDate(missing.date),
      rateDate: toIsoDate(missing.rateDate),
    })),
    uncoveredSales: report.uncoveredSales.map((sale) => ({
      ...sale,
      date: toIsoDate(sale.date),
    })),
    yearEndTransactions: report.yearEndTransactions.map((tx) => ({
      ...tx,
      date: toIsoDate(tx.date),
    })),
  };
}

function deriveTaxYears(
  transactions: readonly TransactionRow[],
  asOf: Date,
  rateDateOf: (tx: Pick<TransactionRow, "type" | "symbol" | "date">) => Date,
): number[] {
  const years = new Set<number>();
  for (const tx of transactions) {
    years.add(tx.date.getUTCFullYear());
    years.add(rateDateOf(tx).getUTCFullYear());
  }

  if (years.size === 0) {
    const currentYear = asOf.getUTCFullYear();
    return [currentYear - 1, currentYear];
  }

  const minYear = Math.min(...years);
  const maxYear = Math.max(...years, asOf.getUTCFullYear());
  const range: number[] = [];
  for (let year = minYear; year <= maxYear; year++) {
    range.push(year);
  }
  return range;
}

/**
 * Captures every observable portfolio, chart, tax report, agent endpoint,
 * complete raw price/FX history, and transaction export output for `userId` at
 * a fixed clock `asOf` using recorded provider inputs.
 */
export async function capture(
  userId: string,
  asOf: Date,
  options: CaptureOptions = {},
): Promise<PortfolioSnapshot> {
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) {
    throw new Error("capture requires a valid fixed Date for asOf");
  }

  const ownsRuntime = !options.runtime && !process.env.VITEST;
  const runtime =
    options.runtime ??
    (process.env.VITEST
      ? await loadVitestRuntime(options)
      : await createCliParityRuntime({
          recordLiveFx: Boolean(options.recordLiveFx),
          currencies: options.currencies,
          liveFxFetcher: options.liveFxFetcher,
        }));

  const missingRateCurrency =
    options.missingRateCurrency ?? DEFAULT_MISSING_RATE_CURRENCY;
  const rawCurrencies =
    options.currencies && options.currencies.length > 0
      ? options.currencies
      : runtime.DISPLAY_CURRENCIES;
  const configuredCurrencies = [
    ...new Set(rawCurrencies.length > 0 ? rawCurrencies : ["USD"]),
  ];

  const liveFetcher = options.recordLiveFx
    ? (options.liveFxFetcher ?? runtime.liveFetchUsdRate)
    : undefined;

  const fxController = createRecordedFxController(
    options.recordedFxRates ?? {},
    missingRateCurrency,
    liveFetcher,
  );

  const previousController = getActiveFxController();
  setActiveFxController(fxController);

  try {
    const [accounts, allTransactions, rawPriceRows, rawFxRows] =
      await Promise.all([
        runtime.findAccounts(userId),
        runtime.findTransactions(userId),
        runtime.findAllPriceHistory(),
        runtime.findAllFxRates(),
      ]);

    const ledgerOrder = runtime.sortLedger(allTransactions);
    const orderedTransactionIds = allTransactions.map((tx) => tx.id);
    const ledgerOrderTransactionIds = ledgerOrder.map((tx) => tx.id);
    const timestampTies = detectTimestampTies(
      allTransactions,
      ledgerOrder,
      runtime.toIsoDate,
    );

    const taxYears =
      options.taxYears && options.taxYears.length > 0
        ? [...new Set(options.taxYears)].sort((a, b) => a - b)
        : deriveTaxYears(allTransactions, asOf, runtime.rateDateOf);

    const accountIds = accounts.map((account) => account.id);
    const accountCurrencies = [
      ...new Set(accounts.map((account) => account.currency)),
    ].sort();

    const coverage = deriveExpectedCoverage({
      configuredCurrencies,
      missingRateCurrency,
      taxYears,
      accountIds,
      accountCurrencies,
    });

    const scopes: {
      key: string;
      filter: { accountId?: string; accountCurrency?: string };
    }[] = coverage.portfolioScopes.map((key) => {
      if (key === "aggregate") return { key, filter: {} };
      if (key.startsWith("accountCurrency:")) {
        return {
          key,
          filter: { accountCurrency: key.slice("accountCurrency:".length) },
        };
      }
      return {
        key,
        filter: { accountId: key.slice("account:".length) },
      };
    });

    const portfolios: Record<string, Record<string, SnapshotPortfolioView>> = {};
    for (const scope of scopes) {
      const viewsByCurrency: Record<string, SnapshotPortfolioView> = {};
      for (const requestedCurrency of coverage.portfolioCurrencies) {
        const portfolio = await runtime.loadPortfolio(
          userId,
          requestedCurrency,
          scope.filter,
        );
        const summary = runtime.summarizePortfolio(portfolio, asOf);
        const contributionChart = runtime.computeContributionChart(
          portfolio.transactions,
          portfolio.prices,
          portfolio.rateOf,
        );

        const serializedPrices: Record<
          string,
          { date: string; close: number; currency: string }[]
        > = {};
        for (const symbol of [...portfolio.prices.keys()].sort()) {
          serializedPrices[symbol] = portfolio.prices
            .get(symbol)!
            .map((point) => ({
              date: runtime.toIsoDate(point.date),
              close: point.close,
              currency: point.currency,
            }));
        }

        viewsByCurrency[requestedCurrency] = {
          requestedCurrency,
          currency: portfolio.currency,
          warnings: portfolio.warnings,
          usesExchangeRates: runtime.usesExchangeRates(portfolio),
          allTransactionIds: portfolio.allTransactions.map((tx) => tx.id),
          transactionIds: portfolio.transactions.map((tx) => tx.id),
          holdings: portfolio.holdings,
          prices: serializedPrices,
          summary: {
            value: summary.value,
            cost: summary.cost,
            dividends: summary.dividends,
            annualizedReturn: summary.annualizedReturn,
            twr: summary.twr,
          },
          chart: summary.chart,
          contributionChart,
        };
      }
      portfolios[scope.key] = viewsByCurrency;
    }

    const fatalFxError = fxController.getFatalError();
    if (fatalFxError) {
      throw fatalFxError;
    }

    const taxReports: Record<string, SnapshotTaxReport> = {};
    for (const year of taxYears) {
      const report = await runtime.getTaxReport(userId, year);
      taxReports[String(year)] = serializeTaxReport(report, runtime.toIsoDate);
    }

    const agentPortfolios: Record<string, Record<string, unknown>> = {};
    const agentScopes: { key: string; account?: string }[] =
      coverage.agentScopes.map((key) =>
        key === "aggregate"
          ? { key }
          : { key, account: key.slice("account:".length) },
      );
    for (const scope of agentScopes) {
      const byCurrency: Record<string, unknown> = {};
      for (const currency of coverage.agentPortfolioCurrencies) {
        byCurrency[currency] = await runtime.getAgentPortfolio(
          userId,
          { currency, account: scope.account },
          asOf,
        );
      }
      agentPortfolios[scope.key] = byCurrency;
    }

    const fatalAgentFxError = fxController.getFatalError();
    if (fatalAgentFxError) {
      throw fatalAgentFxError;
    }

    const agentTransactions: Record<string, unknown> = {
      aggregate: await runtime.getAgentTransactions(userId, {}),
    };
    for (const account of accounts) {
      agentTransactions[`account:${account.id}`] =
        await runtime.getAgentTransactions(userId, { account: account.id });
    }

    const agentTaxReports: Record<string, unknown> = {};
    for (const year of taxYears) {
      agentTaxReports[String(year)] = await runtime.getAgentTaxReport(
        userId,
        { year },
        asOf,
      );
    }

    const serializedAccounts: SnapshotAccount[] = accounts.map((account) => ({
      id: account.id,
      name: account.name,
      currency: account.currency,
      website: account.website,
      createdAt: account.createdAt.toISOString(),
      updatedAt: account.updatedAt.toISOString(),
      transactionCount: account._count.transactions,
    }));

    const snapshot: PortfolioSnapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      asOf: asOf.toISOString(),
      inputs: {
        userId,
        configuredCurrencies,
        missingRateCurrency,
        taxYears,
        accountIds: accounts.map((account) => account.id),
        accountCurrencies,
        recordedFxRates: fxController.snapshot(),
      },
      accounts: serializedAccounts,
      orderedTransactionIds,
      ledgerOrderTransactionIds,
      timestampTies,
      rawTransactions: allTransactions.map((tx) =>
        serializeRawTransaction(tx, runtime.toIsoDate),
      ),
      rawPriceHistory: serializeRawPriceHistory(
        rawPriceRows,
        runtime.toIsoDate,
      ),
      rawFxRates: serializeRawFxRates(rawFxRows, runtime.toIsoDate),
      portfolios,
      taxReports,
      agent: {
        portfolios: agentPortfolios,
        transactions: agentTransactions,
        taxReports: agentTaxReports,
      },
      transactionExport: {
        csv: runtime.serializeTransactions(allTransactions),
      },
    };

    const canonical = canonicalizeJson(snapshot);
    return assertValidSnapshot(canonical, "captured");
  } finally {
    setActiveFxController(previousController);
    if (ownsRuntime) {
      await runtime.dispose?.();
    }
  }
}

/**
 * Writes the validated snapshot and provider-inputs files with owner-only
 * filesystem permissions (`0700` directory, `0600` files).
 */
export function writeCaptureArtifacts(
  outDirInput: string,
  snapshot: PortfolioSnapshot,
): { snapshotPath: string; inputsPath: string } {
  const validSnapshot = assertValidSnapshot(snapshot, "capture output");
  for (const value of Object.values(validSnapshot.inputs.recordedFxRates)) {
    assertValidFxRateValue(value);
  }
  const outDir = resolve(outDirInput);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  chmodSync(outDir, 0o700);

  const snapshotPath = resolve(outDir, SNAPSHOT_FILENAME);
  writeFileSync(
    snapshotPath,
    `${JSON.stringify(canonicalizeJson(validSnapshot), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(snapshotPath, 0o600);

  const providerInputs: RecordedProviderInputsFile = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    asOf: validSnapshot.asOf,
    userId: validSnapshot.inputs.userId,
    configuredCurrencies: validSnapshot.inputs.configuredCurrencies,
    missingRateCurrency: validSnapshot.inputs.missingRateCurrency,
    taxYears: validSnapshot.inputs.taxYears,
    recordedFxRates: validSnapshot.inputs.recordedFxRates,
  };
  const inputsPath = resolve(outDir, PROVIDER_INPUTS_FILENAME);
  writeFileSync(
    inputsPath,
    `${JSON.stringify(canonicalizeJson(providerInputs), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(inputsPath, 0o600);

  return { snapshotPath, inputsPath };
}

/**
 * Repeats `capture` `repeats` times with identical inputs to detect non-deterministic
 * row ordering (such as unstable timestamp ties across repeated reads).
 */
export async function verifyRepeatedReadStability(
  userId: string,
  asOf: Date,
  options: CaptureOptions = {},
  repeats = 3,
): Promise<{
  baseline: PortfolioSnapshot;
  diffsByRun: string[][];
  stable: boolean;
}> {
  const ownsRuntime = !options.runtime && !process.env.VITEST;
  const sharedRuntime = ownsRuntime
    ? await createCliParityRuntime({
        recordLiveFx: Boolean(options.recordLiveFx),
        currencies: options.currencies,
        liveFxFetcher: options.liveFxFetcher,
      })
    : options.runtime;

  try {
    const baseline = await capture(userId, asOf, {
      ...options,
      runtime: sharedRuntime,
    });
    const replayOptions: CaptureOptions = {
      ...options,
      currencies: baseline.inputs.configuredCurrencies,
      missingRateCurrency: baseline.inputs.missingRateCurrency,
      taxYears: baseline.inputs.taxYears,
      recordedFxRates: baseline.inputs.recordedFxRates,
      recordLiveFx: false,
      runtime: sharedRuntime,
    };

    const diffsByRun: string[][] = [];
    for (let run = 1; run < repeats; run++) {
      const next = await capture(userId, asOf, replayOptions);
      diffsByRun.push(compare(baseline, next));
    }

    return {
      baseline,
      diffsByRun,
      stable: diffsByRun.every((diffs) => diffs.length === 0),
    };
  } finally {
    if (ownsRuntime) {
      await sharedRuntime?.dispose?.();
    }
  }
}

interface ParsedCliArgs {
  outDir: string;
  userId?: string;
  asOf?: Date;
  currencies?: string[];
  missingRateCurrency?: string;
  taxYears?: number[];
  fxRates?: Record<string, number | null>;
  inputsFrom?: string;
  persistTo?: string;
  recordLiveFx: boolean;
  verifyReads: number;
}

const recordedProviderInputsSchema = z
  .object({
    schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
    asOf: isoTimestampSchema,
    userId: z.string().min(1),
    configuredCurrencies: z.array(z.string().min(1)).min(1),
    missingRateCurrency: z.string().min(1),
    taxYears: z.array(z.number().int().min(1900).max(9999)).min(1),
    recordedFxRates: z.record(
      z.string().min(1),
      nullablePositiveFiniteNumberSchema,
    ),
  })
  .strict();

function parseFxRatesObject(raw: unknown): Record<string, number | null> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SanitizedParityError(
      "--fx-rates must be a JSON object mapping currency to rate",
    );
  }
  const result: Record<string, number | null> = {};
  for (const [currency, value] of Object.entries(raw)) {
    if (!currency) {
      throw new SanitizedParityError(
        "Invalid FX rate: currency key must be non-empty",
      );
    }
    assertValidFxRateValue(value);
    result[currency] = value as number | null;
  }
  return result;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let outDir = "";
  let userId: string | undefined;
  let asOf: Date | undefined;
  let currencies: string[] | undefined;
  let missingRateCurrency: string | undefined;
  let taxYears: number[] | undefined;
  let fxRates: Record<string, number | null> | undefined;
  let inputsFrom: string | undefined;
  let persistTo: string | undefined;
  let recordLiveFx = false;
  let verifyReads = 1;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (flagName: string) => {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new SanitizedParityError(`Missing value for ${flagName}`);
      }
      return value;
    };

    switch (arg) {
      case "--out":
        outDir = next("--out");
        break;
      case "--user-id":
        userId = next("--user-id");
        break;
      case "--as-of": {
        const raw = next("--as-of");
        if (!isoTimestampSchema.safeParse(raw).success) {
          throw new SanitizedParityError("Invalid --as-of ISO timestamp");
        }
        asOf = new Date(raw);
        break;
      }
      case "--currencies":
        currencies = next("--currencies")
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean);
        if (currencies.length === 0) {
          throw new SanitizedParityError(
            "--currencies must contain at least one currency code",
          );
        }
        break;
      case "--missing-rate-currency":
        missingRateCurrency = next("--missing-rate-currency").trim();
        if (!missingRateCurrency) {
          throw new SanitizedParityError(
            "--missing-rate-currency must be non-empty",
          );
        }
        break;
      case "--years": {
        const tokens = next("--years")
          .split(",")
          .map((y) => y.trim())
          .filter(Boolean);
        if (tokens.length === 0) {
          throw new SanitizedParityError(
            "Invalid --years value: expected comma-separated 4-digit years",
          );
        }
        const parsedYears = tokens.map((token) => Number(token));
        if (
          parsedYears.some(
            (y) => !Number.isInteger(y) || y < 1900 || y > 9999,
          )
        ) {
          throw new SanitizedParityError(
            "Invalid --years value: expected comma-separated 4-digit years",
          );
        }
        taxYears = parsedYears;
        break;
      }
      case "--fx-rates": {
        const raw = next("--fx-rates");
        let json: string;
        if (raw.trim().startsWith("{")) {
          json = raw;
        } else {
          try {
            json = readFileSync(resolve(raw), "utf8");
          } catch (error) {
            throw new SanitizedParityError(
              formatSanitizedCliError(error, "Failed to read --fx-rates file"),
            );
          }
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(json);
        } catch {
          throw new SanitizedParityError("Invalid --fx-rates: malformed JSON");
        }
        fxRates = parseFxRatesObject(parsed);
        break;
      }
      case "--inputs-from":
        inputsFrom = next("--inputs-from");
        break;
      case "--persist-to":
        persistTo = next("--persist-to");
        break;
      case "--record-live-fx":
        recordLiveFx = true;
        break;
      case "--verify-reads": {
        const count = Number(next("--verify-reads"));
        if (!Number.isInteger(count) || count < 1) {
          throw new SanitizedParityError(
            "--verify-reads must be an integer >= 1",
          );
        }
        verifyReads = count;
        break;
      }
      default:
        throw new SanitizedParityError("Unknown CLI argument");
    }
  }

  if (!outDir) {
    throw new SanitizedParityError(
      "Usage: npm run parity:capture -- --out <private-dir> [--as-of <iso>] [--fx-rates <file|json>] [--inputs-from <file>] --persist-to <d1-state-dir> [--currencies USD,BRL] [--record-live-fx] [--verify-reads <n>]",
    );
  }

  return {
    outDir,
    userId,
    asOf,
    currencies,
    missingRateCurrency,
    taxYears,
    fxRates,
    inputsFrom,
    persistTo,
    recordLiveFx,
    verifyReads,
  };
}

function resolveInputsPath(inputPath: string): string {
  const resolved = resolve(inputPath);
  if (!statSync(resolved).isDirectory()) return resolved;
  for (const candidate of [
    PROVIDER_INPUTS_FILENAME,
    SNAPSHOT_FILENAME,
    "provider-inputs.json",
    "snapshot.json",
  ]) {
    const candidatePath = resolve(resolved, candidate);
    if (existsSync(candidatePath)) return candidatePath;
  }
  return resolve(resolved, PROVIDER_INPUTS_FILENAME);
}

function loadInputsFromFile(filePath: string): RecordedProviderInputsFile {
  let rawText: string;
  try {
    rawText = readFileSync(resolveInputsPath(filePath), "utf8");
  } catch (error) {
    throw new SanitizedParityError(
      formatSanitizedCliError(error, "Failed to read --inputs-from file"),
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SanitizedParityError("Invalid --inputs-from file: malformed JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SanitizedParityError(
      "Invalid --inputs-from file: expected a JSON object",
    );
  }

  if (Object.prototype.hasOwnProperty.call(parsed, "inputs")) {
    const snapshot = assertValidSnapshot(parsed, "--inputs-from");
    return {
      schemaVersion: snapshot.schemaVersion,
      asOf: snapshot.asOf,
      userId: snapshot.inputs.userId,
      configuredCurrencies: snapshot.inputs.configuredCurrencies,
      missingRateCurrency: snapshot.inputs.missingRateCurrency,
      taxYears: snapshot.inputs.taxYears,
      recordedFxRates: snapshot.inputs.recordedFxRates,
    };
  }

  const validated = recordedProviderInputsSchema.safeParse(parsed);
  if (!validated.success) {
    throw new SanitizedParityError(
      `Invalid --inputs-from file: ${formatSanitizedZodIssues(validated.error.issues)}`,
    );
  }
  return validated.data;
}

/** Opens an existing, migrated local D1 without creating or migrating it. */
async function openCaptureD1(persistTo: string): Promise<OpenedD1> {
  const { assertMigratedTarget } = await import("../migration/schema");
  const { openD1, resolveTarget } = await import("../migration/target");
  const d1 = await openD1(
    await resolveTarget({
      target: "local",
      persistTo,
      confirmInactive: false,
    }),
  );
  try {
    await assertMigratedTarget(d1.binding);
  } catch (error) {
    await d1.dispose();
    throw error;
  }
  return d1;
}

export async function runCaptureCli(
  argv: readonly string[],
  cliOptions?: { runtime?: ParityRuntime },
): Promise<number> {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    console.error(
      formatSanitizedCliError(error, "Invalid parity capture arguments"),
    );
    return 2;
  }

  let reused: Partial<RecordedProviderInputsFile>;
  try {
    reused = args.inputsFrom ? loadInputsFromFile(args.inputsFrom) : {};
  } catch (error) {
    console.error(
      formatSanitizedCliError(error, "Invalid --inputs-from file"),
    );
    return 2;
  }

  if (!cliOptions?.runtime && !args.persistTo) {
    console.error(
      "Pass --persist-to <dir> with the local D1 state to capture. To capture PostgreSQL, run the CLI from the cloudflare-migration-baseline-v1 tag.",
    );
    return 2;
  }

  const currencies = args.currencies ?? reused.configuredCurrencies;
  const asOf =
    args.asOf ?? (reused.asOf ? new Date(reused.asOf) : DEFAULT_CAPTURE_AS_OF);

  const ownsRuntime = !cliOptions?.runtime;
  let runtime: ParityRuntime | undefined = cliOptions?.runtime;
  let d1: OpenedD1 | undefined;
  try {
    if (!runtime) {
      d1 = await openCaptureD1(args.persistTo!);
      runtime = await createCliParityRuntime({
        recordLiveFx: args.recordLiveFx,
        currencies,
        d1Binding: d1.binding,
      });
    }

    const userId = args.userId ?? reused.userId ?? runtime.getCurrentUserId();
    const options: CaptureOptions = {
      currencies,
      missingRateCurrency:
        args.missingRateCurrency ?? reused.missingRateCurrency,
      taxYears: args.taxYears ?? reused.taxYears,
      recordedFxRates: args.fxRates ?? reused.recordedFxRates,
      recordLiveFx: args.recordLiveFx,
      runtime,
    };

    const { baseline: snapshot, diffsByRun, stable } =
      await verifyRepeatedReadStability(userId, asOf, options, args.verifyReads);

    const { snapshotPath, inputsPath } = writeCaptureArtifacts(
      args.outDir,
      snapshot,
    );

    console.log(`Captured parity snapshot to ${snapshotPath}`);
    console.log(`Saved provider inputs to ${inputsPath}`);
    console.log(
      `Accounts: ${snapshot.accounts.length}, Transactions: ${snapshot.orderedTransactionIds.length}, Raw prices: ${snapshot.rawPriceHistory.length}, Raw FX rates: ${snapshot.rawFxRates.length}, Timestamp ties: ${snapshot.timestampTies.length}`,
    );

    const ambiguousTies = snapshot.timestampTies.filter((tie) => tie.ambiguous);
    if (ambiguousTies.length > 0) {
      console.warn(
        `Warning: ${ambiguousTies.length} ambiguous timestamp tie group(s) detected; verify and record deterministic order before migration.`,
      );
    }

    if (!stable) {
      console.error(
        `Repeated read instability detected across ${args.verifyReads} runs!`,
      );
      diffsByRun.forEach((diffs, index) => {
        if (diffs.length > 0) {
          console.error(`Run #${index + 2}: ${diffs.length} difference(s)`);
          for (const diff of diffs) console.error(`  - ${diff}`);
        }
      });
      return 1;
    }

    return 0;
  } catch (error) {
    if (error instanceof MigrationError) {
      console.error(error.message);
      return error.exitCode;
    }
    console.error(formatSanitizedCliError(error, "Parity capture failed"));
    return error instanceof SanitizedParityError ? 2 : 1;
  } finally {
    if (ownsRuntime) {
      await runtime?.dispose?.();
    }
    await d1?.dispose();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  runCaptureCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(formatSanitizedCliError(error, "Parity capture failed"));
      process.exitCode = 1;
    });
}
