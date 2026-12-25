import { toIsoDate } from "@/domain/dates";
import { describe, expect, it } from "vitest";
import { estimateSettlementDate } from "../settlement";

const settle = (symbol: string, date: string) =>
  toIsoDate(estimateSettlementDate(symbol, new Date(date)));

describe("estimateSettlementDate", () => {
  it.each([
    ["two days before May 28, 2024", "2024-05-24", "2024-05-29"],
    ["one day since then", "2024-05-28", "2024-05-29"],
    ["a weekend", "2025-08-01", "2025-08-04"],
    ["New Year", "2025-12-31", "2026-01-02"],
    ["Martin Luther King Day", "2025-01-17", "2025-01-21"],
    ["Presidents' Day", "2025-02-14", "2025-02-18"],
    ["Good Friday", "2025-04-17", "2025-04-21"],
    ["Memorial Day", "2025-05-23", "2025-05-27"],
    ["Juneteenth", "2025-06-18", "2025-06-20"],
    ["Independence Day", "2025-07-03", "2025-07-07"],
    ["Independence Day on a Saturday", "2026-07-02", "2026-07-06"],
    ["Labor Day", "2025-08-29", "2025-09-02"],
    ["Columbus Day, when exchanges open but banks do not", "2025-10-10", "2025-10-14"],
    ["Veterans Day, when exchanges open but banks do not", "2025-11-10", "2025-11-12"],
    ["Thanksgiving", "2025-11-26", "2025-11-28"],
    ["Christmas", "2025-12-24", "2025-12-26"],
    ["Christmas on a Sunday", "2033-12-23", "2033-12-27"],
    // New Year on a Saturday is not moved to December 31
    ["the last day of 2027", "2027-12-30", "2027-12-31"],
  ])("US market: %s", (_, trade, settlement) => {
    expect(settle("VT", trade)).toBe(settlement);
  });

  it.each([
    ["two days", "2025-08-04", "2025-08-06"],
    ["the Easter weekend", "2025-04-16", "2025-04-22"],
    ["Christmas and the day after", "2025-12-24", "2025-12-30"],
    ["no US holidays", "2025-07-03", "2025-07-07"],
  ])("other markets: %s", (_, trade, settlement) => {
    expect(settle("VWRA.L", trade)).toBe(settlement);
  });
});
