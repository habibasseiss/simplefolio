import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "@/data/accounts";
import { runWithD1 } from "@/data/db";
import { createTransactions } from "@/data/transactions";
import { getCurrentUserId } from "@/data/user";
import { getAgentPortfolio } from "@/services/agent";
import { runScheduledSync } from "@/services/sync/scheduled";
import { createLocalD1, type LocalD1Handle } from "./setup";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));

vi.mock("@/integrations/yahoo", () => ({
  yahooPrices: {
    fetchPrices: vi.fn(async () => [
      { date: new Date("2026-01-12T00:00:00.000Z"), close: 150, currency: "USD" },
    ]),
  },
  fetchDividends: vi.fn(async () => []),
  fetchUsdRate: vi.fn(async () => 5.0),
  fetchSymbolInfo: vi.fn(async () => ({ name: "Synthetic Corp" })),
}));

vi.mock("@/integrations/tesouro/client", () => ({
  loadTesouroRelease: vi.fn(async () => {
    // Today's quotes are never stale.
    const today = new Date().toISOString().slice(0, 10);
    return {
      latestBaseDate: today,
      latestBonds: [
        {
          id: "b1",
          title: "Tesouro Selic 2029",
          maturityDate: "2029-03-01",
          baseDate: today,
          taxaCompra: 0.1,
          puCompra: 15_000,
          puBase: 14_990,
          taxaVenda: null,
          puVenda: null,
        },
      ],
      heldPrices: new Map(),
    };
  }),
}));

vi.mock("@/integrations/ptax", () => ({
  fetchPtaxRates: vi.fn(
    async () => new Map([["2026-01-05", { buy: 5.0, sell: 5.05 }]]),
  ),
}));

interface RowCounts {
  accounts: number;
  transactions: number;
  priceHistory: number;
  fxRateHistory: number;
  symbols: number;
}

async function readRowCounts(binding: D1Database): Promise<RowCounts> {
  const [accounts, transactions, priceHistory, fxRateHistory, symbols] =
    await Promise.all([
      binding.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>(),
      binding.prepare("SELECT COUNT(*) AS n FROM transactions").first<{ n: number }>(),
      binding.prepare("SELECT COUNT(*) AS n FROM price_history").first<{ n: number }>(),
      binding.prepare("SELECT COUNT(*) AS n FROM fx_rate_history").first<{ n: number }>(),
      binding.prepare("SELECT COUNT(*) AS n FROM symbols").first<{ n: number }>(),
    ]);
  return {
    accounts: Number(accounts?.n ?? 0),
    transactions: Number(transactions?.n ?? 0),
    priceHistory: Number(priceHistory?.n ?? 0),
    fxRateHistory: Number(fxRateHistory?.n ?? 0),
    symbols: Number(symbols?.n ?? 0),
  };
}

describe("Task 8 local D1: fresh views after scheduled sync", () => {
  let ctx: LocalD1Handle;

  beforeAll(async () => {
    ctx = await createLocalD1({ migrate: true, seed: true, bindGlobal: false });
    await runWithD1(ctx.binding, async () => {
    const account = await createAccount(getCurrentUserId(), {
      name: "Synthetic USD Account",
      currency: "USD",
    });
    await createTransactions([
      {
        accountId: account.id,
        type: "BUY",
        symbol: "SYN",
        instrumentType: "EQUITY",
        instrumentProvider: "YAHOO",
        date: new Date("2026-01-05T00:00:00.000Z"),
        quantity: 10,
        unitPrice: 100,
        fee: 0,
        nraTax: null,
        purchaseRate: null,
        reinvestDividends: false,
        isDrip: false,
        notes: "synthetic seed",
        fxSnapshots: null,
      },
    ]);
    });
  });

  afterAll(async () => {
    await ctx?.dispose();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("CURRENCIES", "USD,BRL");
    vi.stubEnv("NRA_TAX", "0.30");
  });

  const portfolio = () =>
    runWithD1(ctx.binding, () => getAgentPortfolio(getCurrentUserId(), {}));
  // No resolver is registered: the handler must bind `env.DB` itself.
  const run = () => runScheduledSync({ DB: ctx.binding } as CloudflareEnv);

  it("writes prices and PTAX through the handler's bindings and serves them", async () => {
    // Before sync: no stored price yet -> holding value is null
    const before = await portfolio();
    expect(before?.holdings[0]?.price).toBeNull();
    expect(before?.holdings[0]?.value).toBeNull();

    await run();
    expect(console.log).toHaveBeenCalledWith(
      "[cron-sync]",
      expect.stringContaining(
        '"pricesSynced":1,"dividendsInserted":0,"ptaxSynced":1,"snapshotsUpdated":1',
      ),
    );

    const after = await portfolio();
    expect(after?.holdings[0]?.price).toBe(150);
    expect(after?.holdings[0]?.value).toBe(1500);
    expect(after?.totals.unrealizedProfit).toBe(500);

    // Repeating the scheduled sync is idempotent (no duplicate rows)
    await run();
    const counts = await readRowCounts(ctx.binding);
    expect(counts.transactions).toBe(1);
    expect(counts.priceHistory).toBe(1);
    // One PTAX rate, and today's USD spot rate for BRL.
    expect(counts.fxRateHistory).toBe(2);
  });
});
