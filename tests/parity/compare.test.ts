import { beforeEach, describe, expect, it, vi } from "vitest";
import { findAccountById, findAccounts } from "@/data/accounts";
import { FxRateTable, findAllFxRates, loadPtaxRates } from "@/data/fx-rates";
import { findAllPriceHistory, findPrices } from "@/data/prices";
import { findRefundableSymbols, findSymbolNames } from "@/data/symbols";
import { findTransactions, type TransactionRow } from "@/data/transactions";
import { fetchUsdRate } from "@/integrations/yahoo";
import {
  capture,
  resolveParityFxRate,
  verifyRepeatedReadStability,
} from "../../scripts/parity/capture";
import { compare, type PortfolioSnapshot } from "../../scripts/parity/compare";
import {
  SYNTHETIC_ACCOUNTS,
  SYNTHETIC_AS_OF,
  SYNTHETIC_CURRENCIES,
  SYNTHETIC_FX_RATES,
  SYNTHETIC_MISSING_RATE_CURRENCY,
  SYNTHETIC_PRICES,
  SYNTHETIC_PTAX_RATES,
  SYNTHETIC_SYMBOLS,
  SYNTHETIC_TRANSACTIONS,
  SYNTHETIC_USER_ID,
  buildSampleSnapshot,
} from "./fixtures";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
}));
vi.mock("@/integrations/yahoo");
vi.mock("@/data/accounts");
vi.mock("@/data/transactions");
vi.mock("@/data/prices");
vi.mock("@/data/symbols");
vi.mock("@/data/fx-rates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/fx-rates")>();
  return {
    ...actual,
    loadPtaxRates: vi.fn(),
    findAllFxRates: vi.fn(),
  };
});

function buildSyntheticTransactionRows(): TransactionRow[] {
  const accountById = new Map(SYNTHETIC_ACCOUNTS.map((a) => [a.id, a]));
  return SYNTHETIC_TRANSACTIONS.map((tx) => {
    const account = accountById.get(tx.accountId)!;
    return {
      ...tx,
      account: {
        id: account.id,
        name: account.name,
        currency: account.currency,
      },
    };
  }).sort(
    (a, b) =>
      b.date.getTime() - a.date.getTime() ||
      b.createdAt.getTime() - a.createdAt.getTime(),
  );
}

function wireSyntheticDataMocks(
  transactionsProvider: () => TransactionRow[] = buildSyntheticTransactionRows,
  options: {
    prices?: typeof SYNTHETIC_PRICES;
    ptaxRates?: typeof SYNTHETIC_PTAX_RATES;
  } = {},
) {
  const priceRows = options.prices ?? SYNTHETIC_PRICES;
  const ptaxRows = options.ptaxRates ?? SYNTHETIC_PTAX_RATES;

  vi.mocked(fetchUsdRate).mockImplementation((currency) =>
    resolveParityFxRate(currency),
  );

  vi.mocked(findAccounts).mockImplementation(
    ((userId: string) => {
      if (userId !== SYNTHETIC_USER_ID) return Promise.resolve([]);
      const txRows = transactionsProvider();
      return Promise.resolve(
        SYNTHETIC_ACCOUNTS.map((account) => ({
          ...account,
          userId: SYNTHETIC_USER_ID,
          _count: {
            transactions: txRows.filter((tx) => tx.accountId === account.id)
              .length,
          },
        })),
      );
    }) as unknown as typeof findAccounts,
  );

  vi.mocked(findAccountById).mockImplementation(
    ((id: string, userId: string) => {
      if (userId !== SYNTHETIC_USER_ID) return Promise.resolve(null);
      const found = SYNTHETIC_ACCOUNTS.find((account) => account.id === id);
      return Promise.resolve(
        found ? { ...found, userId: SYNTHETIC_USER_ID } : null,
      );
    }) as unknown as typeof findAccountById,
  );

  vi.mocked(findTransactions).mockImplementation(
    async (userId, filter = {}) => {
      if (userId !== SYNTHETIC_USER_ID) return [];
      return transactionsProvider().filter((tx) => {
        if (filter.accountId && tx.accountId !== filter.accountId) return false;
        if (
          filter.accountCurrency &&
          tx.account.currency !== filter.accountCurrency
        ) {
          return false;
        }
        if (filter.symbol && tx.symbol !== filter.symbol) return false;
        if (filter.until && tx.date > filter.until) return false;
        return true;
      });
    },
  );

  vi.mocked(findPrices).mockImplementation(async (instruments) => {
    const wanted = new Set(
      instruments.map(
        ({ symbol, instrumentProvider }) => `${symbol}|${instrumentProvider}`,
      ),
    );
    const matching = priceRows
      .filter((row) => wanted.has(`${row.symbol}|${row.instrumentProvider}`))
      .sort((a, b) => a.date.getTime() - b.date.getTime())
      .map(({ symbol, date, close, currency }) => ({
        symbol,
        date,
        close,
        currency,
      }));
    return Map.groupBy(matching, (row) => row.symbol);
  });

  vi.mocked(findAllPriceHistory).mockImplementation(async () =>
    [...priceRows].map(
      ({ symbol, instrumentProvider, date, close, currency, dividendAdjusted }) => ({
        symbol,
        instrumentProvider,
        date,
        close,
        currency,
        dividendAdjusted,
      }),
    ),
  );

  vi.mocked(findSymbolNames).mockImplementation(async (tickers) => {
    const set = new Set(tickers);
    return new Map(
      SYNTHETIC_SYMBOLS.filter((s) => set.has(s.ticker)).map((s) => [
        s.ticker,
        s.name,
      ]),
    );
  });

  vi.mocked(findRefundableSymbols).mockResolvedValue(
    new Set(
      SYNTHETIC_SYMBOLS.filter((s) => s.withholdingRefundable).map(
        (s) => s.ticker,
      ),
    ),
  );

  vi.mocked(loadPtaxRates).mockImplementation(async (currencies) => {
    const set = new Set(currencies);
    return new FxRateTable(
      ptaxRows.filter((row) => row.source === "PTAX" && set.has(row.currency)),
    );
  });

  vi.mocked(findAllFxRates).mockImplementation(async () =>
    [...ptaxRows].map(({ date, currency, source, buyRate, sellRate }) => ({
      date,
      currency,
      source,
      buyRate,
      sellRate,
    })),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("parity snapshot comparator", () => {
  it("rejects missing rates, swapped ties and changed tax cents", () => {
    const baseline: PortfolioSnapshot = buildSampleSnapshot();

    // 1. Missing rate / missing value turned from null into 0 or 1 must fail
    const nullToZero = structuredClone(baseline);
    nullToZero.inputs.recordedFxRates.CHF = 1;
    nullToZero.portfolios.aggregate.USD.holdings[0].price = 0;
    const nullToZeroDiffs = compare(baseline, nullToZero);
    expect(nullToZeroDiffs.length).toBeGreaterThan(0);
    expect(
      nullToZeroDiffs.some((diff) =>
        diff.includes("inputs.recordedFxRates.<currency>"),
      ),
    ).toBe(true);
    expect(
      nullToZeroDiffs.some((diff) =>
        diff.includes("portfolios.<scope>.<currency>.holdings[0].price"),
      ),
    ).toBe(true);

    const zeroRate = structuredClone(baseline);
    zeroRate.inputs.recordedFxRates.CHF = 0;
    expect(() => compare(baseline, zeroRate)).toThrow(/invalid parity snapshot/i);

    // 2. Swapped timestamp-tie trade IDs must fail
    const swappedTies = structuredClone(baseline);
    swappedTies.orderedTransactionIds = [
      ...baseline.orderedTransactionIds,
    ].reverse();
    const swappedDiffs = compare(baseline, swappedTies);
    expect(swappedDiffs.length).toBeGreaterThan(0);
    expect(
      swappedDiffs.some((diff) => diff.includes("orderedTransactionIds[0]")),
    ).toBe(true);

    // 3. A 0.01 change in reported tax cents must fail
    const changedTaxCents = structuredClone(baseline);
    changedTaxCents.taxReports["2025"].totals.taxOwedBrl = 37.58;
    const taxCentDiffs = compare(baseline, changedTaxCents);
    expect(taxCentDiffs.length).toBeGreaterThan(0);
    expect(
      taxCentDiffs.some((diff) =>
        diff.includes("taxReports.<year>.totals.taxOwedBrl"),
      ),
    ).toBe(true);
  });

  it("normalizes JSON key order while keeping self-comparison at zero differences", () => {
    const baseline: PortfolioSnapshot = buildSampleSnapshot();
    const reorderedKeys = structuredClone(baseline);
    reorderedKeys.rawTransactions[0].fxSnapshots = {
      "USD/BRL": { sell: 5.6616, buy: 5.661, source: "PTAX" },
    };

    expect(compare(baseline, baseline)).toEqual([]);
    expect(compare(baseline, reorderedKeys)).toEqual([]);
  });

  it("flags any raw persisted or calculated float discrepancy without leaking values", () => {
    const baseline: PortfolioSnapshot = buildSampleSnapshot();
    const floatDrift = structuredClone(baseline);
    floatDrift.rawTransactions[0].quantity = 6.0000001;

    const diffs = compare(baseline, floatDrift);
    expect(diffs).toEqual(["rawTransactions[0].quantity"]);
  });

  it("rejects invalid snapshots and non-finite numbers before comparison", () => {
    expect(() =>
      compare({} as unknown as PortfolioSnapshot, {} as unknown as PortfolioSnapshot),
    ).toThrow(/invalid parity snapshot/i);

    const unsupported = {
      ...buildSampleSnapshot(),
      schemaVersion: 2,
    } as unknown as PortfolioSnapshot;
    expect(() => compare(unsupported, unsupported)).toThrow(
      /invalid parity snapshot/i,
    );

    const withNaN = buildSampleSnapshot();
    withNaN.rawTransactions[0].quantity = Number.NaN;
    expect(() => compare(withNaN, withNaN)).toThrow(/non-finite|invalid/i);

    const withInfinity = buildSampleSnapshot();
    withInfinity.taxReports["2025"].totals.taxOwedBrl = Number.POSITIVE_INFINITY;
    expect(() => compare(withInfinity, withInfinity)).toThrow(
      /non-finite|invalid/i,
    );
  });

  it("returns differing paths without exposing sensitive strings or values", () => {
    const before = buildSampleSnapshot();
    const after = structuredClone(before);
    before.transactionExport.csv = "header\nPRIVATE_CSV_CONTENT_12345";
    after.transactionExport.csv = "header\nOTHER_CSV_CONTENT_67890";
    before.accounts[0].name = "PRIVATE_BROKER_ALPHA";
    after.accounts[0].name = "PRIVATE_BROKER_BETA";

    const diffs = compare(before, after);
    expect(diffs).toEqual(["accounts[0].name", "transactionExport.csv"]);
    expect(diffs.join("\n")).not.toContain("PRIVATE_CSV_CONTENT_12345");
    expect(diffs.join("\n")).not.toContain("PRIVATE_BROKER_ALPHA");
  });

  it("rejects removal of populated results or a single required scope, currency, or year on self-comparison", async () => {
    wireSyntheticDataMocks();
    const populated = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
      currencies: [...SYNTHETIC_CURRENCIES],
      missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
      recordedFxRates: SYNTHETIC_FX_RATES,
    });

    // Removing all portfolio, tax, and agent results from a populated snapshot must fail self-comparison
    const emptiedResults = structuredClone(populated);
    emptiedResults.portfolios = {};
    emptiedResults.taxReports = {};
    emptiedResults.agent = { portfolios: {}, transactions: {}, taxReports: {} };
    expect(() => compare(emptiedResults, emptiedResults)).toThrow(
      /invalid parity snapshot/i,
    );

    // Removing a single required portfolio account scope
    const missingAccountScope = structuredClone(populated);
    delete missingAccountScope.portfolios["account:acc-usd-broker"];
    expect(() => compare(missingAccountScope, missingAccountScope)).toThrow(
      /invalid parity snapshot/i,
    );

    // Removing a single required portfolio accountCurrency scope
    const missingAccountCurrencyScope = structuredClone(populated);
    delete missingAccountCurrencyScope.portfolios["accountCurrency:USD"];
    expect(() =>
      compare(missingAccountCurrencyScope, missingAccountCurrencyScope),
    ).toThrow(/invalid parity snapshot/i);

    // Removing aggregate scope
    const missingAggregateScope = structuredClone(populated);
    delete missingAggregateScope.portfolios.aggregate;
    expect(() => compare(missingAggregateScope, missingAggregateScope)).toThrow(
      /invalid parity snapshot/i,
    );

    // Removing a single required configured currency or missing-rate currency
    const missingConfiguredCurrency = structuredClone(populated);
    delete missingConfiguredCurrency.portfolios.aggregate.BRL;
    expect(() =>
      compare(missingConfiguredCurrency, missingConfiguredCurrency),
    ).toThrow(/invalid parity snapshot/i);

    const missingFallbackCurrency = structuredClone(populated);
    delete missingFallbackCurrency.portfolios.aggregate[
      SYNTHETIC_MISSING_RATE_CURRENCY
    ];
    expect(() =>
      compare(missingFallbackCurrency, missingFallbackCurrency),
    ).toThrow(/invalid parity snapshot/i);

    // Removing a single required tax year
    const missingTaxYear = structuredClone(populated);
    delete missingTaxYear.taxReports["2026"];
    expect(() => compare(missingTaxYear, missingTaxYear)).toThrow(
      /invalid parity snapshot/i,
    );

    // Removing a single required agent scope, currency, or tax year
    const missingAgentScope = structuredClone(populated);
    delete missingAgentScope.agent.portfolios["account:acc-usd-broker"];
    expect(() => compare(missingAgentScope, missingAgentScope)).toThrow(
      /invalid parity snapshot/i,
    );

    const missingAgentCurrency = structuredClone(populated);
    delete missingAgentCurrency.agent.portfolios.aggregate.BRL;
    expect(() => compare(missingAgentCurrency, missingAgentCurrency)).toThrow(
      /invalid parity snapshot/i,
    );

    const missingAgentTxScope = structuredClone(populated);
    delete missingAgentTxScope.agent.transactions["account:acc-usd-broker"];
    expect(() => compare(missingAgentTxScope, missingAgentTxScope)).toThrow(
      /invalid parity snapshot/i,
    );

    const missingAgentTaxYear = structuredClone(populated);
    delete missingAgentTaxYear.agent.taxReports["2026"];
    expect(() => compare(missingAgentTaxYear, missingAgentTaxYear)).toThrow(
      /invalid parity snapshot/i,
    );
  });

  it("rejects malformed asOf timestamps and nonpositive FX/PTAX rates on self-comparison", () => {
    for (const badAsOf of [
      "1",
      "2026",
      "2026-01-15",
      "2026-02-30T00:00:00.000Z",
      "not-a-timestamp",
    ]) {
      const bad = structuredClone(buildSampleSnapshot());
      bad.asOf = badAsOf;
      expect(() => compare(bad, bad)).toThrow(/invalid parity snapshot/i);
    }

    for (const badRate of [0, -1, -5.5]) {
      const badRecorded = structuredClone(buildSampleSnapshot());
      badRecorded.inputs.recordedFxRates.BRL = badRate;
      expect(() => compare(badRecorded, badRecorded)).toThrow(
        /invalid parity snapshot/i,
      );

      const badRawFx = structuredClone(buildSampleSnapshot());
      badRawFx.rawFxRates[0].sellRate = badRate;
      expect(() => compare(badRawFx, badRawFx)).toThrow(
        /invalid parity snapshot/i,
      );

      const badSnapshotFx = structuredClone(buildSampleSnapshot());
      badSnapshotFx.rawTransactions[0].fxSnapshots!["USD/BRL"].buy = badRate;
      expect(() => compare(badSnapshotFx, badSnapshotFx)).toThrow(
        /invalid parity snapshot/i,
      );
    }
  });

  it("accepts a valid empty portfolio capture on self-comparison", async () => {
    vi.mocked(fetchUsdRate).mockImplementation((currency) =>
      resolveParityFxRate(currency),
    );
    vi.mocked(findAccounts).mockResolvedValue([]);
    vi.mocked(findAccountById).mockResolvedValue(null);
    vi.mocked(findTransactions).mockResolvedValue([]);
    vi.mocked(findPrices).mockResolvedValue(new Map());
    vi.mocked(findAllPriceHistory).mockResolvedValue([]);
    vi.mocked(findSymbolNames).mockResolvedValue(new Map());
    vi.mocked(findRefundableSymbols).mockResolvedValue(new Set());
    vi.mocked(loadPtaxRates).mockResolvedValue(new FxRateTable([]));
    vi.mocked(findAllFxRates).mockResolvedValue([]);

    const emptySnapshot = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
      currencies: [...SYNTHETIC_CURRENCIES],
      missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
      recordedFxRates: { USD: 1, BRL: 5.5, ZZZ: null },
    });

    expect(emptySnapshot.accounts).toEqual([]);
    expect(emptySnapshot.rawTransactions).toEqual([]);
    expect(Object.keys(emptySnapshot.portfolios)).toEqual(["aggregate"]);
    expect(Object.keys(emptySnapshot.portfolios.aggregate).sort()).toEqual([
      "BRL",
      "USD",
      "ZZZ",
    ]);
    expect(Object.keys(emptySnapshot.taxReports).sort()).toEqual([
      "2025",
      "2026",
    ]);
    expect(compare(emptySnapshot, emptySnapshot)).toEqual([]);
  });

  it("sanitizes unexpected keys and dynamic paths containing private sentinels in validation errors", () => {
    const sentinel = "PRIVATE_KEY_SENTINEL_86420";

    const withTopLevelExtra = {
      ...buildSampleSnapshot(),
      [sentinel]: "secret-value",
    } as unknown as PortfolioSnapshot;
    try {
      compare(withTopLevelExtra, withTopLevelExtra);
      expect.unreachable("expected validation error");
    } catch (error) {
      expect(String(error)).toMatch(/invalid parity snapshot/i);
      expect(String(error)).not.toContain(sentinel);
    }

    const withDynamicFxKey = structuredClone(buildSampleSnapshot());
    withDynamicFxKey.inputs.recordedFxRates[sentinel] = -2.5;
    try {
      compare(withDynamicFxKey, withDynamicFxKey);
      expect.unreachable("expected validation error");
    } catch (error) {
      expect(String(error)).toMatch(/invalid parity snapshot/i);
      expect(String(error)).not.toContain(sentinel);
    }

    const withUnexpectedScope = structuredClone(buildSampleSnapshot());
    withUnexpectedScope.portfolios[sentinel] = structuredClone(
      withUnexpectedScope.portfolios.aggregate,
    );
    try {
      compare(withUnexpectedScope, withUnexpectedScope);
      expect.unreachable("expected validation error");
    } catch (error) {
      expect(String(error)).toMatch(/invalid parity snapshot/i);
      expect(String(error)).not.toContain(sentinel);
    }

    const withSentinelNaN = {
      ...buildSampleSnapshot(),
      [sentinel]: Number.NaN,
    } as unknown as PortfolioSnapshot;
    try {
      compare(withSentinelNaN, withSentinelNaN);
      expect.unreachable("expected non-finite error");
    } catch (error) {
      expect(String(error)).toMatch(/non-finite/i);
      expect(String(error)).not.toContain(sentinel);
    }
  });

  it("sanitizes dynamic diff keys including nested arbitrary keys with punctuation", () => {
    const before = buildSampleSnapshot();
    const afterFx = structuredClone(before);
    afterFx.inputs.recordedFxRates.SECRET = 3;

    const fxDiffs = compare(before, afterFx);
    expect(fxDiffs).toEqual(["inputs.recordedFxRates.<currency>"]);
    expect(fxDiffs.join("\n")).not.toContain("SECRET");

    const secretFxKey = 'SECRET_FX.KEY[0]"a/b:c';
    const secretPairKey = 'SECRET_PAIR/BRL.1[0]"q"';
    const secretAccountId = 'SECRET_ACC.1[0]"x"';
    const secretAccountScope = `account:${secretAccountId}`;
    const secretCurrency = "SECRET_CUR.1/2";
    const secretSymbol = 'SECRET_SYM.A[0]"y"';

    const nestedBefore = buildSampleSnapshot();
    nestedBefore.inputs.configuredCurrencies = ["USD", secretCurrency];
    nestedBefore.inputs.accountIds = [secretAccountId];
    nestedBefore.inputs.recordedFxRates[secretCurrency] = 2.5;
    nestedBefore.accounts[0].id = secretAccountId;
    for (const tx of nestedBefore.rawTransactions) {
      tx.accountId = secretAccountId;
    }
    nestedBefore.rawTransactions[0].fxSnapshots = {
      [secretPairKey]: { source: "PTAX", buy: 5.1, sell: 5.2 },
    };
    const baseView = structuredClone(nestedBefore.portfolios.aggregate.USD);
    const makeScopedViews = () => ({
      USD: structuredClone(baseView),
      [secretCurrency]: {
        ...structuredClone(baseView),
        requestedCurrency: secretCurrency,
        currency: secretCurrency,
        prices: {
          [secretSymbol]: [
            { date: "2025-05-19", close: 51.25, currency: "USD" },
          ],
        },
      },
      ZZZ: structuredClone(nestedBefore.portfolios.aggregate.ZZZ),
    });
    nestedBefore.portfolios = {
      aggregate: makeScopedViews(),
      "accountCurrency:USD": makeScopedViews(),
      [secretAccountScope]: makeScopedViews(),
    };
    const baseAgentPortfolio = structuredClone(
      nestedBefore.agent.portfolios.aggregate.USD,
    ) as Record<string, unknown>;
    const makeAgentViews = () => ({
      USD: structuredClone(baseAgentPortfolio),
      [secretCurrency]: {
        ...structuredClone(baseAgentPortfolio),
        currency: secretCurrency,
      },
    });
    nestedBefore.agent.portfolios = {
      aggregate: makeAgentViews(),
      [secretAccountScope]: makeAgentViews(),
    };
    const baseAgentTx = structuredClone(nestedBefore.agent.transactions.aggregate);
    nestedBefore.agent.transactions = {
      aggregate: structuredClone(baseAgentTx),
      [secretAccountScope]: structuredClone(baseAgentTx),
    };

    const nestedAfter = structuredClone(nestedBefore);
    nestedAfter.inputs.recordedFxRates[secretFxKey] = 3;
    nestedAfter.rawTransactions[0].fxSnapshots![secretPairKey].sell = 5.99;
    nestedAfter.portfolios[secretAccountScope][secretCurrency].prices[
      secretSymbol
    ][0].close = 88.5;
    nestedAfter.portfolios[secretAccountScope][secretCurrency].prices[
      secretSymbol
    ].push({ date: "2025-05-20", close: 89.0, currency: "USD" });
    (
      nestedAfter.agent.portfolios[secretAccountScope][secretCurrency] as {
        totals: { value: number };
      }
    ).totals.value = 42.25;
    (
      nestedAfter.agent.transactions[secretAccountScope] as {
        transactions: { total: number }[];
      }
    ).transactions[0].total = 777.0;

    const nestedDiffs = compare(nestedBefore, nestedAfter);
    const joined = nestedDiffs.join("\n");
    for (const sentinel of [
      "SECRET_FX",
      "SECRET_PAIR",
      "SECRET_ACC",
      "SECRET_CUR",
      "SECRET_SYM",
    ]) {
      expect(joined).not.toContain(sentinel);
    }

    expect(nestedDiffs).toContain("inputs.recordedFxRates.<currency>");
    expect(nestedDiffs).toContain("rawTransactions[0].fxSnapshots.<pair>.sell");
    expect(nestedDiffs).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>[0].close",
    );
    expect(nestedDiffs).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>.length",
    );
    expect(nestedDiffs).toContain(
      "agent.portfolios.<scope>.<currency>.totals.value",
    );
    expect(nestedDiffs).toContain(
      "agent.transactions.<scope>.transactions[0].total",
    );
  });
});

describe("parity capture harness", () => {
  it("captures all services, accounts, currencies, settlement years, missing rates and ties deterministically", async () => {
    wireSyntheticDataMocks();

    const options = {
      currencies: [...SYNTHETIC_CURRENCIES],
      missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
      recordedFxRates: SYNTHETIC_FX_RATES,
    };

    const first = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, options);
    const second = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, options);

    // Self-comparison must yield zero differences
    expect(compare(first, second)).toEqual([]);

    // Fixed clock, schema version and inputs
    expect(first.schemaVersion).toBe(1);
    expect(first.asOf).toBe(SYNTHETIC_AS_OF.toISOString());
    expect(first.inputs.configuredCurrencies).toEqual(["USD", "BRL"]);
    expect(first.inputs.missingRateCurrency).toBe("ZZZ");
    expect(first.inputs.taxYears).toEqual([2024, 2025, 2026]);
    expect(first.inputs.recordedFxRates.CHF).toBeNull();
    expect(first.inputs.recordedFxRates.ZZZ).toBeNull();

    // Scopes include aggregate, every account, and every account currency
    expect(Object.keys(first.portfolios)).toContain("aggregate");
    for (const account of SYNTHETIC_ACCOUNTS) {
      expect(Object.keys(first.portfolios)).toContain(`account:${account.id}`);
      expect(Object.keys(first.portfolios)).toContain(
        `accountCurrency:${account.currency}`,
      );
    }

    // Missing display currency falls back to USD with a visible warning
    const missingCurrencyView = first.portfolios.aggregate.ZZZ;
    expect(missingCurrencyView.requestedCurrency).toBe("ZZZ");
    expect(missingCurrencyView.currency).toBe("USD");
    expect(
      missingCurrencyView.warnings.some((w) =>
        w.includes("ZZZ exchange rate is unavailable"),
      ),
    ).toBe(true);

    // Missing account FX currency (CHF / NOFX) is excluded and warned, never converted 1:1
    const usdAggregate = first.portfolios.aggregate.USD;
    expect(
      usdAggregate.warnings.some((w) => w.includes("No exchange rate for CHF")),
    ).toBe(true);
    expect(usdAggregate.holdings.some((h) => h.symbol === "NOFX")).toBe(false);

    // Missing quote (UNPR) keeps null price/value/pnl and surfaces warning
    const unpricedHolding = usdAggregate.holdings.find(
      (h) => h.symbol === "UNPR",
    );
    expect(unpricedHolding).toBeDefined();
    expect(unpricedHolding?.price).toBeNull();
    expect(unpricedHolding?.value).toBeNull();
    expect(unpricedHolding?.pnl).toBeNull();
    expect(
      usdAggregate.warnings.some((w) => w.includes("No price yet for UNPR")),
    ).toBe(true);

    // Chart and contribution chart are captured
    expect(usdAggregate.chart.length).toBeGreaterThan(0);
    expect(usdAggregate.contributionChart.length).toBeGreaterThan(0);

    // Same-day covering purchase is reordered before the earlier-recorded sale
    const buyIndex = first.ledgerOrderTransactionIds.indexOf(
      "tx-05-acme-sameday-buy",
    );
    const sellIndex = first.ledgerOrderTransactionIds.indexOf(
      "tx-04-acme-sameday-sell",
    );
    expect(buyIndex).toBeGreaterThanOrEqual(0);
    expect(buyIndex).toBeLessThan(sellIndex);

    // Timestamp ties are captured and same-type ties flagged as ambiguous
    expect(first.timestampTies.length).toBeGreaterThanOrEqual(2);
    expect(
      first.timestampTies.some(
        (tie) =>
          tie.scope === "symbol" &&
          tie.observedIds.includes("tx-12-tie-same-type-a") &&
          tie.observedIds.includes("tx-13-tie-same-type-b") &&
          tie.ambiguous,
      ),
    ).toBe(true);

    // Nullable bond fields preserved verbatim (non-null and null)
    const bondWithRate = first.rawTransactions.find(
      (tx) => tx.id === "tx-08-bond-with-rate",
    );
    const bondNullRate = first.rawTransactions.find(
      (tx) => tx.id === "tx-09-bond-null-rate",
    );
    expect(bondWithRate?.purchaseRate).toBe(6.15);
    expect(bondNullRate?.purchaseRate).toBeNull();
    expect(bondNullRate?.notes).toBeNull();

    // Tax reports include 2025 and following settlement year 2026
    const tax2025 = first.taxReports["2025"];
    const tax2026 = first.taxReports["2026"];
    expect(tax2025.uncoveredSales).toEqual([]);
    expect(tax2025.missingRates.map((m) => m.symbol)).toContain("NOFX");
    // Refundable withholding (TBIL) gets 0 credit in Brazil
    const tbilResult = tax2025.assetResults.find((r) => r.symbol === "TBIL");
    expect(tbilResult?.isWithholdingRefundable).toBe(true);
    expect(tbilResult?.foreignTaxCreditBrl).toBe(0);
    // December 2025 sales settle in January 2026, so they appear in 2026 capitalGains, not 2025
    expect(
      tax2025.capitalGains.some(
        (g) => g.symbol === "ACME" && g.date === "2025-12-31",
      ),
    ).toBe(false);
    expect(
      tax2026.capitalGains.some(
        (g) =>
          g.symbol === "ACME" &&
          g.date === "2025-12-31" &&
          g.settlementDate === "2026-01-02",
      ),
    ).toBe(true);
    expect(
      tax2026.capitalGains.some(
        (g) =>
          g.symbol === "EURO.L" &&
          g.date === "2025-12-30" &&
          g.settlementDate === "2026-01-02",
      ),
    ).toBe(true);
    // Year-end December dividend flagged
    expect(
      tax2025.yearEndTransactions.some(
        (tx) => tx.symbol === "GLOB" && tx.date === "2025-12-19",
      ),
    ).toBe(true);

    // Agent outputs and CSV export are populated
    expect(first.agent.portfolios.aggregate.USD).toBeTruthy();
    expect(first.agent.transactions.aggregate).toBeTruthy();
    expect(first.agent.taxReports["2025"]).toBeTruthy();
    expect(first.agent.taxReports["2026"]).toBeTruthy();
    expect(first.transactionExport.csv.split("\n")).toHaveLength(
      SYNTHETIC_TRANSACTIONS.length + 1,
    );
  });

  it("detects unstable timestamp tie ordering across repeated reads", async () => {
    let captureRun = 0;
    let flipTies = false;
    wireSyntheticDataMocks(() => {
      const rows = buildSyntheticTransactionRows();
      if (flipTies) {
        // Simulate an unstable DB scan reversing the same-type tie on a subsequent read
        const idxA = rows.findIndex((r) => r.id === "tx-12-tie-same-type-a");
        const idxB = rows.findIndex((r) => r.id === "tx-13-tie-same-type-b");
        [rows[idxA], rows[idxB]] = [rows[idxB], rows[idxA]];
      }
      return rows;
    });
    const baseFindAccounts = vi.mocked(findAccounts).getMockImplementation()!;
    vi.mocked(findAccounts).mockImplementation(
      ((userId: string) => {
        // Top-level capture calls findAccounts before getAgentPortfolio; flip on the second capture run.
        captureRun += 1;
        if (
          captureRun >
          1 + SYNTHETIC_ACCOUNTS.length * SYNTHETIC_CURRENCIES.length
        ) {
          flipTies = true;
        }
        return baseFindAccounts(userId);
      }) as unknown as typeof findAccounts,
    );

    const result = await verifyRepeatedReadStability(
      SYNTHETIC_USER_ID,
      SYNTHETIC_AS_OF,
      {
        currencies: [...SYNTHETIC_CURRENCIES],
        missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
        recordedFxRates: SYNTHETIC_FX_RATES,
      },
      2,
    );

    expect(result.stable).toBe(false);
    expect(result.diffsByRun[0].length).toBeGreaterThan(0);
    expect(
      result.diffsByRun[0].some((d) => d.includes("orderedTransactionIds")),
    ).toBe(true);
  });

  it("sanitizes dynamic keys including punctuation in repeated-read instability diffs", async () => {
    const secretAccountId = 'SECRET_ACC.1[0]"x"';
    const secretCurrency = "SECRET_CUR.1/2";
    const secretSymbol = 'SECRET_SYM.A[0]"y"';
    const secretPairKey = 'SECRET_PAIR/BRL.1[0]"q"';

    let topLevelReads = 0;
    const makeTxRows = (secondRun: boolean): TransactionRow[] => [
      {
        id: "tx-sentinel-1",
        accountId: secretAccountId,
        type: "BUY",
        symbol: secretSymbol,
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2025-05-20T00:00:00.000Z"),
        quantity: 2,
        unitPrice: 50,
        fee: 0,
        purchaseRate: null,
        nraTax: null,
        notes: null,
        fxSnapshots: {
          [secretPairKey]: {
            source: "PTAX",
            buy: secondRun ? 5.99 : 5.1,
            sell: 5.2,
          },
        },
        reinvestDividends: false,
        isDrip: false,
        createdAt: new Date("2025-05-20T09:00:00.000Z"),
        updatedAt: new Date("2025-05-20T09:00:00.000Z"),
        account: {
          id: secretAccountId,
          name: "Synthetic Account",
          currency: "USD",
        },
      },
    ];

    vi.mocked(fetchUsdRate).mockImplementation((currency) =>
      resolveParityFxRate(currency),
    );
    vi.mocked(findAccounts).mockImplementation(
      ((userId: string) => {
        if (userId !== SYNTHETIC_USER_ID) return Promise.resolve([]);
        return Promise.resolve([
          {
            id: secretAccountId,
            name: "Synthetic Account",
            currency: "USD",
            website: null,
            createdAt: new Date("2024-01-01T00:00:00.000Z"),
            updatedAt: new Date("2024-01-01T00:00:00.000Z"),
            userId: SYNTHETIC_USER_ID,
            _count: { transactions: 1 },
          },
        ]);
      }) as unknown as typeof findAccounts,
    );
    vi.mocked(findAccountById).mockImplementation(
      ((id: string, userId: string) => {
        if (userId !== SYNTHETIC_USER_ID || id !== secretAccountId) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          id: secretAccountId,
          name: "Synthetic Account",
          currency: "USD",
          website: null,
          createdAt: new Date("2024-01-01T00:00:00.000Z"),
          updatedAt: new Date("2024-01-01T00:00:00.000Z"),
          userId: SYNTHETIC_USER_ID,
        });
      }) as unknown as typeof findAccountById,
    );
    vi.mocked(findTransactions).mockImplementation(async (userId, filter) => {
      if (userId !== SYNTHETIC_USER_ID) return [];
      if (!filter) {
        topLevelReads += 1;
      }
      const secondRun = topLevelReads >= 2;
      return makeTxRows(secondRun);
    });
    vi.mocked(findPrices).mockImplementation(async () => {
      const secondRun = topLevelReads >= 2;
      return new Map([
        [
          secretSymbol,
          [
            {
              symbol: secretSymbol,
              date: new Date("2025-05-19T00:00:00.000Z"),
              close: secondRun ? 99.75 : 51.25,
              currency: "USD",
            },
          ],
        ],
      ]);
    });
    vi.mocked(findAllPriceHistory).mockImplementation(async () => [
      {
        symbol: secretSymbol,
        instrumentProvider: "YAHOO",
        date: new Date("2025-05-19T00:00:00.000Z"),
        close: topLevelReads >= 2 ? 99.75 : 51.25,
        currency: "USD",
        dividendAdjusted: false,
      },
    ]);
    vi.mocked(findSymbolNames).mockResolvedValue(new Map());
    vi.mocked(findRefundableSymbols).mockResolvedValue(new Set());
    vi.mocked(loadPtaxRates).mockResolvedValue(
      new FxRateTable([
        {
          date: new Date("2025-05-20T00:00:00.000Z"),
          currency: "USD",
          buyRate: 5.1,
          sellRate: 5.2,
        },
      ]),
    );
    vi.mocked(findAllFxRates).mockResolvedValue([
      {
        date: new Date("2025-05-20T00:00:00.000Z"),
        currency: "USD",
        source: "PTAX",
        buyRate: 5.1,
        sellRate: 5.2,
      },
    ]);

    const result = await verifyRepeatedReadStability(
      SYNTHETIC_USER_ID,
      SYNTHETIC_AS_OF,
      {
        currencies: ["USD", secretCurrency],
        missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
        recordedFxRates: { USD: 1, [secretCurrency]: 2.5, ZZZ: null },
      },
      2,
    );

    expect(result.stable).toBe(false);
    const diffs = result.diffsByRun[0];
    const joined = diffs.join("\n");
    for (const sentinel of [
      "SECRET_ACC",
      "SECRET_CUR",
      "SECRET_SYM",
      "SECRET_PAIR",
    ]) {
      expect(joined).not.toContain(sentinel);
    }
    expect(diffs).toContain("rawTransactions[0].fxSnapshots.<pair>.buy");
    expect(diffs).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>[0].close",
    );
  });

  it("captures deterministic complete raw price and PTAX histories and catches unused row mutations", async () => {
    const unusedPrice = {
      id: "ph-unused-1",
      symbol: "ARCHIVED",
      instrumentProvider: "YAHOO" as const,
      date: new Date("2024-01-05T00:00:00.000Z"),
      close: 42.125,
      currency: "USD",
      dividendAdjusted: false,
    };
    const unusedPtax = {
      id: "fx-unused-gbp-2024-01-05",
      date: new Date("2024-01-05T00:00:00.000Z"),
      currency: "GBP",
      source: "PTAX",
      buyRate: 6.2101,
      sellRate: 6.2115,
    };

    const basePrices = [...SYNTHETIC_PRICES, unusedPrice];
    const basePtax = [...SYNTHETIC_PTAX_RATES, unusedPtax];
    const options = {
      currencies: [...SYNTHETIC_CURRENCIES],
      missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
      recordedFxRates: SYNTHETIC_FX_RATES,
    };

    // Baseline with shuffled DB order to prove deterministic sorting
    wireSyntheticDataMocks(buildSyntheticTransactionRows, {
      prices: [...basePrices].reverse(),
      ptaxRates: [...basePtax].reverse(),
    });
    const baseline = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, options);

    // Same data in original order must match with 0 differences
    wireSyntheticDataMocks(buildSyntheticTransactionRows, {
      prices: basePrices,
      ptaxRates: basePtax,
    });
    const sameOrdered = await capture(
      SYNTHETIC_USER_ID,
      SYNTHETIC_AS_OF,
      options,
    );
    expect(compare(baseline, sameOrdered)).toEqual([]);

    // Mutate only the unused historical price (never selected by loadPortfolio)
    wireSyntheticDataMocks(buildSyntheticTransactionRows, {
      prices: basePrices.map((row) =>
        row.id === unusedPrice.id ? { ...row, close: 42.135 } : row,
      ),
      ptaxRates: basePtax,
    });
    const mutatedUnusedPrice = await capture(
      SYNTHETIC_USER_ID,
      SYNTHETIC_AS_OF,
      options,
    );
    const priceDiffs = compare(baseline, mutatedUnusedPrice);
    expect(priceDiffs.length).toBeGreaterThan(0);
    expect(
      priceDiffs.some((d) => /^rawPriceHistory\[\d+\]\.close$/.test(d)),
    ).toBe(true);

    // Mutate only the unused historical PTAX rate (never selected by getTaxReport)
    wireSyntheticDataMocks(buildSyntheticTransactionRows, {
      prices: basePrices,
      ptaxRates: basePtax.map((row) =>
        row.id === unusedPtax.id ? { ...row, sellRate: 6.2215 } : row,
      ),
    });
    const mutatedUnusedRate = await capture(
      SYNTHETIC_USER_ID,
      SYNTHETIC_AS_OF,
      options,
    );
    const rateDiffs = compare(baseline, mutatedUnusedRate);
    expect(rateDiffs.length).toBeGreaterThan(0);
    expect(
      rateDiffs.some((d) => /^rawFxRates\[\d+\]\.sellRate$/.test(d)),
    ).toBe(true);
  });

  it("rejects zero, negative, and non-finite FX rates and non-finite snapshot numbers", async () => {
    wireSyntheticDataMocks();

    for (const badRate of [0, -5.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
          currencies: [...SYNTHETIC_CURRENCIES],
          missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
          recordedFxRates: { ...SYNTHETIC_FX_RATES, BRL: badRate },
        }),
      ).rejects.toThrow(/fx rate/i);

      await expect(
        capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
          currencies: [...SYNTHETIC_CURRENCIES],
          missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
          recordedFxRates: { USD: 1, CHF: null, ZZZ: null },
          recordLiveFx: true,
          liveFxFetcher: async () => badRate,
        }),
      ).rejects.toThrow(/live fx rate/i);
    }

    // Non-finite number in persisted data must fail before serialization instead of becoming null
    wireSyntheticDataMocks(buildSyntheticTransactionRows, {
      prices: SYNTHETIC_PRICES.map((row, index) =>
        index === 0 ? { ...row, close: Number.POSITIVE_INFINITY } : row,
      ),
    });
    await expect(
      capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
        currencies: [...SYNTHETIC_CURRENCIES],
        missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
        recordedFxRates: SYNTHETIC_FX_RATES,
      }),
    ).rejects.toThrow(/non-finite/i);
  });
});
