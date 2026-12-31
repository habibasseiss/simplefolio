import { afterEach, describe, expect, it } from "vitest";
import {
  countBatchChanges,
  D1_MAX_BOUND_PARAMETERS,
  execD1Batch,
  prepareD1Statement,
} from "@/data/batch";
import { setTestDbResolver } from "@/data/db";
import {
  findAllFxRates,
  findPtaxRate,
  findUsdRates,
  saveUsdRates,
  FxRateTable,
  loadPtaxRates,
  savePtaxRates,
  type FxRate,
  type StoredFxRateRow,
} from "@/data/fx-rates";
import {
  findAllPriceHistory,
  findPriceCurrencies,
  findPrices,
  findStoredPriceStates,
  savePrices,
  type StoredPriceRow,
  type StoredPriceState,
} from "@/data/prices";
import type * as FxRatesFacade from "@/data/fx-rates";
import type * as PricesFacade from "@/data/prices";
import { fxRateHistory, priceHistory } from "@/data/schema";
import { addDays } from "@/domain/dates";
import type { Instrument, ProviderId } from "@/domain/instrument";
import type { PricePoint } from "@/domain/portfolio/types";
import { createLocalD1, type LocalD1Handle } from "./setup";
import { defined } from "../../src/domain/required";

type AssertExact<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

type PublicShape<T> = { [K in keyof T]: T[K] };

// Independent, non-circular contract definitions for history repositories.
type ExpectedStoredPriceRow = {
  symbol: string;
  instrumentProvider: ProviderId;
  date: Date;
  close: number;
  currency: string;
  dividendAdjusted: boolean;
};

type ExpectedStoredPriceState = {
  earliestDate: Date;
  latestDate: Date;
  needsReload: boolean;
};

type ExpectedFxRate = {
  buyRate: number;
  sellRate: number;
};

type ExpectedStoredFxRateRow = ExpectedFxRate & {
  date: Date;
  currency: string;
  source: string;
};

type ExpectedFxRateTableShape = {
  has(currency: string, date: Date): boolean;
  find(currency: string, date: Date, lookbackDays?: number): ExpectedFxRate | null;
};

// Compile-time contract checks verifying the switched history facades against
// independent domain-anchored contracts (never circularly comparing a facade to itself).
type ContractChecks = {
  StoredPriceRow: AssertExact<
    PricesFacade.StoredPriceRow,
    ExpectedStoredPriceRow
  >;
  StoredPriceState: AssertExact<
    PricesFacade.StoredPriceState,
    ExpectedStoredPriceState
  >;
  findPrices: AssertExact<
    Awaited<ReturnType<typeof PricesFacade.findPrices>>,
    Map<string, PricePoint[]>
  >;
  findPricesParams: AssertExact<
    Parameters<typeof PricesFacade.findPrices>,
    [readonly Pick<Instrument, "symbol" | "instrumentProvider">[]]
  >;
  findAllPriceHistory: AssertExact<
    Awaited<ReturnType<typeof PricesFacade.findAllPriceHistory>>,
    ExpectedStoredPriceRow[]
  >;
  findAllPriceHistoryParams: AssertExact<
    Parameters<typeof PricesFacade.findAllPriceHistory>,
    []
  >;
  findStoredPriceStates: AssertExact<
    Awaited<ReturnType<typeof PricesFacade.findStoredPriceStates>>,
    Map<string, ExpectedStoredPriceState>
  >;
  findStoredPriceStatesParams: AssertExact<
    Parameters<typeof PricesFacade.findStoredPriceStates>,
    [ProviderId]
  >;
  savePrices: AssertExact<
    Awaited<ReturnType<typeof PricesFacade.savePrices>>,
    number
  >;
  savePricesParams: AssertExact<
    Parameters<typeof PricesFacade.savePrices>,
    [string, ProviderId, readonly PricePoint[], { replaceAll?: boolean }?]
  >;
  FxRate: AssertExact<FxRatesFacade.FxRate, ExpectedFxRate>;
  StoredFxRateRow: AssertExact<
    FxRatesFacade.StoredFxRateRow,
    ExpectedStoredFxRateRow
  >;
  FxRateTablePublicShape: AssertExact<
    PublicShape<FxRatesFacade.FxRateTable>,
    ExpectedFxRateTableShape
  >;
  FxRateTableCtorParams: AssertExact<
    ConstructorParameters<typeof FxRatesFacade.FxRateTable>,
    [Iterable<{ date: Date; currency: string } & ExpectedFxRate>]
  >;
  loadPtaxRatesPublicShape: AssertExact<
    PublicShape<Awaited<ReturnType<typeof FxRatesFacade.loadPtaxRates>>>,
    ExpectedFxRateTableShape
  >;
  loadPtaxRatesParams: AssertExact<
    Parameters<typeof FxRatesFacade.loadPtaxRates>,
    [readonly string[]]
  >;
  findAllFxRates: AssertExact<
    Awaited<ReturnType<typeof FxRatesFacade.findAllFxRates>>,
    ExpectedStoredFxRateRow[]
  >;
  findAllFxRatesParams: AssertExact<
    Parameters<typeof FxRatesFacade.findAllFxRates>,
    []
  >;
  savePtaxRates: AssertExact<
    Awaited<ReturnType<typeof FxRatesFacade.savePtaxRates>>,
    number
  >;
  savePtaxRatesParams: AssertExact<
    Parameters<typeof FxRatesFacade.savePtaxRates>,
    [ReadonlyArray<{ date: Date; currency: string } & ExpectedFxRate>]
  >;
  findPtaxRate: AssertExact<
    Awaited<ReturnType<typeof FxRatesFacade.findPtaxRate>>,
    ExpectedFxRate | null
  >;
  findPtaxRateParams: AssertExact<
    Parameters<typeof FxRatesFacade.findPtaxRate>,
    [string, Date]
  >;
  DirectReexportsMatch: AssertExact<
    [StoredPriceRow, StoredPriceState, FxRate, StoredFxRateRow, PublicShape<FxRateTable>],
    [ExpectedStoredPriceRow, ExpectedStoredPriceState, ExpectedFxRate, ExpectedStoredFxRateRow, ExpectedFxRateTableShape]
  >;
};

type AllTrue<T extends Record<string, true>> = T;
type _VerifyAllContractsPass = AllTrue<ContractChecks>;

// Compile-time self-test: proves a single mismatch inside AllTrue independently fails tsc.
// @ts-expect-error -- single mismatch must fail AllTrue independently
type _RejectSingleMismatch = AllTrue<{
  ok: AssertExact<string, string>;
  bad: AssertExact<string, number>;
}>;
type _UseRejectSingleMismatch = _RejectSingleMismatch;
void (0 as unknown as _UseRejectSingleMismatch);

const _contractChecks: _VerifyAllContractsPass = {
  StoredPriceRow: true,
  StoredPriceState: true,
  findPrices: true,
  findPricesParams: true,
  findAllPriceHistory: true,
  findAllPriceHistoryParams: true,
  findStoredPriceStates: true,
  findStoredPriceStatesParams: true,
  savePrices: true,
  savePricesParams: true,
  FxRate: true,
  StoredFxRateRow: true,
  FxRateTablePublicShape: true,
  FxRateTableCtorParams: true,
  loadPtaxRatesPublicShape: true,
  loadPtaxRatesParams: true,
  findAllFxRates: true,
  findAllFxRatesParams: true,
  savePtaxRates: true,
  savePtaxRatesParams: true,
  findPtaxRate: true,
  findPtaxRateParams: true,
  DirectReexportsMatch: true,
};
void _contractChecks;

const handles: LocalD1Handle[] = [];

async function openLocalD1(
  options: Parameters<typeof createLocalD1>[0] = {},
): Promise<LocalD1Handle> {
  const handle = await createLocalD1(options);
  handles.push(handle);
  return handle;
}

interface RecordedStatement {
  sql: string;
  paramCount: number;
  changedDb: boolean;
  changes: number;
  fromBatch: boolean;
}

interface RecordedBatch {
  statements: Array<{ sql: string; paramCount: number }>;
  failed: boolean;
}

const WRITE_SQL_PATTERN =
  /^\s*(?:insert|update|delete|replace|create|alter|drop|vacuum|reindex|attach|detach|pragma)\b/i;
const MANUAL_TX_PATTERN = /^\s*(?:begin|commit|rollback|savepoint|release)\b/i;

/**
 * Wraps a real D1Database binding to record every statement, batch call,
 * bound parameter count, and D1 change metadata without altering behavior.
 */
function instrumentD1Binding(binding: D1Database) {
  const recorded: RecordedStatement[] = [];
  const batches: RecordedBatch[] = [];
  const statementInfo = new WeakMap<
    D1PreparedStatement,
    { sql: string; paramCount: number }
  >();
  const proxyToRaw = new WeakMap<object, D1PreparedStatement>();

  function trackResult(
    sql: string,
    paramCount: number,
    result: unknown,
    fromBatch: boolean,
  ): void {
    const meta =
      result && typeof result === "object" && "meta" in result
        ? (result as { meta?: { changed_db?: boolean; changes?: number } }).meta
        : undefined;
    recorded.push({
      sql,
      paramCount,
      changedDb: Boolean(meta?.changed_db),
      changes: meta?.changes ?? 0,
      fromBatch,
    });
  }

  function wrapStatement(
    stmt: D1PreparedStatement,
    sql: string,
    paramCount: number,
  ): D1PreparedStatement {
    statementInfo.set(stmt, { sql, paramCount });
    const wrapped = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => {
            const bound = target.bind(...values);
            return wrapStatement(bound, sql, values.length);
          };
        }
        if (
          prop === "all" ||
          prop === "first" ||
          prop === "run" ||
          prop === "raw"
        ) {
          return async (...args: unknown[]) => {
            const method = Reflect.get(target, prop, target) as (
              ...callArgs: unknown[]
            ) => Promise<unknown>;
            const result = await method.apply(target, args);
            trackResult(sql, paramCount, result, false);
            return result;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    proxyToRaw.set(wrapped, stmt);
    return wrapped;
  }

  const spyBinding = new Proxy(binding, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          return wrapStatement(stmt, sql, 0);
        };
      }
      if (prop === "batch") {
        return async <T = unknown>(statements: D1PreparedStatement[]) => {
          const rawStatements = statements.map(
            (stmt) => proxyToRaw.get(stmt) ?? stmt,
          );
          const batchInfo = rawStatements.map(
            (rawStmt) =>
              statementInfo.get(rawStmt) ?? {
                sql: "<unknown>",
                paramCount: 0,
              },
          );
          try {
            const results = await target.batch<T>(rawStatements);
            batches.push({ statements: batchInfo, failed: false });
            batchInfo.forEach((info, index) => {
              trackResult(info.sql, info.paramCount, results[index], true);
            });
            return results;
          } catch (error) {
            batches.push({ statements: batchInfo, failed: true });
            throw error;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    binding: spyBinding,
    recorded,
    batches,
    reset() {
      recorded.length = 0;
      batches.length = 0;
    },
  };
}

function makeDailyPoints(
  startIsoDate: string,
  count: number,
  baseClose: number,
  currency = "USD",
): PricePoint[] {
  const start = new Date(`${startIsoDate}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, index) => ({
    date: addDays(start, index),
    close: Number((baseClose + index * 0.25).toFixed(4)),
    currency,
  }));
}

afterEach(async () => {
  setTestDbResolver(null);
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.dispose();
  }
});

describe("D1 price history and PTAX repositories", () => {
  it("rolled-back replacement retains every old candle", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // Seed an existing series with a legacy dividend-adjusted candle, plus
    // sibling provider and symbol rows that must never be affected.
    const oldSeries = [
      {
        id: "old-aapl-1",
        symbol: "AAPL",
        instrumentProvider: "YAHOO" as const,
        date: new Date("2024-01-05T00:00:00.000Z"),
        close: 181.18,
        currency: "USD",
        dividendAdjusted: true,
      },
      {
        id: "old-aapl-2",
        symbol: "AAPL",
        instrumentProvider: "YAHOO" as const,
        date: new Date("2024-01-12T00:00:00.000Z"),
        close: 185.92,
        currency: "USD",
        dividendAdjusted: false,
      },
      {
        id: "old-aapl-3",
        symbol: "AAPL",
        instrumentProvider: "YAHOO" as const,
        date: new Date("2024-01-19T00:00:00.000Z"),
        close: 191.56,
        currency: "USD",
        dividendAdjusted: false,
      },
    ];
    await handle.db.insert(priceHistory).values([
      ...oldSeries,
      {
        id: "other-provider-aapl",
        symbol: "AAPL",
        instrumentProvider: "TESOURO",
        date: new Date("2024-01-05T00:00:00.000Z"),
        close: 999.99,
        currency: "BRL",
        dividendAdjusted: false,
      },
      {
        id: "other-symbol-msft",
        symbol: "MSFT",
        instrumentProvider: "YAHOO",
        date: new Date("2024-01-05T00:00:00.000Z"),
        close: 367.75,
        currency: "USD",
        dividendAdjusted: false,
      },
    ]);

    // 25 new points span 2 INSERT chunks (14 + 11) after the DELETE.
    // Inject a SQLite constraint failure on row #15 (the first row of chunk 2)
    // so both the DELETE and chunk 1's INSERT execute before the abort.
    const replacementPoints = makeDailyPoints("2025-01-01", 25, 200, "USD");
    const failingTimestamp = replacementPoints[14]?.date.getTime();
    await handle.binding
      .prepare(
        `CREATE TRIGGER fail_second_price_chunk
         BEFORE INSERT ON price_history
         WHEN NEW.symbol = 'AAPL'
           AND NEW.instrument_provider = 'YAHOO'
           AND NEW.date = ${failingTimestamp}
         BEGIN
           SELECT RAISE(ABORT, 'injected constraint failure after delete');
         END`,
      )
      .run();

    spy.reset();
    await expect(
      savePrices("AAPL", "YAHOO", replacementPoints, { replaceAll: true }),
    ).rejects.toThrow(/injected constraint failure after delete/i);

    // Must have submitted DELETE + every chunked INSERT together in one single DB.batch call.
    expect(spy.batches).toHaveLength(1);
    expect(spy.batches[0]?.failed).toBe(true);
    expect(spy.batches[0]?.statements).toHaveLength(3); // 1 DELETE + 2 INSERT chunks (14 + 11)
    expect(spy.batches[0]?.statements[0]?.sql).toMatch(/^\s*delete\s+from\b/i);
    expect(spy.batches[0]?.statements[0]?.paramCount).toBe(2);
    expect(spy.batches[0]?.statements[1]?.sql).toMatch(/^\s*insert\s+into\b/i);
    expect(spy.batches[0]?.statements[1]?.paramCount).toBe(14 * 7);
    expect(spy.batches[0]?.statements[2]?.sql).toMatch(/^\s*insert\s+into\b/i);
    expect(spy.batches[0]?.statements[2]?.paramCount).toBe(11 * 7);
    for (const stmt of defined(spy.batches[0]?.statements)) {
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
      expect(stmt.sql).not.toMatch(MANUAL_TX_PATTERN);
    }

    // Every single old candle (including original IDs and legacy flag) must still be intact.
    const rowsAfterFailure = await handle.db.select().from(priceHistory);
    expect(rowsAfterFailure).toHaveLength(5);
    const aaplYahooAfterFailure = rowsAfterFailure
      .filter((r) => r.symbol === "AAPL" && r.instrumentProvider === "YAHOO")
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    expect(aaplYahooAfterFailure).toEqual(oldSeries);

    const yahooStatesAfterFailure = await findStoredPriceStates("YAHOO");
    expect(yahooStatesAfterFailure.get("AAPL")).toEqual({
      earliestDate: oldSeries[0]?.date,
      latestDate: oldSeries[2]?.date,
      needsReload: true,
    });

    // Drop the trigger and confirm full replacement succeeds cleanly in one batch.
    await handle.binding.prepare("DROP TRIGGER fail_second_price_chunk").run();
    spy.reset();
    const replacedCount = await savePrices("AAPL", "YAHOO", replacementPoints, {
      replaceAll: true,
    });
    expect(replacedCount).toBe(25);
    expect(spy.batches).toHaveLength(1);
    expect(spy.batches[0]?.failed).toBe(false);
    expect(spy.batches[0]?.statements).toHaveLength(3);

    const pricesAfterSuccess = await findPrices([
      { symbol: "AAPL", instrumentProvider: "YAHOO" },
      { symbol: "MSFT", instrumentProvider: "YAHOO" },
    ]);
    expect(pricesAfterSuccess.get("AAPL")).toEqual(replacementPoints);
    expect(pricesAfterSuccess.get("MSFT")).toEqual([
      {
        date: new Date("2024-01-05T00:00:00.000Z"),
        close: 367.75,
        currency: "USD",
      },
    ]);

    // Sibling TESOURO series on the same symbol must be untouched.
    const tesouroPrices = await findPrices([
      { symbol: "AAPL", instrumentProvider: "TESOURO" },
    ]);
    expect(tesouroPrices.get("AAPL")).toEqual([
      {
        date: new Date("2024-01-05T00:00:00.000Z"),
        close: 999.99,
        currency: "BRL",
      },
    ]);

    const statesAfterSuccess = await findStoredPriceStates("YAHOO");
    expect(statesAfterSuccess.get("AAPL")).toEqual({
      earliestDate: replacementPoints[0]?.date,
      latestDate: replacementPoints[24]?.date,
      needsReload: false,
    });
  });

  it("handles incremental upserts, duplicate input dates, empty updates, legacy reload flags and provider separation", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // Empty database reads return empty collections with zero writes.
    expect(await findAllPriceHistory()).toEqual([]);
    expect(await findStoredPriceStates("YAHOO")).toEqual(new Map());
    expect(await findStoredPriceStates("TESOURO")).toEqual(new Map());

    // Seed legacy dividend-adjusted YAHOO candles and a TESOURO series on the same symbol.
    const day1 = new Date("2025-01-06T00:00:00.000Z");
    const day2 = new Date("2025-01-13T00:00:00.000Z");
    const day3 = new Date("2025-01-20T00:00:00.000Z");
    await handle.db.insert(priceHistory).values([
      {
        symbol: "SHARED",
        instrumentProvider: "YAHOO",
        date: day1,
        close: 90,
        currency: "EUR",
        dividendAdjusted: true,
      },
      {
        symbol: "SHARED",
        instrumentProvider: "YAHOO",
        date: day2,
        close: 95,
        currency: "USD",
        dividendAdjusted: false,
      },
      {
        symbol: "SHARED",
        instrumentProvider: "TESOURO",
        date: day1,
        close: 1500.5,
        currency: "BRL",
        dividendAdjusted: false,
      },
    ]);

    // Empty updates must never delete existing data or issue any DB calls.
    spy.reset();
    expect(await savePrices("SHARED", "YAHOO", [])).toBe(0);
    expect(
      await savePrices("SHARED", "YAHOO", [], { replaceAll: true }),
    ).toBe(0);
    expect(spy.recorded).toHaveLength(0);
    expect(spy.batches).toHaveLength(0);

    // Provider-scoped stored price states detect legacy reload flag per provider only.
    expect(await findStoredPriceStates("YAHOO")).toEqual(
      new Map([
        [
          "SHARED",
          { earliestDate: day1, latestDate: day2, needsReload: true },
        ],
      ]),
    );
    expect(await findStoredPriceStates("TESOURO")).toEqual(
      new Map([
        [
          "SHARED",
          { earliestDate: day1, latestDate: day1, needsReload: false },
        ],
      ]),
    );

    // Incremental write with duplicate input dates (last wins), overwriting day1's
    // close, currency and legacy dividendAdjusted flag, while adding 16 new dates
    // (spanning 2 chunks: 14 + 3 = 17 unique dates) and preserving day2 and TESOURO.
    const extraDates = makeDailyPoints("2025-01-20", 16, 110, "USD");
    const incrementalInput: PricePoint[] = [
      { date: day1, close: 91, currency: "EUR" },
      { date: day1, close: 100.25, currency: "USD" }, // duplicate date: last wins
      ...extraDates,
      { date: day3, close: 111.5, currency: "USD" }, // overrides first extraDate
    ];

    spy.reset();
    const written = await savePrices("SHARED", "YAHOO", incrementalInput);
    expect(written).toBe(17); // 1 (day1) + 16 unique extraDates
    expect(spy.batches).toHaveLength(1);
    expect(spy.batches[0]?.statements).toHaveLength(2); // 14 + 3 rows
    for (const stmt of defined(spy.batches[0]?.statements)) {
      expect(stmt.sql).toMatch(
        /on conflict\s*\((?:"price_history"\.)?"symbol",\s*(?:"price_history"\.)?"instrument_provider",\s*(?:"price_history"\.)?"date"\)\s*do update set/i,
      );
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    }

    // Legacy flag was cleared on day1 and day2 was preserved untouched.
    expect(await findStoredPriceStates("YAHOO")).toEqual(
      new Map([
        [
          "SHARED",
          {
            earliestDate: day1,
            latestDate: extraDates[extraDates.length - 1]?.date,
            needsReload: false,
          },
        ],
      ]),
    );

    const yahooSeries = (
      await findPrices([{ symbol: "SHARED", instrumentProvider: "YAHOO" }])
    ).get("SHARED")!;
    expect(yahooSeries).toHaveLength(18); // day1 + day2 + 16 extraDates
    expect(yahooSeries[0]).toEqual({
      date: day1,
      close: 100.25,
      currency: "USD",
    });
    expect(yahooSeries[1]).toEqual({
      date: day2,
      close: 95,
      currency: "USD",
    });
    expect(yahooSeries[2]).toEqual({
      date: day3,
      close: 111.5,
      currency: "USD",
    });

    // TESOURO series on the same symbol is untouched.
    expect(
      (
        await findPrices([{ symbol: "SHARED", instrumentProvider: "TESOURO" }])
      ).get("SHARED"),
    ).toEqual([{ date: day1, close: 1500.5, currency: "BRL" }]);

    // Task 1 raw history export returns deterministic (symbol ASC, instrumentProvider ASC, date ASC).
    const rawHistory = await findAllPriceHistory();
    expect(rawHistory).toHaveLength(19);
    expect(rawHistory[0]).toEqual({
      symbol: "SHARED",
      instrumentProvider: "TESOURO",
      date: day1,
      close: 1500.5,
      currency: "BRL",
      dividendAdjusted: false,
    });
    expect(rawHistory[1]).toEqual({
      symbol: "SHARED",
      instrumentProvider: "YAHOO",
      date: day1,
      close: 100.25,
      currency: "USD",
      dividendAdjusted: false,
    });
    expect(rawHistory[2]?.date.getTime()).toBe(day2.getTime());
    expect(rawHistory[18]?.date.getTime()).toBe(
      extraDates[extraDates.length - 1]?.date.getTime(),
    );
  });

  it("reads bounded price sets across 100+ instruments and preserves chronological ordering after merging chunks", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // Empty read issues zero queries.
    expect(await findPrices([])).toEqual(new Map());
    expect(spy.recorded).toHaveLength(0);

    // Insert 105 YAHOO symbols (inserted out of chronological order) plus 3 TESOURO symbols,
    // including a shared symbol present under both providers with interleaved dates.
    const d1 = new Date("2025-01-01T00:00:00.000Z");
    const d2 = new Date("2025-01-02T00:00:00.000Z");
    const d3 = new Date("2025-01-03T00:00:00.000Z");
    const d4 = new Date("2025-01-04T00:00:00.000Z");

    const yahooSymbols: string[] = [];
    for (let i = 1; i <= 105; i++) {
      const symbol = `SYM${String(i).padStart(3, "0")}`;
      yahooSymbols.push(symbol);
      // Insert newer date before older date to prove SQL/merge sorting restores ascending order.
      await savePrices(symbol, "YAHOO", [
        { date: d3, close: i + 0.3, currency: "USD" },
        { date: d1, close: i + 0.1, currency: "USD" },
      ]);
    }
    await savePrices("SYM001", "TESOURO", [
      { date: d4, close: 1004, currency: "BRL" },
      { date: d2, close: 1002, currency: "BRL" },
    ]);
    await savePrices("BOND_A", "TESOURO", [
      { date: d2, close: 2002, currency: "BRL" },
    ]);

    const queryList = [
      ...yahooSymbols.map((symbol) => ({
        symbol,
        instrumentProvider: "YAHOO" as const,
      })),
      // Duplicate entry should not duplicate points or waste parameter slots.
      { symbol: "SYM001", instrumentProvider: "YAHOO" as const },
      { symbol: "SYM001", instrumentProvider: "TESOURO" as const },
      { symbol: "BOND_A", instrumentProvider: "TESOURO" as const },
      { symbol: "MISSING_SYM", instrumentProvider: "YAHOO" as const },
    ];

    spy.reset();
    const map = await findPrices(queryList);

    // 106 unique YAHOO symbols -> 2 chunks (99 + 7 -> 100 + 8 params); 2 TESOURO symbols -> 1 chunk (3 params).
    expect(spy.recorded).toHaveLength(3);
    for (const stmt of spy.recorded) {
      expect(stmt.sql).not.toMatch(WRITE_SQL_PATTERN);
      expect(stmt.changedDb).toBe(false);
      expect(stmt.changes).toBe(0);
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    }

    expect(map.has("MISSING_SYM")).toBe(false);
    expect(map.size).toBe(106); // 105 YAHOO + BOND_A (SYM001 merges both providers)

    // SYM105 (from chunk 2) is present and sorted oldest-first.
    expect(map.get("SYM105")).toEqual([
      { date: d1, close: 105.1, currency: "USD" },
      { date: d3, close: 105.3, currency: "USD" },
    ]);

    // SYM001 merged across YAHOO and TESOURO chunks must remain strictly chronological!
    expect(map.get("SYM001")).toEqual([
      { date: d1, close: 1.1, currency: "USD" },
      { date: d2, close: 1002, currency: "BRL" },
      { date: d3, close: 1.3, currency: "USD" },
      { date: d4, close: 1004, currency: "BRL" },
    ]);
  });

  it("inserts PTAX rates with targeted conflict ignoring, exact counts, buy/sell fidelity, source isolation and bounded reads", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // Empty inputs do zero DB work, and empty raw export returns [].
    expect(await savePtaxRates([])).toBe(0);
    const emptyTable = await loadPtaxRates([]);
    expect(emptyTable.has("USD", new Date("2025-01-10T00:00:00.000Z"))).toBe(
      false,
    );
    expect(spy.recorded).toHaveLength(0);
    expect(spy.batches).toHaveLength(0);
    expect(await findAllFxRates()).toEqual([]);

    // Seed a non-PTAX rate on the same (date, currency) to verify source isolation.
    const day0 = new Date("2025-01-02T00:00:00.000Z");
    await handle.db.insert(fxRateHistory).values({
      date: day0,
      currency: "USD",
      source: "ECB",
      buyRate: 4.9,
      sellRate: 4.95,
    });

    // Missing PTAX rate returns null even though ECB exists on that date.
    expect(await findPtaxRate("USD", day0)).toBeNull();

    // Insert 20 unique PTAX dates + 1 intra-batch duplicate across the 16-row chunk boundary,
    // including non-midnight timestamps that must normalize to UTC midnight.
    const initialRates = Array.from({ length: 20 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 0, 2 + i, 15, 30, 0)), // non-midnight UTC
      currency: i % 2 === 0 ? "USD" : "EUR",
      buyRate: Number((5.5 + i * 0.01).toFixed(4)),
      sellRate: Number((5.505 + i * 0.01).toFixed(4)),
    }));
    // Duplicate of item 0 (different buy/sell, non-midnight) placed in chunk 2 (>16 rows)
    const inputWithDuplicate = [
      ...initialRates,
      {
        date: new Date(Date.UTC(2025, 0, 2, 23, 59, 59)),
        currency: "USD",
        buyRate: 9.9999,
        sellRate: 9.9999,
      },
    ];

    spy.reset();
    const insertedCount = await savePtaxRates(inputWithDuplicate);
    expect(insertedCount).toBe(20);
    expect(spy.batches).toHaveLength(1);
    expect(spy.batches[0]?.statements).toHaveLength(2); // 16 + 5 rows (96 + 30 params)
    for (const stmt of defined(spy.batches[0]?.statements)) {
      expect(stmt.sql).toMatch(
        /on conflict\s*\((?:"fx_rate_history"\.)?"date",\s*(?:"fx_rate_history"\.)?"currency",\s*(?:"fx_rate_history"\.)?"source"\)\s*do nothing/i,
      );
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    }

    // Existing PTAX quote retains the first inserted buy/sell rates and normalizes lookup date.
    expect(
      await findPtaxRate("USD", new Date("2025-01-02T19:45:00.000Z")),
    ).toEqual({
      buyRate: 5.5,
      sellRate: 5.505,
    });
    expect(
      await findPtaxRate("EUR", new Date("2025-01-03T00:00:00.000Z")),
    ).toEqual({
      buyRate: 5.51,
      sellRate: 5.515,
    });
    expect(
      await findPtaxRate("USD", new Date("2025-06-01T00:00:00.000Z")),
    ).toBeNull();

    // Repeat sync of exact existing quotes returns 0 and never overwrites stored rates.
    const repeatCount = await savePtaxRates([
      {
        date: new Date("2025-01-02T00:00:00.000Z"),
        currency: "USD",
        buyRate: 6.99,
        sellRate: 7.01,
      },
      {
        date: new Date("2025-01-03T00:00:00.000Z"),
        currency: "EUR",
        buyRate: 7.5,
        sellRate: 7.6,
      },
    ]);
    expect(repeatCount).toBe(0);
    expect(await findPtaxRate("USD", day0)).toEqual({
      buyRate: 5.5,
      sellRate: 5.505,
    });

    // Partial overlap (2 existing + 2 new) returns 2.
    const partialCount = await savePtaxRates([
      {
        date: day0,
        currency: "USD",
        buyRate: 1.11,
        sellRate: 1.12,
      },
      {
        date: new Date("2025-02-01T00:00:00.000Z"),
        currency: "USD",
        buyRate: 5.81,
        sellRate: 5.815,
      },
      {
        date: new Date("2025-02-05T00:00:00.000Z"),
        currency: "GBP",
        buyRate: 7.21,
        sellRate: 7.22,
      },
      {
        date: new Date("2025-01-03T00:00:00.000Z"),
        currency: "EUR",
        buyRate: 1.11,
        sellRate: 1.12,
      },
    ]);
    expect(partialCount).toBe(2);

    // FxRateTable lookup: exact hit, weekend/holiday lookback, miss outside window, ECB excluded.
    const table = await loadPtaxRates(["USD", "USD", "GBP"]);
    expect(table).toBeInstanceOf(FxRateTable);
    expect(table.has("USD", day0)).toBe(true);
    expect(table.has("EUR", new Date("2025-01-03T00:00:00.000Z"))).toBe(false);
    expect(table.find("USD", day0)).toEqual({ buyRate: 5.5, sellRate: 5.505 });
    expect(
      table.find("USD", new Date("2025-02-03T00:00:00.000Z"), 0),
    ).toBeNull();
    expect(
      table.find("USD", new Date("2025-02-03T00:00:00.000Z"), 3),
    ).toEqual({ buyRate: 5.81, sellRate: 5.815 });
    expect(
      table.find("GBP", new Date("2025-02-15T00:00:00.000Z"), 7),
    ).toBeNull();

    // Bounded reads across 101 unique currencies stay within D1's 100-parameter limit.
    const currencies101 = Array.from(
      { length: 101 },
      (_, i) => `C${String(i).padStart(2, "0")}`,
    );
    await savePtaxRates([
      {
        date: day0,
        currency: defined(currencies101[100]),
        buyRate: 3.14,
        sellRate: 3.15,
      },
    ]);

    spy.reset();
    const wideTable = await loadPtaxRates([
      ...currencies101,
      defined(currencies101[0]),
      "USD",
    ]);
    // 102 unique currencies -> 99 (+1 source = 100 params) + 3 (+1 source = 4 params) = 2 queries.
    expect(spy.recorded).toHaveLength(2);
    for (const stmt of spy.recorded) {
      expect(stmt.sql).not.toMatch(WRITE_SQL_PATTERN);
      expect(stmt.changedDb).toBe(false);
      expect(stmt.changes).toBe(0);
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    }
    expect(wideTable.find(defined(currencies101[100]), day0)).toEqual({
      buyRate: 3.14,
      sellRate: 3.15,
    });
    expect(wideTable.find("USD", day0)).toEqual({
      buyRate: 5.5,
      sellRate: 5.505,
    });

    // Task 1 raw FX history export returns all sources ordered by (source ASC, currency ASC, date ASC).
    const allFx = await findAllFxRates();
    expect(allFx).toHaveLength(24); // 1 ECB + 20 initial + 2 partial + 1 wide
    expect(allFx[0]).toEqual({
      date: day0,
      currency: "USD",
      source: "ECB",
      buyRate: 4.9,
      sellRate: 4.95,
    });
    expect(allFx[1]?.source).toBe("PTAX");
    expect(allFx[1]?.currency).toBe(currencies101[100]);
    for (let i = 1; i < allFx.length; i++) {
      const prev = allFx[i - 1];
      const curr = allFx[i];
      const cmp =
        defined(prev?.source).localeCompare(defined(curr?.source)) ||
        defined(prev?.currency).localeCompare(defined(curr?.currency)) ||
        defined(prev?.date.getTime()) - defined(curr?.date.getTime());
      expect(cmp).toBeLessThanOrEqual(0);
    }
  });

  it(
    "replaces a substantial multi-decade synthetic series in a single atomic D1 batch within parameter limits",
    async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);
    setTestDbResolver(() => spy.binding);

    // 5,200 points = ~20.6 years of daily business-day prices (or 100 years of weekly Yahoo prices).
    const SERIES_LENGTH = 5200;
    const oldSeries = makeDailyPoints("2006-01-02", SERIES_LENGTH, 1000, "BRL");
    const newSeries = makeDailyPoints("2006-01-02", SERIES_LENGTH, 2000, "BRL");

    // Seed initial 5,200-candle series plus a canary on another provider.
    expect(
      await savePrices("SYNTH_TESOURO_2045", "TESOURO", oldSeries, {
        replaceAll: false,
      }),
    ).toBe(SERIES_LENGTH);
    await savePrices("SYNTH_TESOURO_2045", "YAHOO", [
      {
        date: new Date("2025-01-01T00:00:00.000Z"),
        close: 42.5,
        currency: "USD",
      },
    ]);

    // Mark the oldest TESOURO row as legacy dividend-adjusted to verify reload clears it.
    await handle.binding
      .prepare(
        `UPDATE price_history
         SET dividend_adjusted = 1
         WHERE symbol = 'SYNTH_TESOURO_2045'
           AND instrument_provider = 'TESOURO'
           AND date = ?`,
      )
      .bind(oldSeries[0]?.date.getTime())
      .run();
    expect(
      (await findStoredPriceStates("TESOURO")).get("SYNTH_TESOURO_2045")
        ?.needsReload,
    ).toBe(true);

    // Full atomic replacement of all 5,200 candles in ONE single DB.batch call.
    spy.reset();
    const replaced = await savePrices(
      "SYNTH_TESOURO_2045",
      "TESOURO",
      newSeries,
      { replaceAll: true },
    );
    expect(replaced).toBe(SERIES_LENGTH);

    const expectedInsertChunks = Math.ceil(SERIES_LENGTH / 14); // floor(100 / 7) = 14 rows/stmt
    expect(spy.batches).toHaveLength(1);
    expect(spy.batches[0]?.failed).toBe(false);
    expect(spy.batches[0]?.statements).toHaveLength(1 + expectedInsertChunks);
    expect(spy.batches[0]?.statements[0]?.sql).toMatch(/^\s*delete\s+from\b/i);
    expect(spy.batches[0]?.statements[0]?.paramCount).toBe(2);

    let maxParamCount = 0;
    for (const stmt of defined(spy.batches[0]?.statements)) {
      maxParamCount = Math.max(maxParamCount, stmt.paramCount);
      expect(stmt.paramCount).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
      expect(stmt.sql).not.toMatch(MANUAL_TX_PATTERN);
    }
    expect(maxParamCount).toBe(98); // 14 rows * 7 bound params (including id and defaults)

    // Verify full round-trip, chronological ordering, cleared reload flag, and provider isolation.
    const loaded = await findPrices([
      { symbol: "SYNTH_TESOURO_2045", instrumentProvider: "TESOURO" },
    ]);
    const points = loaded.get("SYNTH_TESOURO_2045")!;
    expect(points).toHaveLength(SERIES_LENGTH);
    expect(points[0]).toEqual(newSeries[0]);
    expect(points[SERIES_LENGTH - 1]).toEqual(newSeries[SERIES_LENGTH - 1]);
    for (let i = 1; i < points.length; i++) {
      expect(points[i]?.date.getTime()).toBeGreaterThan(
        defined(points[i - 1]?.date.getTime()),
      );
    }

    expect(
      (await findStoredPriceStates("TESOURO")).get("SYNTH_TESOURO_2045"),
    ).toEqual({
      earliestDate: newSeries[0]?.date,
      latestDate: newSeries[SERIES_LENGTH - 1]?.date,
      needsReload: false,
    });
    expect(
      (
        await findPrices([
          { symbol: "SYNTH_TESOURO_2045", instrumentProvider: "YAHOO" },
        ])
      ).get("SYNTH_TESOURO_2045"),
    ).toEqual([
      {
        date: new Date("2025-01-01T00:00:00.000Z"),
        close: 42.5,
        currency: "USD",
      },
    ]);
  },
    60_000,
  );

  it("enforces D1 bound-parameter guards and empty-batch short-circuiting in batch helpers", async () => {
    const handle = await openLocalD1({
      migrate: true,
      seed: false,
      bindGlobal: false,
    });
    const spy = instrumentD1Binding(handle.binding);

    // Empty batch performs zero DB calls.
    expect(await execD1Batch({ $client: spy.binding }, [])).toEqual([]);
    expect(spy.batches).toHaveLength(0);
    expect(spy.recorded).toHaveLength(0);
    expect(countBatchChanges([])).toBe(0);

    // Statement exceeding 100 bound params is rejected before touching D1.
    const oversizedQuery = {
      toSQL: () => ({
        sql: `SELECT ${Array.from({ length: 101 }, () => "?").join(", ")}`,
        params: Array.from({ length: 101 }, (_, i) => i),
      }),
    };
    expect(() => prepareD1Statement(spy.binding, oversizedQuery)).toThrow(
      RangeError,
    );
    await expect(
      execD1Batch({ $client: spy.binding }, [oversizedQuery]),
    ).rejects.toThrow(RangeError);
    expect(spy.batches).toHaveLength(0);
    expect(spy.recorded).toHaveLength(0);
  });

  it("lists every currency that a price is stored in", async () => {
    await openLocalD1({ migrate: true, seed: false, bindGlobal: true });
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const point = (iso: string, close: number, currency = "USD") => ({ date: day(iso), close, currency });
    await savePrices("AAA", "YAHOO", [point("2025-01-06", 1), point("2025-01-13", 2, "EUR")]);
    await savePrices("BBB", "TESOURO", [point("2025-01-06", 4, "BRL")]);

    expect((await findPriceCurrencies()).sort()).toEqual(["BRL", "EUR", "USD"]);
  });

  it("keeps the day's spot rates apart from PTAX and lets the latest sync win", async () => {
    await openLocalD1({ migrate: true, seed: false, bindGlobal: true });
    const today = new Date("2025-01-10T15:00:00.000Z");
    const midnight = new Date("2025-01-10T00:00:00.000Z");
    await savePtaxRates([{ date: midnight, currency: "BRL", buyRate: 6, sellRate: 6.1 }]);
    await saveUsdRates(new Map([["BRL", 5]]), today);
    await saveUsdRates(new Map([["BRL", 5.5]]), today);

    expect(await findUsdRates(["BRL", "EUR"], today)).toEqual(new Map([["BRL", 5.5]]));
    expect(await findUsdRates(["BRL"], new Date("2025-01-11T00:00:00.000Z"))).toEqual(new Map());
    expect(await findPtaxRate("BRL", midnight)).toEqual({ buyRate: 6, sellRate: 6.1 });
    expect((await loadPtaxRates(["BRL"])).find("BRL", midnight)).toEqual({ buyRate: 6, sellRate: 6.1 });
  });
});
