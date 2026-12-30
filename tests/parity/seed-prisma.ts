import type { PrismaClient } from "@/generated/prisma/client";
import { Prisma } from "@/generated/prisma/client";
import {
  SYNTHETIC_ACCOUNTS,
  SYNTHETIC_PRICES,
  SYNTHETIC_PTAX_RATES,
  SYNTHETIC_SYMBOLS,
  SYNTHETIC_TRANSACTIONS,
  SYNTHETIC_USER_CREATED_AT,
  SYNTHETIC_USER_ID,
  SYNTHETIC_USER_NAME,
} from "./fixtures";

/**
 * Atomically seeds a disposable empty PostgreSQL database with the full
 * synthetic parity dataset. Refuses to run if ANY relevant table already
 * contains rows so an existing database can never be partially seeded or
 * overwritten accidentally.
 */
export async function seedSyntheticDatabase(
  prisma: PrismaClient,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [
      userCount,
      accountCount,
      symbolCount,
      transactionCount,
      priceHistoryCount,
      fxRateHistoryCount,
    ] = await Promise.all([
      tx.user.count(),
      tx.account.count(),
      tx.symbol.count(),
      tx.transaction.count(),
      tx.priceHistory.count(),
      tx.fxRateHistory.count(),
    ]);

    const nonEmpty = [
      ["user", userCount],
      ["account", accountCount],
      ["symbol", symbolCount],
      ["transaction", transactionCount],
      ["priceHistory", priceHistoryCount],
      ["fxRateHistory", fxRateHistoryCount],
    ].filter(([, count]) => (count as number) > 0);

    if (nonEmpty.length > 0) {
      const summary = nonEmpty
        .map(([table, count]) => `${table} (${count})`)
        .join(", ");
      throw new Error(
        `Refusing to seed non-empty database: ${summary}. Use a disposable empty PostgreSQL copy.`,
      );
    }

    await tx.user.create({
      data: {
        id: SYNTHETIC_USER_ID,
        name: SYNTHETIC_USER_NAME,
        createdAt: SYNTHETIC_USER_CREATED_AT,
      },
    });

    await tx.account.createMany({
      data: SYNTHETIC_ACCOUNTS.map((account) => ({
        ...account,
        userId: SYNTHETIC_USER_ID,
      })),
    });

    await tx.symbol.createMany({
      data: [...SYNTHETIC_SYMBOLS],
    });

    await tx.transaction.createMany({
      data: SYNTHETIC_TRANSACTIONS.map(({ fxSnapshots, ...row }) => ({
        ...row,
        fxSnapshots:
          fxSnapshots === null
            ? Prisma.DbNull
            : (fxSnapshots as unknown as Prisma.InputJsonValue),
      })),
    });

    await tx.priceHistory.createMany({
      data: [...SYNTHETIC_PRICES],
    });

    await tx.fxRateHistory.createMany({
      data: [...SYNTHETIC_PTAX_RATES],
    });
  });
}
