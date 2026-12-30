import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capture,
  createCliParityRuntime,
  resolveParityFxRate,
} from "../../scripts/parity/capture";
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
} from "./fixtures";

const REPO_ROOT = resolve(__dirname, "../..");
const req = createRequire(import.meta.url);

const originalNextCacheEntry = {
  id: req.resolve("next/cache"),
  hadEntry: false,
  entry: undefined as NodeJS.Module | undefined,
};

afterEach(() => {
  if (originalNextCacheEntry.hadEntry && originalNextCacheEntry.entry) {
    req.cache[originalNextCacheEntry.id] = originalNextCacheEntry.entry;
  } else {
    delete req.cache[originalNextCacheEntry.id];
  }
});

describe("parity CLI runtime isolation", () => {
  it(
    "supports offline-then-live runtime loading without polluting shared module caches",
    async () => {
      const nextCacheId = originalNextCacheEntry.id;
      originalNextCacheEntry.hadEntry = Object.prototype.hasOwnProperty.call(
        req.cache,
        nextCacheId,
      );
      originalNextCacheEntry.entry = req.cache[nextCacheId];

      const sentinelNextCache = {
        id: nextCacheId,
        filename: nextCacheId,
        loaded: true,
        exports: { sentinel: "original-next-cache" },
      } as unknown as NodeJS.Module;
      req.cache[nextCacheId] = sentinelNextCache;

      const yahooPath = resolve(REPO_ROOT, "src/integrations/yahoo.ts");
      const yahooWasCached = Object.prototype.hasOwnProperty.call(
        req.cache,
        yahooPath,
      );

      const safePrismaVirtual = {
        "@/data/prisma": { prisma: { $disconnect: async () => {} } },
      };

      const offlineRuntime = await createCliParityRuntime({
        recordLiveFx: false,
        currencies: [...SYNTHETIC_CURRENCIES],
        virtualModules: safePrismaVirtual,
      });
      expect(offlineRuntime.liveFetchUsdRate).toBeUndefined();
      expect(req.cache[nextCacheId]).toBe(sentinelNextCache);
      expect(Object.prototype.hasOwnProperty.call(req.cache, yahooPath)).toBe(
        yahooWasCached,
      );

      // Calling live mode second in the same process must NOT reuse the offline runtime.
      const liveRuntime = await createCliParityRuntime({
        recordLiveFx: true,
        currencies: [...SYNTHETIC_CURRENCIES],
        virtualModules: safePrismaVirtual,
      });
      expect(typeof liveRuntime.liveFetchUsdRate).toBe("function");
      expect(req.cache[nextCacheId]).toBe(sentinelNextCache);
      expect(Object.prototype.hasOwnProperty.call(req.cache, yahooPath)).toBe(
        yahooWasCached,
      );
    },
    15_000,
  );

  it("isolates offline-then-live captures and provider hooks in one process", async () => {
    const accountById = new Map(SYNTHETIC_ACCOUNTS.map((a) => [a.id, a]));
    const txRows = SYNTHETIC_TRANSACTIONS.map((tx) => {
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

    const fakeDataVirtualModules = {
      "@/data/prisma": { prisma: { $disconnect: async () => {} } },
      "@/data/user": { getCurrentUserId: () => SYNTHETIC_USER_ID },
      "@/data/accounts": {
        findAccounts: async () =>
          SYNTHETIC_ACCOUNTS.map((account) => ({
            ...account,
            userId: SYNTHETIC_USER_ID,
            _count: {
              transactions: txRows.filter((tx) => tx.accountId === account.id)
                .length,
            },
          })),
        findAccountById: async (id: string) => {
          const found = SYNTHETIC_ACCOUNTS.find((a) => a.id === id);
          return found ? { ...found, userId: SYNTHETIC_USER_ID } : null;
        },
      },
      "@/data/transactions": {
        findTransactions: async (
          _userId: string,
          filter: {
            accountId?: string;
            accountCurrency?: string;
            symbol?: string;
            until?: Date;
          } = {},
        ) =>
          txRows.filter((tx) => {
            if (filter.accountId && tx.accountId !== filter.accountId)
              return false;
            if (
              filter.accountCurrency &&
              tx.account.currency !== filter.accountCurrency
            )
              return false;
            if (filter.symbol && tx.symbol !== filter.symbol) return false;
            if (filter.until && tx.date > filter.until) return false;
            return true;
          }),
      },
      "@/data/prices": {
        findPrices: async (
          instruments: readonly { symbol: string; instrumentProvider: string }[],
        ) => {
          const wanted = new Set(
            instruments.map((i) => `${i.symbol}|${i.instrumentProvider}`),
          );
          const matching = SYNTHETIC_PRICES.filter((r) =>
            wanted.has(`${r.symbol}|${r.instrumentProvider}`),
          )
            .sort((a, b) => a.date.getTime() - b.date.getTime())
            .map(({ symbol, date, close, currency }) => ({
              symbol,
              date,
              close,
              currency,
            }));
          return Map.groupBy(matching, (r) => r.symbol);
        },
        findAllPriceHistory: async () => [...SYNTHETIC_PRICES],
      },
      "@/data/symbols": {
        findSymbolNames: async (tickers: readonly string[]) => {
          const set = new Set(tickers);
          return new Map(
            SYNTHETIC_SYMBOLS.filter((s) => set.has(s.ticker)).map((s) => [
              s.ticker,
              s.name,
            ]),
          );
        },
        findRefundableSymbols: async () =>
          new Set(
            SYNTHETIC_SYMBOLS.filter((s) => s.withholdingRefundable).map(
              (s) => s.ticker,
            ),
          ),
      },
      "@/data/fx-rates": {
        loadPtaxRates: async (currencies: readonly string[]) => {
          const { FxRateTable } = await import("@/data/fx-rates");
          const set = new Set(currencies);
          return new FxRateTable(
            SYNTHETIC_PTAX_RATES.filter(
              (r) => r.source === "PTAX" && set.has(r.currency),
            ),
          );
        },
        findAllFxRates: async () => [...SYNTHETIC_PTAX_RATES],
      },
    };

    const liveFetcher = vi.fn(async (currency: string) => {
      if (currency === "EUR") return 0.92;
      if (currency === "BRL") return 5.5;
      throw new Error(`No synthetic live rate for ${currency}`);
    });

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    try {
      // 1. Offline capture first: EUR omitted from recordedFxRates must stay null and never call liveFetcher.
      const offlineRuntime = await createCliParityRuntime({
        recordLiveFx: false,
        currencies: [...SYNTHETIC_CURRENCIES],
        virtualModules: fakeDataVirtualModules,
      });
      const offlineSnapshot = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
        currencies: [...SYNTHETIC_CURRENCIES],
        missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
        recordedFxRates: { USD: 1, BRL: 5.5, CHF: null, ZZZ: null },
        recordLiveFx: false,
        runtime: offlineRuntime,
      });
      expect(offlineSnapshot.inputs.recordedFxRates.EUR).toBeNull();
      expect(liveFetcher).not.toHaveBeenCalled();

      // 2. Live-recording capture second in the same process: fetches EUR via liveFetcher while keeping ZZZ missing.
      const liveRuntime = await createCliParityRuntime({
        recordLiveFx: true,
        currencies: [...SYNTHETIC_CURRENCIES],
        liveFxFetcher: liveFetcher,
        virtualModules: fakeDataVirtualModules,
      });
      const liveSnapshot = await capture(SYNTHETIC_USER_ID, SYNTHETIC_AS_OF, {
        currencies: [...SYNTHETIC_CURRENCIES],
        missingRateCurrency: SYNTHETIC_MISSING_RATE_CURRENCY,
        recordedFxRates: { USD: 1, CHF: null, ZZZ: null },
        recordLiveFx: true,
        runtime: liveRuntime,
      });
      expect(liveSnapshot.inputs.recordedFxRates.EUR).toBe(
        SYNTHETIC_FX_RATES.EUR,
      );
      expect(liveSnapshot.inputs.recordedFxRates.BRL).toBe(
        SYNTHETIC_FX_RATES.BRL,
      );
      expect(liveSnapshot.inputs.recordedFxRates.ZZZ).toBeNull();
      expect(liveFetcher).toHaveBeenCalledWith("EUR");

      // 3. After capture finishes, no active FX controller leaks in global state.
      await expect(resolveParityFxRate("BRL")).rejects.toThrow(
        /No active parity FX controller/i,
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
