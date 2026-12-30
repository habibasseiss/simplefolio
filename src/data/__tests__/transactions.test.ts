import { toIsoDate } from "@/domain/dates";
import { beforeEach, expect, it, vi } from "vitest";
import { getDb } from "../db";
import { findForeignRateDates } from "../transactions";

vi.mock("../db", () => ({
  getDb: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
});

it("adds the settlement date of each sale, without repeating dates", async () => {
  const orderBy = vi.fn().mockResolvedValue([
    { currency: "USD", symbol: "VT", type: "BUY", date: new Date("2025-08-01") },
    { currency: "USD", symbol: "VT", type: "SELL", date: new Date("2025-08-01") },
    { currency: "USD", symbol: "VT", type: "DIVIDEND", date: new Date("2025-08-04") },
  ]);
  const where = vi.fn(() => ({ orderBy }));
  const innerJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const selectDistinct = vi.fn(() => ({ from }));
  vi.mocked(getDb).mockReturnValue({ selectDistinct } as never);

  const dates = await findForeignRateDates("u");

  expect(dates.get("USD")?.map(toIsoDate)).toEqual(["2025-08-01", "2025-08-04"]);
});
