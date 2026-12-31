import { describe, expect, it } from "vitest";
import { getTesouroFreshness } from "../freshness";

/** Brasília is UTC-3. */
const brt = (local: string) => new Date(`${local}:00-03:00`);

describe("getTesouroFreshness", () => {
  it.each([
    ["in the afternoon, the previous business day", "2025-12-02T12:00", "2025-12-01"],
    ["before noon, one business day earlier", "2025-12-02T11:59", "2025-11-28"],
    ["a weekend keeps Friday's publication", "2025-12-07T15:00", "2025-12-04"],
    ["Monday morning keeps Friday's publication", "2025-12-08T09:00", "2025-12-04"],
    ["a holiday is skipped", "2025-11-21T15:00", "2025-11-19"],
    ["Carnival is skipped", "2026-02-18T15:00", "2026-02-13"],
    ["Good Friday is skipped", "2026-04-06T15:00", "2026-04-02"],
    ["Dec 24 publishes nothing", "2026-12-24T15:00", "2026-12-22"],
    ["Dec 24 is never expected", "2026-12-28T15:00", "2026-12-23"],
    ["Dec 31 publishes nothing", "2026-12-31T15:00", "2026-12-29"],
    ["Dec 31 is never expected", "2027-01-04T15:00", "2026-12-30"],
    ["a weekend Dec 31 takes the Friday before", "2024-01-02T15:00", "2023-12-28"],
  ])("%s", (_name, now, expected) => {
    expect(getTesouroFreshness(expected, brt(now))).toMatchObject({ status: "current" });
    const dayBefore = new Date(Date.parse(expected) - 86_400_000).toISOString().slice(0, 10);
    expect(getTesouroFreshness(dayBefore, brt(now))).toMatchObject({
      status: "stale",
      reason: expect.stringContaining(`expected at least ${expected}`),
    });
  });

  it("is unavailable without any stored quote", () => {
    expect(getTesouroFreshness(null)).toMatchObject({ status: "unavailable" });
  });
});
