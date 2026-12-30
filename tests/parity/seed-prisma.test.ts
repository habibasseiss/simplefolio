import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { seedSyntheticDatabase } from "./seed-prisma";

type TableName =
  | "user"
  | "account"
  | "symbol"
  | "transaction"
  | "priceHistory"
  | "fxRateHistory";

const ALL_TABLES: readonly TableName[] = [
  "user",
  "account",
  "symbol",
  "transaction",
  "priceHistory",
  "fxRateHistory",
];

function createMockPrisma(
  counts: Partial<Record<TableName, number>> = {},
  failOnTable?: TableName,
) {
  const txClient = {
    user: {
      count: vi.fn().mockResolvedValue(counts.user ?? 0),
      create: vi.fn().mockImplementation(async () => {
        if (failOnTable === "user") throw new Error("Simulated user insert error");
        return {};
      }),
    },
    account: {
      count: vi.fn().mockResolvedValue(counts.account ?? 0),
      createMany: vi.fn().mockImplementation(async () => {
        if (failOnTable === "account")
          throw new Error("Simulated account insert error");
        return { count: 0 };
      }),
    },
    symbol: {
      count: vi.fn().mockResolvedValue(counts.symbol ?? 0),
      createMany: vi.fn().mockImplementation(async () => {
        if (failOnTable === "symbol")
          throw new Error("Simulated symbol insert error");
        return { count: 0 };
      }),
    },
    transaction: {
      count: vi.fn().mockResolvedValue(counts.transaction ?? 0),
      createMany: vi.fn().mockImplementation(async () => {
        if (failOnTable === "transaction")
          throw new Error("Simulated transaction insert error");
        return { count: 0 };
      }),
    },
    priceHistory: {
      count: vi.fn().mockResolvedValue(counts.priceHistory ?? 0),
      createMany: vi.fn().mockImplementation(async () => {
        if (failOnTable === "priceHistory")
          throw new Error("Simulated priceHistory insert error");
        return { count: 0 };
      }),
    },
    fxRateHistory: {
      count: vi.fn().mockResolvedValue(counts.fxRateHistory ?? 0),
      createMany: vi.fn().mockImplementation(async () => {
        if (failOnTable === "fxRateHistory")
          throw new Error("Simulated fxRateHistory insert error");
        return { count: 0 };
      }),
    },
  };

  const outerWrites = {
    user: { create: vi.fn(), count: vi.fn() },
    account: { createMany: vi.fn(), count: vi.fn() },
    symbol: { createMany: vi.fn(), count: vi.fn() },
    transaction: { createMany: vi.fn(), count: vi.fn() },
    priceHistory: { createMany: vi.fn(), count: vi.fn() },
    fxRateHistory: { createMany: vi.fn(), count: vi.fn() },
  };

  const $transaction = vi.fn(
    async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient),
  );

  const prisma = {
    ...outerWrites,
    $transaction,
  } as unknown as PrismaClient;

  return { prisma, txClient, outerWrites, $transaction };
}

describe("portable fixtures and safe atomic Prisma seeding", () => {
  it("keeps tests/parity/fixtures.ts free of Prisma imports for D1 reuse", () => {
    const source = readFileSync(resolve(__dirname, "fixtures.ts"), "utf8");
    expect(source).not.toMatch(/@\/generated\/prisma/);
    expect(source).not.toMatch(/@prisma\//);
  });

  it.each(ALL_TABLES)(
    "refuses to seed when %s table already has rows even if other tables are empty",
    async (nonEmptyTable) => {
      const { prisma, txClient, outerWrites } = createMockPrisma({
        [nonEmptyTable]: 1,
      });

      await expect(seedSyntheticDatabase(prisma)).rejects.toThrow(
        new RegExp(nonEmptyTable, "i"),
      );

      // Must perform zero writes on either tx or outer client
      expect(txClient.user.create).not.toHaveBeenCalled();
      expect(txClient.account.createMany).not.toHaveBeenCalled();
      expect(txClient.symbol.createMany).not.toHaveBeenCalled();
      expect(txClient.transaction.createMany).not.toHaveBeenCalled();
      expect(txClient.priceHistory.createMany).not.toHaveBeenCalled();
      expect(txClient.fxRateHistory.createMany).not.toHaveBeenCalled();
      expect(outerWrites.user.create).not.toHaveBeenCalled();
      expect(outerWrites.account.createMany).not.toHaveBeenCalled();
    },
  );

  it("seeds all tables atomically inside prisma.$transaction and propagates mid-seed failures", async () => {
    const empty = createMockPrisma();
    await seedSyntheticDatabase(empty.prisma);

    expect(empty.$transaction).toHaveBeenCalledTimes(1);
    expect(empty.txClient.user.create).toHaveBeenCalledTimes(1);
    expect(empty.txClient.account.createMany).toHaveBeenCalledTimes(1);
    expect(empty.txClient.symbol.createMany).toHaveBeenCalledTimes(1);
    expect(empty.txClient.transaction.createMany).toHaveBeenCalledTimes(1);
    expect(empty.txClient.priceHistory.createMany).toHaveBeenCalledTimes(1);
    expect(empty.txClient.fxRateHistory.createMany).toHaveBeenCalledTimes(1);
    // Outer non-transactional delegates must never be used for writes
    expect(empty.outerWrites.user.create).not.toHaveBeenCalled();
    expect(empty.outerWrites.fxRateHistory.createMany).not.toHaveBeenCalled();

    // Mid-seed failure rejects inside the transaction so DB rolls back atomically
    const failing = createMockPrisma({}, "priceHistory");
    await expect(seedSyntheticDatabase(failing.prisma)).rejects.toThrow(
      /Simulated priceHistory insert error/,
    );
    expect(failing.$transaction).toHaveBeenCalledTimes(1);
    expect(failing.txClient.fxRateHistory.createMany).not.toHaveBeenCalled();
  });
});
