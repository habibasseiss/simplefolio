import { describe, expect, it } from "vitest";
import { buildMonthlyInvestmentData } from "../monthly-investments";

describe("buildMonthlyInvestmentData", () => {
  it("nets sell proceeds against buys in the same month", () => {
    const data = buildMonthlyInvestmentData({
      now: new Date("2026-05-22T12:00:00Z"),
      rateOf: () => 1,
      transactions: [
        {
          type: "BUY",
          date: new Date("2026-05-01T12:00:00Z"),
          quantity: 10,
          unitPrice: 100,
          fee: 5,
          isDrip: false,
          account: { currency: "USD" },
        },
        {
          type: "SELL",
          date: new Date("2026-05-15T12:00:00Z"),
          quantity: 4,
          unitPrice: 120,
          fee: 2,
          isDrip: false,
          account: { currency: "USD" },
        },
        {
          type: "BUY",
          date: new Date("2026-05-20T12:00:00Z"),
          quantity: 1,
          unitPrice: 999,
          fee: 0,
          isDrip: true,
          account: { currency: "USD" },
        },
      ],
    });

    expect(data).toHaveLength(12);
    expect(data.at(-1)).toMatchObject({
      month: "May/26",
      amount: 527,
    });
  });

  it("converts amounts to the target currency", () => {
    const data = buildMonthlyInvestmentData({
      now: new Date("2026-05-22T12:00:00Z"),
      rateOf: (currency) => (currency === "EUR" ? 3 : 1),
      transactions: [
        {
          type: "BUY",
          date: new Date("2026-05-01T12:00:00Z"),
          quantity: 2,
          unitPrice: 100,
          fee: 10,
          isDrip: false,
          account: { currency: "EUR" },
        },
      ],
    });

    expect(data.at(-1)?.amount).toBe(630);
  });
});
