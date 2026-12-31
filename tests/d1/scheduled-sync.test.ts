import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as cronSyncPost } from "@/app/api/cron/sync/route";
import { createAccount } from "@/data/accounts";
import { createTransactions } from "@/data/transactions";
import { getCurrentUserId } from "@/data/user";
import { getAgentPortfolio } from "@/services/agent";
import { runScheduledSync } from "../../workers/sync";
import { createLocalD1, type LocalD1Handle } from "./setup";

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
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
    ctx = await createLocalD1({ migrate: true, seed: true, bindGlobal: true });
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
    vi.stubEnv("CRON_SECRET", "d1-synthetic-cron-secret");
    vi.stubEnv("CRON_INTERNAL_ONLY", "true");
  });

  it("writes prices and PTAX via internal scheduled sync, revalidates layout, and serves fresh views immediately", async () => {
    // Before sync: no stored price yet -> holding value is null
    const beforePortfolio = await getAgentPortfolio(getCurrentUserId(), {});
    expect(beforePortfolio?.holdings[0]?.price).toBeNull();
    expect(beforePortfolio?.holdings[0]?.value).toBeNull();

    // Run scheduled sync through the `runScheduledSync` service binding interface
    const internalApp: Fetcher = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return cronSyncPost(
          new NextRequest(req.url, { method: req.method, headers: req.headers }),
        );
      },
    } as unknown as Fetcher;

    const report = await runScheduledSync(
      internalApp,
      "d1-synthetic-cron-secret",
    );
    expect(report.prices).toEqual({ synced: 1, errors: [] });
    expect(report.ptaxSync).toEqual({ synced: 1, skipped: 0, errors: [] });
    expect(report.ptaxBackfill).toEqual({ updated: 1, skipped: 0 });
    expect(revalidatePath).toHaveBeenCalledWith("/", "layout");

    // Immediately after scheduled write: portfolio view reflects fresh price ($150 * 10 = $1,500)
    const afterPortfolio = await getAgentPortfolio(getCurrentUserId(), {});
    expect(afterPortfolio?.holdings[0]?.price).toBe(150);
    expect(afterPortfolio?.holdings[0]?.value).toBe(1500);
    expect(afterPortfolio?.totals.unrealizedProfit).toBe(500);

    // Repeating scheduled sync is idempotent (no duplicate rows)
    const secondReport = await runScheduledSync(
      internalApp,
      "d1-synthetic-cron-secret",
    );
    expect(secondReport.dividends).toEqual({ inserted: 0, skipped: 0, errors: [] });
    const finalCounts = await readRowCounts(ctx.binding);
    expect(finalCounts.transactions).toBe(1);
    expect(finalCounts.priceHistory).toBe(1);
    expect(finalCounts.fxRateHistory).toBe(1);
  });
});
