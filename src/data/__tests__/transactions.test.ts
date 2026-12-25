import { toIsoDate } from "@/domain/dates";
import { expect, it, vi } from "vitest";
import { prisma } from "../prisma";
import { findForeignRateDates } from "../transactions";

vi.mock("../prisma", () => ({
  prisma: { transaction: { findMany: vi.fn() } },
}));

it("adds the settlement date of each sale, without repeating dates", async () => {
  const usd = { account: { currency: "USD" }, symbol: "VT" };
  vi.mocked(prisma.transaction.findMany).mockResolvedValue([
    { ...usd, type: "BUY", date: new Date("2025-08-01") },
    { ...usd, type: "SELL", date: new Date("2025-08-01") },
    { ...usd, type: "DIVIDEND", date: new Date("2025-08-04") },
  ] as never);

  const dates = await findForeignRateDates("u");

  expect(dates.get("USD")?.map(toIsoDate)).toEqual(["2025-08-01", "2025-08-04"]);
});
