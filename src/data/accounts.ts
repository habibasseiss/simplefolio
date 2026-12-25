import type {
  CreateAccountInput,
  UpdateAccountInput,
} from "@/domain/account/account.schema";
import { prisma } from "@/data/prisma";

export function findAccounts(userId: string) {
  return prisma.account.findMany({
    where: { userId },
    include: { _count: { select: { transactions: true } } },
    orderBy: { createdAt: "asc" },
  });
}

export function findAccountById(id: string, userId: string) {
  return prisma.account.findFirst({ where: { id, userId } });
}

/** Also creates the user on first use, so a new database needs no seeding. */
export function createAccount(userId: string, data: CreateAccountInput) {
  return prisma.account.create({
    data: {
      ...data,
      user: {
        connectOrCreate: { where: { id: userId }, create: { id: userId } },
      },
    },
  });
}

export function updateAccount(
  id: string,
  userId: string,
  data: UpdateAccountInput,
) {
  return prisma.account.update({ where: { id, userId }, data });
}

export function deleteAccount(id: string, userId: string) {
  return prisma.account.delete({ where: { id, userId } });
}
