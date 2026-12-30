import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const SNAPSHOT_FILENAME = "parity-snapshot.json";
export const PROVIDER_INPUTS_FILENAME = "parity-provider-inputs.json";

export class SanitizedParityError extends Error {
  readonly sanitized = true;

  constructor(message: string) {
    super(message);
    this.name = "SanitizedParityError";
  }
}

const SAFE_FS_ERROR_CODES: Readonly<Record<string, string>> = {
  ENOENT: "file or directory not found",
  EACCES: "permission denied",
  EPERM: "permission denied",
  EISDIR: "expected a file, got a directory",
  ENOTDIR: "invalid directory path",
};

/**
 * Formats any thrown error for CLI output without leaking private values,
 * raw JSON fragments, unexpected keys, stack traces, or dynamic file paths.
 */
export function formatSanitizedCliError(
  error: unknown,
  fallback: string,
): string {
  if (error instanceof SanitizedParityError) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const code = (error as { code: string }).code;
    if (Object.prototype.hasOwnProperty.call(SAFE_FS_ERROR_CODES, code)) {
      return `${fallback}: ${SAFE_FS_ERROR_CODES[code]}`;
    }
  }
  return fallback;
}

export interface SnapshotFxEntry {
  source: string;
  buy: number;
  sell: number;
}

export interface SnapshotAccount {
  id: string;
  name: string;
  currency: string;
  website: string | null;
  createdAt: string;
  updatedAt: string;
  transactionCount: number;
}

export interface SnapshotRawTransaction {
  id: string;
  accountId: string;
  type: "BUY" | "SELL" | "DIVIDEND";
  symbol: string;
  instrumentType: "EQUITY" | "BOND";
  instrumentProvider: "YAHOO" | "TESOURO";
  date: string;
  quantity: number;
  unitPrice: number;
  fee: number;
  purchaseRate: number | null;
  nraTax: number | null;
  notes: string | null;
  fxSnapshots: Record<string, SnapshotFxEntry> | null;
  reinvestDividends: boolean;
  isDrip: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotRawPrice {
  symbol: string;
  instrumentProvider: "YAHOO" | "TESOURO";
  date: string;
  close: number;
  currency: string;
  dividendAdjusted: boolean;
}

export interface SnapshotRawFxRate {
  date: string;
  currency: string;
  source: string;
  buyRate: number;
  sellRate: number;
}

export interface SnapshotTimestampTie {
  scope: "account" | "symbol";
  key: string;
  observedIds: string[];
  ledgerIds: string[];
  types: string[];
  /**
   * True when tied rows share identical (symbol, date, createdAt, type), where
   * `sortLedger` preserves input order rather than breaking ties by type.
   */
  ambiguous: boolean;
}

export interface SnapshotHolding {
  symbol: string;
  instrumentType: "EQUITY" | "BOND";
  instrumentProvider: "YAHOO" | "TESOURO";
  name: string | null;
  shares: number;
  cost: number;
  averageCost: number;
  price: number | null;
  value: number | null;
  pnl: number | null;
  pnlPct: number | null;
}

export interface SnapshotPricePoint {
  date: string;
  close: number;
  currency: string;
}

export interface SnapshotChartPoint {
  date: string;
  value: number;
  cost: number;
  twr: number;
}

export interface SnapshotContributionPoint {
  date: string;
  value: number;
  contributions: number;
}

export interface SnapshotPortfolioView {
  requestedCurrency: string;
  currency: string;
  warnings: string[];
  usesExchangeRates: boolean;
  allTransactionIds: string[];
  transactionIds: string[];
  holdings: SnapshotHolding[];
  prices: Record<string, SnapshotPricePoint[]>;
  summary: {
    value: number;
    cost: number;
    dividends: {
      count: number;
      gross: number;
      tax: number;
      net: number;
    };
    annualizedReturn: number | null;
    twr: number | null;
  };
  chart: SnapshotChartPoint[];
  contributionChart: SnapshotContributionPoint[];
}

export interface SnapshotTaxReport {
  assets: {
    symbol: string;
    quantity: number;
    totalCostBrl: number;
    avgCostBrl: number;
    prevYearTotalCostBrl: number;
    variationBrl: number;
  }[];
  capitalGains: {
    date: string;
    settlementDate: string;
    symbol: string;
    quantity: number;
    saleValueBrl: number;
    costBrl: number | null;
    gainLossBrl: number | null;
  }[];
  dividends: {
    symbol: string;
    currency: string;
    gross: number;
    grossBrl: number;
    taxWithheld: number;
    taxWithheldBrl: number;
  }[];
  assetResults: {
    symbol: string;
    salesGainBrl: number;
    dividendsBrl: number;
    incomeBrl: number;
    foreignTaxBrl: number;
    isWithholdingRefundable: boolean;
    taxBrl: number | null;
    foreignTaxCreditBrl: number | null;
    resultBrl: number | null;
  }[];
  totals: {
    costBrl: number;
    prevYearCostBrl: number;
    salesNetGainBrl: number;
    dividendsGrossBrl: number;
    taxWithheldBrl: number;
    foreignTaxCreditBrl: number | null;
    resultBrl: number | null;
    previousLossesBrl: number | null;
    taxableBrl: number | null;
    taxOwedBrl: number | null;
    lossCarriedForwardBrl: number | null;
  };
  ptaxHistory: {
    date: string;
    rateDate: string;
    type: "BUY" | "SELL" | "DIVIDEND";
    symbol: string;
    currency: string;
    amount: number;
    ptaxRate: number;
    brlValue: number;
    taxWithheld: number | null;
    taxPtaxRate: number | null;
    taxWithheldBrl: number | null;
  }[];
  missingRates: {
    symbol: string;
    date: string;
    rateDate: string;
    type: "BUY" | "SELL" | "DIVIDEND";
    currency: string;
  }[];
  uncoveredSales: {
    symbol: string;
    date: string;
    quantity: number;
    heldQuantity: number;
  }[];
  yearEndTransactions: {
    symbol: string;
    date: string;
    type: "BUY" | "SELL" | "DIVIDEND";
  }[];
}

export interface SnapshotInputs {
  userId: string;
  configuredCurrencies: string[];
  missingRateCurrency: string;
  taxYears: number[];
  accountIds: string[];
  accountCurrencies: string[];
  recordedFxRates: Record<string, number | null>;
}

export interface PortfolioSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  asOf: string;
  inputs: SnapshotInputs;
  accounts: SnapshotAccount[];
  orderedTransactionIds: string[];
  ledgerOrderTransactionIds: string[];
  timestampTies: SnapshotTimestampTie[];
  rawTransactions: SnapshotRawTransaction[];
  rawPriceHistory: SnapshotRawPrice[];
  rawFxRates: SnapshotRawFxRate[];
  /**
   * Keyed by scope (`aggregate`, `account:<id>`, `accountCurrency:<CUR>`),
   * then by requested display currency (including `missingRateCurrency`).
   */
  portfolios: Record<string, Record<string, SnapshotPortfolioView>>;
  /** Keyed by 4-digit tax year string (e.g. "2025", "2026"). */
  taxReports: Record<string, SnapshotTaxReport>;
  agent: {
    portfolios: Record<string, Record<string, unknown>>;
    transactions: Record<string, unknown>;
    taxReports: Record<string, unknown>;
  };
  transactionExport: {
    csv: string;
  };
}

export interface ExpectedSnapshotCoverage {
  portfolioScopes: string[];
  portfolioCurrencies: string[];
  agentScopes: string[];
  agentPortfolioCurrencies: string[];
  taxYearKeys: string[];
}

/**
 * Derives the exact required portfolio scopes, currencies, agent scopes, and
 * tax year keys from capture inputs, consistent with production `capture()`.
 */
export function deriveExpectedCoverage(
  inputs: Pick<
    SnapshotInputs,
    | "configuredCurrencies"
    | "missingRateCurrency"
    | "taxYears"
    | "accountIds"
    | "accountCurrencies"
  >,
): ExpectedSnapshotCoverage {
  const configuredCurrencies = [...new Set(inputs.configuredCurrencies)];
  const portfolioCurrencies = [
    ...new Set([...configuredCurrencies, inputs.missingRateCurrency]),
  ];
  const accountCurrencies = [...new Set(inputs.accountCurrencies)].sort();
  const accountIds = [...new Set(inputs.accountIds)];
  const portfolioScopes = [
    "aggregate",
    ...accountCurrencies.map((currency) => `accountCurrency:${currency}`),
    ...accountIds.map((id) => `account:${id}`),
  ];
  const agentScopes = [
    "aggregate",
    ...accountIds.map((id) => `account:${id}`),
  ];
  const taxYearKeys = [...new Set(inputs.taxYears)]
    .sort((a, b) => a - b)
    .map(String);

  return {
    portfolioScopes,
    portfolioCurrencies,
    agentScopes,
    agentPortfolioCurrencies: configuredCurrencies,
    taxYearKeys,
  };
}

const finiteNumber = z.number().finite();
const nullableFiniteNumber = finiteNumber.nullable();
export const positiveFiniteNumberSchema = z.number().finite().positive();
export const nullablePositiveFiniteNumberSchema =
  positiveFiniteNumberSchema.nullable();
export const isoTimestampSchema = z.iso.datetime({ offset: true });
const isoDateSchema = z.iso.date();
const transactionTypeSchema = z.enum(["BUY", "SELL", "DIVIDEND"]);
const instrumentTypeSchema = z.enum(["EQUITY", "BOND"]);
const providerSchema = z.enum(["YAHOO", "TESOURO"]);

const snapshotFxEntrySchema = z
  .object({
    source: z.string(),
    buy: positiveFiniteNumberSchema,
    sell: positiveFiniteNumberSchema,
  })
  .strict();

const snapshotAccountSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    currency: z.string().min(1),
    website: z.string().nullable(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
    transactionCount: z.number().int().nonnegative(),
  })
  .strict();

const snapshotRawTransactionSchema = z
  .object({
    id: z.string().min(1),
    accountId: z.string().min(1),
    type: transactionTypeSchema,
    symbol: z.string(),
    instrumentType: instrumentTypeSchema,
    instrumentProvider: providerSchema,
    date: isoDateSchema,
    quantity: finiteNumber,
    unitPrice: finiteNumber,
    fee: finiteNumber,
    purchaseRate: nullableFiniteNumber,
    nraTax: nullableFiniteNumber,
    notes: z.string().nullable(),
    fxSnapshots: z.record(z.string(), snapshotFxEntrySchema).nullable(),
    reinvestDividends: z.boolean(),
    isDrip: z.boolean(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();

const snapshotRawPriceSchema = z
  .object({
    symbol: z.string(),
    instrumentProvider: providerSchema,
    date: isoDateSchema,
    close: finiteNumber,
    currency: z.string(),
    dividendAdjusted: z.boolean(),
  })
  .strict();

const snapshotRawFxRateSchema = z
  .object({
    date: isoDateSchema,
    currency: z.string(),
    source: z.string(),
    buyRate: positiveFiniteNumberSchema,
    sellRate: positiveFiniteNumberSchema,
  })
  .strict();

const snapshotTimestampTieSchema = z
  .object({
    scope: z.enum(["account", "symbol"]),
    key: z.string(),
    observedIds: z.array(z.string()),
    ledgerIds: z.array(z.string()),
    types: z.array(z.string()),
    ambiguous: z.boolean(),
  })
  .strict();

const snapshotHoldingSchema = z
  .object({
    symbol: z.string(),
    instrumentType: instrumentTypeSchema,
    instrumentProvider: providerSchema,
    name: z.string().nullable(),
    shares: finiteNumber,
    cost: finiteNumber,
    averageCost: finiteNumber,
    price: nullableFiniteNumber,
    value: nullableFiniteNumber,
    pnl: nullableFiniteNumber,
    pnlPct: nullableFiniteNumber,
  })
  .strict();

const snapshotPricePointSchema = z
  .object({
    date: isoDateSchema,
    close: finiteNumber,
    currency: z.string(),
  })
  .strict();

const snapshotChartPointSchema = z
  .object({
    date: isoDateSchema,
    value: finiteNumber,
    cost: finiteNumber,
    twr: finiteNumber,
  })
  .strict();

const snapshotContributionPointSchema = z
  .object({
    date: isoDateSchema,
    value: finiteNumber,
    contributions: finiteNumber,
  })
  .strict();

const snapshotPortfolioViewSchema = z
  .object({
    requestedCurrency: z.string().min(1),
    currency: z.string().min(1),
    warnings: z.array(z.string()),
    usesExchangeRates: z.boolean(),
    allTransactionIds: z.array(z.string()),
    transactionIds: z.array(z.string()),
    holdings: z.array(snapshotHoldingSchema),
    prices: z.record(z.string(), z.array(snapshotPricePointSchema)),
    summary: z
      .object({
        value: finiteNumber,
        cost: finiteNumber,
        dividends: z
          .object({
            count: z.number().int().nonnegative(),
            gross: finiteNumber,
            tax: finiteNumber,
            net: finiteNumber,
          })
          .strict(),
        annualizedReturn: nullableFiniteNumber,
        twr: nullableFiniteNumber,
      })
      .strict(),
    chart: z.array(snapshotChartPointSchema),
    contributionChart: z.array(snapshotContributionPointSchema),
  })
  .strict();

const taxAssetSchema = z
  .object({
    symbol: z.string(),
    quantity: finiteNumber,
    totalCostBrl: finiteNumber,
    avgCostBrl: finiteNumber,
    prevYearTotalCostBrl: finiteNumber,
    variationBrl: finiteNumber,
  })
  .strict();

const taxCapitalGainSchema = z
  .object({
    date: isoDateSchema,
    settlementDate: isoDateSchema,
    symbol: z.string(),
    quantity: finiteNumber,
    saleValueBrl: finiteNumber,
    costBrl: nullableFiniteNumber,
    gainLossBrl: nullableFiniteNumber,
  })
  .strict();

const taxDividendSchema = z
  .object({
    symbol: z.string(),
    currency: z.string(),
    gross: finiteNumber,
    grossBrl: finiteNumber,
    taxWithheld: finiteNumber,
    taxWithheldBrl: finiteNumber,
  })
  .strict();

const taxAssetResultSchema = z
  .object({
    symbol: z.string(),
    salesGainBrl: finiteNumber,
    dividendsBrl: finiteNumber,
    incomeBrl: finiteNumber,
    foreignTaxBrl: finiteNumber,
    isWithholdingRefundable: z.boolean(),
    taxBrl: nullableFiniteNumber,
    foreignTaxCreditBrl: nullableFiniteNumber,
    resultBrl: nullableFiniteNumber,
  })
  .strict();

const taxTotalsSchema = z
  .object({
    costBrl: finiteNumber,
    prevYearCostBrl: finiteNumber,
    salesNetGainBrl: finiteNumber,
    dividendsGrossBrl: finiteNumber,
    taxWithheldBrl: finiteNumber,
    foreignTaxCreditBrl: nullableFiniteNumber,
    resultBrl: nullableFiniteNumber,
    previousLossesBrl: nullableFiniteNumber,
    taxableBrl: nullableFiniteNumber,
    taxOwedBrl: nullableFiniteNumber,
    lossCarriedForwardBrl: nullableFiniteNumber,
  })
  .strict();

const taxPtaxHistorySchema = z
  .object({
    date: isoDateSchema,
    rateDate: isoDateSchema,
    type: transactionTypeSchema,
    symbol: z.string(),
    currency: z.string(),
    amount: finiteNumber,
    ptaxRate: positiveFiniteNumberSchema,
    brlValue: finiteNumber,
    taxWithheld: nullableFiniteNumber,
    taxPtaxRate: nullablePositiveFiniteNumberSchema,
    taxWithheldBrl: nullableFiniteNumber,
  })
  .strict();

const taxMissingRateSchema = z
  .object({
    symbol: z.string(),
    date: isoDateSchema,
    rateDate: isoDateSchema,
    type: transactionTypeSchema,
    currency: z.string(),
  })
  .strict();

const taxUncoveredSaleSchema = z
  .object({
    symbol: z.string(),
    date: isoDateSchema,
    quantity: finiteNumber,
    heldQuantity: finiteNumber,
  })
  .strict();

const taxYearEndTransactionSchema = z
  .object({
    symbol: z.string(),
    date: isoDateSchema,
    type: transactionTypeSchema,
  })
  .strict();

const snapshotTaxReportSchema = z
  .object({
    assets: z.array(taxAssetSchema),
    capitalGains: z.array(taxCapitalGainSchema),
    dividends: z.array(taxDividendSchema),
    assetResults: z.array(taxAssetResultSchema),
    totals: taxTotalsSchema,
    ptaxHistory: z.array(taxPtaxHistorySchema),
    missingRates: z.array(taxMissingRateSchema),
    uncoveredSales: z.array(taxUncoveredSaleSchema),
    yearEndTransactions: z.array(taxYearEndTransactionSchema),
  })
  .strict();

const agentPortfolioSchema = z
  .object({
    asOf: isoDateSchema,
    currency: z.string().min(1),
    warnings: z.array(z.string()),
    totals: z
      .object({
        value: finiteNumber,
        cost: finiteNumber,
        unrealizedProfit: finiteNumber,
        netDividends: finiteNumber,
        annualizedReturnPct: nullableFiniteNumber,
        timeWeightedReturnPct: nullableFiniteNumber,
      })
      .strict(),
    accounts: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          currency: z.string(),
        })
        .strict(),
    ),
    holdings: z.array(
      z
        .object({
          symbol: z.string(),
          name: z.string().nullable(),
          instrumentType: instrumentTypeSchema,
          shares: finiteNumber,
          averageCost: finiteNumber,
          cost: finiteNumber,
          price: nullableFiniteNumber,
          priceDate: isoDateSchema.nullable(),
          value: nullableFiniteNumber,
          unrealizedProfit: nullableFiniteNumber,
          unrealizedProfitPct: nullableFiniteNumber,
          allocationPct: nullableFiniteNumber,
        })
        .strict(),
    ),
    dividendsByYear: z.array(
      z
        .object({
          year: z.string(),
          amount: finiteNumber,
        })
        .strict(),
    ),
  })
  .strict();

const agentTransactionSchema = z
  .object({
    date: isoDateSchema,
    type: transactionTypeSchema,
    symbol: z.string(),
    instrumentType: instrumentTypeSchema,
    account: z
      .object({
        id: z.string(),
        name: z.string(),
      })
      .strict(),
    currency: z.string(),
    quantity: finiteNumber,
    unitPrice: finiteNumber,
    fee: finiteNumber,
    total: finiteNumber,
    withholdingTaxPct: nullableFiniteNumber,
    purchaseRate: nullableFiniteNumber,
    isDrip: z.boolean(),
    notes: z.string().nullable(),
  })
  .strict();

const agentTransactionsSchema = z
  .object({
    transactions: z.array(agentTransactionSchema),
  })
  .strict();

const agentTaxReportSchema = z
  .object({
    asOf: isoDateSchema,
    baseYear: z.number().int().min(1900).max(9999),
    currency: z.literal("BRL"),
    isComplete: z.boolean(),
    warnings: z.array(z.string()),
    totals: taxTotalsSchema,
    assets: z.array(taxAssetSchema),
    sales: z.array(taxCapitalGainSchema),
    dividends: z.array(taxDividendSchema),
    assetResults: z.array(taxAssetResultSchema),
    conversions: z.array(taxPtaxHistorySchema),
    missingRates: z.array(taxMissingRateSchema),
    uncoveredSales: z.array(taxUncoveredSaleSchema),
    yearEndTransactions: z.array(taxYearEndTransactionSchema),
  })
  .strict();

const ALLOWED_CUSTOM_MESSAGES = new Set([
  "duplicate account id",
  "accountIds must match accounts",
  "accountCurrencies must match accounts",
  "duplicate configured currency",
  "duplicate tax year",
  "duplicate transaction id",
  "transaction references unknown account",
  "account transactionCount must match rawTransactions",
  "orderedTransactionIds must match rawTransactions",
  "ledgerOrderTransactionIds must match rawTransactions",
  "missing required portfolio scope",
  "unexpected portfolio scope",
  "missing required portfolio currency",
  "unexpected portfolio currency",
  "requestedCurrency must match currency key",
  "allTransactionIds must match scope transactions",
  "transactionIds must be a subset of allTransactionIds",
  "missing required tax report year",
  "unexpected tax report year",
  "missing required agent portfolio scope",
  "unexpected agent portfolio scope",
  "missing required agent portfolio currency",
  "unexpected agent portfolio currency",
  "missing required agent transactions scope",
  "unexpected agent transactions scope",
  "agent transactions count must match scope transactions",
  "missing required agent tax report year",
  "unexpected agent tax report year",
  "agent tax report baseYear must match year key",
]);

function hasSameUniqueMembers(
  actual: readonly string[],
  expected: ReadonlySet<string>,
): boolean {
  if (actual.length !== expected.size) return false;
  const seen = new Set<string>();
  for (const item of actual) {
    if (!expected.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

export const portfolioSnapshotSchema = z
  .object({
    schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
    asOf: isoTimestampSchema,
    inputs: z
      .object({
        userId: z.string().min(1),
        configuredCurrencies: z.array(z.string().min(1)).min(1),
        missingRateCurrency: z.string().min(1),
        taxYears: z.array(z.number().int().min(1900).max(9999)).min(1),
        accountIds: z.array(z.string().min(1)),
        accountCurrencies: z.array(z.string().min(1)),
        recordedFxRates: z.record(
          z.string().min(1),
          nullablePositiveFiniteNumberSchema,
        ),
      })
      .strict(),
    accounts: z.array(snapshotAccountSchema),
    orderedTransactionIds: z.array(z.string()),
    ledgerOrderTransactionIds: z.array(z.string()),
    timestampTies: z.array(snapshotTimestampTieSchema),
    rawTransactions: z.array(snapshotRawTransactionSchema),
    rawPriceHistory: z.array(snapshotRawPriceSchema),
    rawFxRates: z.array(snapshotRawFxRateSchema),
    portfolios: z.record(
      z.string(),
      z.record(z.string(), snapshotPortfolioViewSchema),
    ),
    taxReports: z.record(z.string(), snapshotTaxReportSchema),
    agent: z
      .object({
        portfolios: z.record(
          z.string(),
          z.record(z.string(), agentPortfolioSchema),
        ),
        transactions: z.record(z.string(), agentTransactionsSchema),
        taxReports: z.record(z.string(), agentTaxReportSchema),
      })
      .strict(),
    transactionExport: z
      .object({
        csv: z.string().min(1),
      })
      .strict(),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    const { inputs, accounts, rawTransactions } = snapshot;

    // 1. Validate inputs uniqueness and consistency with accounts
    if (
      new Set(inputs.configuredCurrencies).size !==
      inputs.configuredCurrencies.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["inputs", "configuredCurrencies"],
        message: "duplicate configured currency",
      });
    }

    if (new Set(inputs.taxYears).size !== inputs.taxYears.length) {
      ctx.addIssue({
        code: "custom",
        path: ["inputs", "taxYears"],
        message: "duplicate tax year",
      });
    }

    const accountById = new Map<string, SnapshotAccount>();
    for (const account of accounts) {
      if (accountById.has(account.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["accounts"],
          message: "duplicate account id",
        });
        break;
      }
      accountById.set(account.id, account);
    }

    const expectedAccountIds = accounts.map((a) => a.id);
    if (
      inputs.accountIds.length !== expectedAccountIds.length ||
      inputs.accountIds.some((id, index) => id !== expectedAccountIds[index])
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["inputs", "accountIds"],
        message: "accountIds must match accounts",
      });
    }

    const expectedAccountCurrencies = [
      ...new Set(accounts.map((a) => a.currency)),
    ].sort();
    if (
      inputs.accountCurrencies.length !== expectedAccountCurrencies.length ||
      inputs.accountCurrencies.some(
        (cur, index) => cur !== expectedAccountCurrencies[index],
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["inputs", "accountCurrencies"],
        message: "accountCurrencies must match accounts",
      });
    }

    // 2. Validate rawTransactions consistency with accounts & transaction ID lists
    const allTxIds = new Set<string>();
    const txIdsByAccount = new Map<string, Set<string>>();
    const txIdsByAccountCurrency = new Map<string, Set<string>>();
    for (const account of accounts) {
      txIdsByAccount.set(account.id, new Set());
      if (!txIdsByAccountCurrency.has(account.currency)) {
        txIdsByAccountCurrency.set(account.currency, new Set());
      }
    }

    for (let i = 0; i < rawTransactions.length; i++) {
      const tx = rawTransactions[i];
      if (allTxIds.has(tx.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["rawTransactions"],
          message: "duplicate transaction id",
        });
        break;
      }
      allTxIds.add(tx.id);
      const account = accountById.get(tx.accountId);
      if (!account) {
        ctx.addIssue({
          code: "custom",
          path: ["rawTransactions", i, "accountId"],
          message: "transaction references unknown account",
        });
      } else {
        txIdsByAccount.get(account.id)!.add(tx.id);
        txIdsByAccountCurrency.get(account.currency)!.add(tx.id);
      }
    }

    for (let i = 0; i < accounts.length; i++) {
      const account = accounts[i];
      const expectedCount = txIdsByAccount.get(account.id)?.size ?? 0;
      if (account.transactionCount !== expectedCount) {
        ctx.addIssue({
          code: "custom",
          path: ["accounts", i, "transactionCount"],
          message: "account transactionCount must match rawTransactions",
        });
      }
    }

    if (!hasSameUniqueMembers(snapshot.orderedTransactionIds, allTxIds)) {
      ctx.addIssue({
        code: "custom",
        path: ["orderedTransactionIds"],
        message: "orderedTransactionIds must match rawTransactions",
      });
    }

    if (!hasSameUniqueMembers(snapshot.ledgerOrderTransactionIds, allTxIds)) {
      ctx.addIssue({
        code: "custom",
        path: ["ledgerOrderTransactionIds"],
        message: "ledgerOrderTransactionIds must match rawTransactions",
      });
    }

    // 3. Derive expected coverage from inputs consistent with production capture()
    const coverage = deriveExpectedCoverage(inputs);
    const expectedPortfolioScopeSet = new Set(coverage.portfolioScopes);
    const expectedPortfolioCurrencySet = new Set(coverage.portfolioCurrencies);
    const expectedAgentScopeSet = new Set(coverage.agentScopes);
    const expectedAgentCurrencySet = new Set(coverage.agentPortfolioCurrencies);
    const expectedTaxYearSet = new Set(coverage.taxYearKeys);

    const expectedTxSetForScope = (scope: string): ReadonlySet<string> => {
      if (scope === "aggregate") return allTxIds;
      if (scope.startsWith("account:")) {
        return txIdsByAccount.get(scope.slice("account:".length)) ?? new Set();
      }
      if (scope.startsWith("accountCurrency:")) {
        return (
          txIdsByAccountCurrency.get(scope.slice("accountCurrency:".length)) ??
          new Set()
        );
      }
      return new Set();
    };

    // 4. Validate portfolios scope & currency coverage
    for (const scope of coverage.portfolioScopes) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.portfolios, scope)) {
        ctx.addIssue({
          code: "custom",
          path: ["portfolios"],
          message: "missing required portfolio scope",
        });
      }
    }
    for (const scope of Object.keys(snapshot.portfolios)) {
      if (!expectedPortfolioScopeSet.has(scope)) {
        ctx.addIssue({
          code: "custom",
          path: ["portfolios", scope],
          message: "unexpected portfolio scope",
        });
        continue;
      }

      const byCurrency = snapshot.portfolios[scope];
      const scopeTxIds = expectedTxSetForScope(scope);

      for (const currency of coverage.portfolioCurrencies) {
        if (!Object.prototype.hasOwnProperty.call(byCurrency, currency)) {
          ctx.addIssue({
            code: "custom",
            path: ["portfolios", scope],
            message: "missing required portfolio currency",
          });
        }
      }

      for (const currency of Object.keys(byCurrency)) {
        if (!expectedPortfolioCurrencySet.has(currency)) {
          ctx.addIssue({
            code: "custom",
            path: ["portfolios", scope, currency],
            message: "unexpected portfolio currency",
          });
          continue;
        }
        const view = byCurrency[currency];
        if (view.requestedCurrency !== currency) {
          ctx.addIssue({
            code: "custom",
            path: ["portfolios", scope, currency, "requestedCurrency"],
            message: "requestedCurrency must match currency key",
          });
        }
        if (!hasSameUniqueMembers(view.allTransactionIds, scopeTxIds)) {
          ctx.addIssue({
            code: "custom",
            path: ["portfolios", scope, currency, "allTransactionIds"],
            message: "allTransactionIds must match scope transactions",
          });
        }
        const allViewIds = new Set(view.allTransactionIds);
        const seenViewIds = new Set<string>();
        for (const id of view.transactionIds) {
          if (!allViewIds.has(id) || seenViewIds.has(id)) {
            ctx.addIssue({
              code: "custom",
              path: ["portfolios", scope, currency, "transactionIds"],
              message: "transactionIds must be a subset of allTransactionIds",
            });
            break;
          }
          seenViewIds.add(id);
        }
      }
    }

    // 5. Validate taxReports year coverage
    for (const yearKey of coverage.taxYearKeys) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.taxReports, yearKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["taxReports"],
          message: "missing required tax report year",
        });
      }
    }
    for (const yearKey of Object.keys(snapshot.taxReports)) {
      if (!expectedTaxYearSet.has(yearKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["taxReports", yearKey],
          message: "unexpected tax report year",
        });
      }
    }

    // 6. Validate agent.portfolios scope & currency coverage
    for (const scope of coverage.agentScopes) {
      if (
        !Object.prototype.hasOwnProperty.call(snapshot.agent.portfolios, scope)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "portfolios"],
          message: "missing required agent portfolio scope",
        });
      }
    }
    for (const scope of Object.keys(snapshot.agent.portfolios)) {
      if (!expectedAgentScopeSet.has(scope)) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "portfolios", scope],
          message: "unexpected agent portfolio scope",
        });
        continue;
      }
      const byCurrency = snapshot.agent.portfolios[scope];
      for (const currency of coverage.agentPortfolioCurrencies) {
        if (!Object.prototype.hasOwnProperty.call(byCurrency, currency)) {
          ctx.addIssue({
            code: "custom",
            path: ["agent", "portfolios", scope],
            message: "missing required agent portfolio currency",
          });
        }
      }
      for (const currency of Object.keys(byCurrency)) {
        if (!expectedAgentCurrencySet.has(currency)) {
          ctx.addIssue({
            code: "custom",
            path: ["agent", "portfolios", scope, currency],
            message: "unexpected agent portfolio currency",
          });
        }
      }
    }

    // 7. Validate agent.transactions scope coverage
    for (const scope of coverage.agentScopes) {
      if (
        !Object.prototype.hasOwnProperty.call(
          snapshot.agent.transactions,
          scope,
        )
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "transactions"],
          message: "missing required agent transactions scope",
        });
      }
    }
    for (const scope of Object.keys(snapshot.agent.transactions)) {
      if (!expectedAgentScopeSet.has(scope)) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "transactions", scope],
          message: "unexpected agent transactions scope",
        });
        continue;
      }
      const expectedCount = expectedTxSetForScope(scope).size;
      if (snapshot.agent.transactions[scope].transactions.length !== expectedCount) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "transactions", scope, "transactions"],
          message: "agent transactions count must match scope transactions",
        });
      }
    }

    // 8. Validate agent.taxReports year coverage
    for (const yearKey of coverage.taxYearKeys) {
      if (
        !Object.prototype.hasOwnProperty.call(
          snapshot.agent.taxReports,
          yearKey,
        )
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "taxReports"],
          message: "missing required agent tax report year",
        });
      }
    }
    for (const yearKey of Object.keys(snapshot.agent.taxReports)) {
      if (!expectedTaxYearSet.has(yearKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "taxReports", yearKey],
          message: "unexpected agent tax report year",
        });
        continue;
      }
      if (snapshot.agent.taxReports[yearKey].baseYear !== Number(yearKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "taxReports", yearKey, "baseYear"],
          message: "agent tax report baseYear must match year key",
        });
      }
    }
  });

const STATIC_SCHEMA_KEYS = new Set([
  "schemaVersion",
  "asOf",
  "inputs",
  "userId",
  "configuredCurrencies",
  "missingRateCurrency",
  "taxYears",
  "accountIds",
  "accountCurrencies",
  "recordedFxRates",
  "accounts",
  "id",
  "name",
  "currency",
  "website",
  "createdAt",
  "updatedAt",
  "transactionCount",
  "orderedTransactionIds",
  "ledgerOrderTransactionIds",
  "timestampTies",
  "scope",
  "key",
  "observedIds",
  "ledgerIds",
  "types",
  "ambiguous",
  "rawTransactions",
  "accountId",
  "type",
  "symbol",
  "instrumentType",
  "instrumentProvider",
  "date",
  "quantity",
  "unitPrice",
  "fee",
  "purchaseRate",
  "nraTax",
  "notes",
  "fxSnapshots",
  "source",
  "buy",
  "sell",
  "reinvestDividends",
  "isDrip",
  "rawPriceHistory",
  "close",
  "dividendAdjusted",
  "rawFxRates",
  "buyRate",
  "sellRate",
  "portfolios",
  "requestedCurrency",
  "warnings",
  "usesExchangeRates",
  "allTransactionIds",
  "transactionIds",
  "holdings",
  "shares",
  "cost",
  "averageCost",
  "price",
  "value",
  "pnl",
  "pnlPct",
  "prices",
  "summary",
  "dividends",
  "count",
  "gross",
  "tax",
  "net",
  "annualizedReturn",
  "twr",
  "chart",
  "contributionChart",
  "contributions",
  "taxReports",
  "assets",
  "totalCostBrl",
  "avgCostBrl",
  "prevYearTotalCostBrl",
  "variationBrl",
  "capitalGains",
  "settlementDate",
  "saleValueBrl",
  "costBrl",
  "gainLossBrl",
  "grossBrl",
  "taxWithheld",
  "taxWithheldBrl",
  "assetResults",
  "salesGainBrl",
  "dividendsBrl",
  "incomeBrl",
  "foreignTaxBrl",
  "isWithholdingRefundable",
  "taxBrl",
  "foreignTaxCreditBrl",
  "resultBrl",
  "totals",
  "prevYearCostBrl",
  "salesNetGainBrl",
  "dividendsGrossBrl",
  "previousLossesBrl",
  "taxableBrl",
  "taxOwedBrl",
  "lossCarriedForwardBrl",
  "ptaxHistory",
  "rateDate",
  "amount",
  "ptaxRate",
  "brlValue",
  "taxPtaxRate",
  "missingRates",
  "uncoveredSales",
  "heldQuantity",
  "yearEndTransactions",
  "agent",
  "transactions",
  "unrealizedProfit",
  "netDividends",
  "annualizedReturnPct",
  "timeWeightedReturnPct",
  "priceDate",
  "unrealizedProfitPct",
  "allocationPct",
  "dividendsByYear",
  "year",
  "account",
  "total",
  "withholdingTaxPct",
  "baseYear",
  "isComplete",
  "sales",
  "conversions",
  "transactionExport",
  "csv",
  "length",
]);

/**
 * Formats a snapshot path using ONLY allowlisted static schema keys, integer
 * array indices, and redacted placeholders (`<scope>`, `<currency>`, `<year>`,
 * `<symbol>`, `<pair>`, `<key>`) so dynamic or unexpected keys never leak in
 * validation errors, non-finite errors, or comparison diffs.
 */
export function sanitizeSchemaPath(segments: readonly PropertyKey[]): string {
  if (segments.length === 0) return "$";

  let out = "";
  const sanitized: (string | number)[] = [];
  let inUnknownSubtree = false;

  for (let i = 0; i < segments.length; i++) {
    const raw = segments[i];
    if (typeof raw === "number") {
      sanitized.push(raw);
      out = out ? `${out}[${raw}]` : `$[${raw}]`;
      continue;
    }

    const segment = typeof raw === "string" ? raw : "<key>";
    const prev = sanitized[sanitized.length - 1];
    const prev2 = sanitized[sanitized.length - 2];

    let label: string;
    if (inUnknownSubtree) {
      label = "<key>";
    } else if (prev === "recordedFxRates") {
      label = "<currency>";
    } else if (prev === "fxSnapshots") {
      label = "<pair>";
    } else if (
      prev === "portfolios" &&
      (sanitized.length === 1 || prev2 === "agent")
    ) {
      label = "<scope>";
    } else if (prev === "<scope>" && prev2 === "portfolios") {
      label = "<currency>";
    } else if (prev === "prices") {
      label = "<symbol>";
    } else if (prev === "taxReports") {
      label = "<year>";
    } else if (prev === "transactions" && prev2 === "agent") {
      label = "<scope>";
    } else if (STATIC_SCHEMA_KEYS.has(segment)) {
      label = segment;
    } else {
      label = "<key>";
      inUnknownSubtree = true;
    }

    sanitized.push(label);
    out = out ? `${out}.${label}` : label;
  }

  return out || "$";
}

function describeSanitizedZodIssue(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "unrecognized_keys":
      return "unrecognized key(s)";
    case "invalid_type":
      return "invalid type";
    case "invalid_value":
      return "invalid value";
    case "invalid_format":
      return "invalid format";
    case "too_small":
      return "value too small";
    case "too_big":
      return "value too large";
    case "custom":
      return ALLOWED_CUSTOM_MESSAGES.has(issue.message)
        ? issue.message
        : "invalid value";
    default:
      return "invalid value";
  }
}

/**
 * Formats Zod issues without leaking unexpected key names, dynamic record keys,
 * or raw values.
 */
export function formatSanitizedZodIssues(
  issues: readonly z.core.$ZodIssue[],
): string {
  return [
    ...new Set(
      issues.map(
        (issue) =>
          `${sanitizeSchemaPath(issue.path)}: ${describeSanitizedZodIssue(issue)}`,
      ),
    ),
  ]
    .slice(0, 5)
    .join("; ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function normalizeNumber(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function walkFiniteNumbers(value: unknown, segments: (string | number)[]): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new SanitizedParityError(
        `Non-finite number in parity snapshot at ${sanitizeSchemaPath(segments)}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      segments.push(i);
      walkFiniteNumbers(value[i], segments);
      segments.pop();
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      segments.push(key);
      walkFiniteNumbers(value[key], segments);
      segments.pop();
    }
  }
}

/**
 * Walks an arbitrary JSON-compatible value and throws a sanitized error if any
 * numeric field is `NaN`, `Infinity`, or `-Infinity` so JSON serialization can
 * never silently convert non-finite numbers into `null`.
 */
export function assertFiniteNumbers(value: unknown): void {
  walkFiniteNumbers(value, []);
}

const ALLOWED_SNAPSHOT_LABELS = new Set([
  "before",
  "after",
  "captured",
  "capture output",
  "--inputs-from",
  "snapshot",
]);

function sanitizeSnapshotLabel(label?: string): string | undefined {
  if (!label) return undefined;
  return ALLOWED_SNAPSHOT_LABELS.has(label) ? label : "snapshot";
}

/**
 * Validates that `value` conforms to `PortfolioSnapshot` (supported schema
 * version, strict ISO timestamps, positive/null FX rates, required scope/currency/year
 * coverage derived from inputs, and strictly finite numbers everywhere).
 * Error messages contain sanitized schema paths only, never raw portfolio values,
 * unexpected keys, or dynamic paths.
 */
export function assertValidSnapshot(
  value: unknown,
  label?: string,
): PortfolioSnapshot {
  assertFiniteNumbers(value);
  const parsed = portfolioSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const safeLabel = sanitizeSnapshotLabel(label);
    const details = formatSanitizedZodIssues(parsed.error.issues);
    throw new SanitizedParityError(
      `Invalid parity snapshot${safeLabel ? ` (${safeLabel})` : ""}: ${details}`,
    );
  }
  return parsed.data as PortfolioSnapshot;
}

/**
 * Normalizes JSON object key order recursively while keeping arrays, nulls,
 * and exact numeric values untouched.
 */
export function canonicalizeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJson(value[key]);
    }
    return sorted as T;
  }
  if (typeof value === "number") {
    return normalizeNumber(value) as unknown as T;
  }
  return value;
}

function diffValues(
  before: unknown,
  after: unknown,
  segments: (string | number)[],
  diffs: string[],
): void {
  if (before === after) {
    return;
  }

  if (typeof before === "number" && typeof after === "number") {
    const normBefore = normalizeNumber(before);
    const normAfter = normalizeNumber(after);
    if (normBefore === normAfter) return;
    diffs.push(sanitizeSchemaPath(segments));
    return;
  }

  if (before instanceof Date && after instanceof Date) {
    if (before.getTime() === after.getTime()) return;
    diffs.push(sanitizeSchemaPath(segments));
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) {
      segments.push("length");
      diffs.push(sanitizeSchemaPath(segments));
      segments.pop();
    }
    const maxLen = Math.max(before.length, after.length);
    for (let i = 0; i < maxLen; i++) {
      segments.push(i);
      if (i >= before.length || i >= after.length) {
        diffs.push(sanitizeSchemaPath(segments));
      } else {
        diffValues(before[i], after[i], segments, diffs);
      }
      segments.pop();
    }
    return;
  }

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].sort();
    for (const key of keys) {
      segments.push(key);
      const inBefore = Object.prototype.hasOwnProperty.call(before, key);
      const inAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (!inBefore || !inAfter) {
        diffs.push(sanitizeSchemaPath(segments));
      } else {
        diffValues(before[key], after[key], segments, diffs);
      }
      segments.pop();
    }
    return;
  }

  diffs.push(sanitizeSchemaPath(segments));
}

/**
 * Compares two validated PortfolioSnapshots strictly and returns sanitized
 * differing field paths only (trusted static paths with placeholders for
 * dynamic segments; never raw values or arbitrary dynamic keys).
 * - Validates schema version, strict timestamps, positive/null rates, required
 *   scope/currency/year coverage, and finite numbers first.
 * - Normalizes JSON object key order only.
 * - Preserves array ordering (e.g., orderedTransactionIds and tie order).
 * - Rejects null <-> 0, missing keys, exact raw number mismatches, and any
 *   cent or float discrepancy so differences are investigated explicitly.
 */
export function compare(
  before: PortfolioSnapshot,
  after: PortfolioSnapshot,
): string[] {
  const validBefore = assertValidSnapshot(before, "before");
  const validAfter = assertValidSnapshot(after, "after");
  const diffs: string[] = [];
  diffValues(validBefore, validAfter, [], diffs);
  return diffs;
}

function resolveSnapshotPath(inputPath: string): string {
  const resolved = resolve(inputPath);
  const stats = statSync(resolved);
  if (!stats.isDirectory()) return resolved;

  const preferred = resolve(resolved, SNAPSHOT_FILENAME);
  if (existsSync(preferred)) return preferred;

  const legacy = resolve(resolved, "snapshot.json");
  if (existsSync(legacy)) return legacy;

  return preferred;
}

export function loadSnapshotFile(
  inputPath: string,
  label = "snapshot",
): PortfolioSnapshot {
  const safeLabel = sanitizeSnapshotLabel(label) ?? "snapshot";
  let raw: string;
  try {
    const filePath = resolveSnapshotPath(inputPath);
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new SanitizedParityError(
      formatSanitizedCliError(
        error,
        `Failed to read parity snapshot (${safeLabel})`,
      ),
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SanitizedParityError(
      `Invalid parity snapshot (${safeLabel}): malformed JSON`,
    );
  }
  return assertValidSnapshot(parsed, safeLabel);
}

export function runCompareCli(argv: readonly string[]): number {
  const positional = argv.filter((arg) => !arg.startsWith("-"));
  if (positional.length !== 2) {
    console.error("Usage: npm run parity:compare -- <before> <after>");
    return 2;
  }

  const [beforeArg, afterArg] = positional;
  let diffs: string[];
  try {
    const before = loadSnapshotFile(beforeArg, "before");
    const after = loadSnapshotFile(afterArg, "after");
    diffs = compare(before, after);
  } catch (error) {
    console.error(
      formatSanitizedCliError(error, "Invalid parity snapshot"),
    );
    return 2;
  }

  if (diffs.length === 0) {
    console.log("Parity check passed: 0 differences.");
    return 0;
  }

  console.error(`Parity check failed: ${diffs.length} difference(s) found.`);
  for (const diff of diffs) {
    console.error(`  - ${diff}`);
  }
  return 1;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  try {
    process.exitCode = runCompareCli(process.argv.slice(2));
  } catch (error) {
    console.error(formatSanitizedCliError(error, "Parity compare failed"));
    process.exitCode = 2;
  }
}
