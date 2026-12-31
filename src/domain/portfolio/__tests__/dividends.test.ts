import { describe, expect, it, vi } from "vitest";
import {
  buildDividendImportEventKey,
  type DividendLedgerEntry,
  planDividendImportEvents,
} from "../dividends";
import { defined } from "@/domain/required";

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

function entry(
  type: DividendLedgerEntry["type"],
  date: string,
  quantity: number,
  flags: Partial<DividendLedgerEntry> = {},
): DividendLedgerEntry {
  return {
    type,
    date: day(date),
    quantity,
    reinvestDividends: false,
    isDrip: false,
    ...flags,
  };
}

const dividend = (exDate: string, amount = 1) => ({
  exDate: day(exDate),
  amount,
});

const defaultScope = {
  provider: "YAHOO" as const,
  accountId: "acc-1",
  instrumentType: "EQUITY" as const,
  symbol: "VT",
};

function plan(
  transactions: DividendLedgerEntry[],
  dividends: ReturnType<typeof dividend>[],
  { nraTax = null as number | null, findPrice = vi.fn(() => 100 as number | undefined) } = {},
) {
  const result = planDividendImportEvents({
    ...defaultScope,
    transactions,
    dividends,
    nraTax,
    findPrice,
  });
  return {
    dividends: result.events.map((event) => event.dividend),
    reinvestments: result.events.flatMap((event) =>
      event.reinvestment ? [event.reinvestment] : [],
    ),
    skipped: result.skipped,
    missingPriceDates: result.missingPriceDates,
    ambiguousDates: result.ambiguousDates,
  };
}

describe("planDividendImportEvents core planning", () => {
  it("records a dividend on its ex-date for the shares held", () => {
    const result = plan(
      [entry("BUY", "2024-01-01", 10), entry("SELL", "2024-02-01", 4)],
      [dividend("2024-03-01", 1.5)],
      { nraTax: 0.3 },
    );
    expect(result).toEqual({
      dividends: [
        {
          type: "DIVIDEND",
          isDrip: false,
          date: day("2024-03-01"),
          quantity: 6,
          unitPrice: 1.5,
          nraTax: 0.3,
          notes: "Auto-imported dividend. Ex-date: 2024-03-01",
        },
      ],
      reinvestments: [],
      skipped: 0,
      missingPriceDates: [],
      ambiguousDates: [],
    });
  });

  it("never reinvests for more shares than are held", () => {
    const { reinvestments } = plan(
      [
        entry("BUY", "2024-01-01", 10, { reinvestDividends: true }),
        entry("SELL", "2024-02-01", 6),
      ],
      [dividend("2024-03-01", 1)],
    );
    expect(reinvestments[0]?.quantity).toBeCloseTo(4 / 100);
  });

  it("ignores trades made on the ex-date", () => {
    const { dividends } = plan(
      [
        entry("BUY", "2024-02-29", 10),
        entry("BUY", "2024-03-01", 5),
        entry("SELL", "2024-03-01", 10),
      ],
      [dividend("2024-03-01")],
    );
    expect(dividends[0]?.quantity).toBe(10);
  });

  it("skips dividends without shares or amount", () => {
    const result = plan(
      [
        entry("BUY", "2024-02-01", 0.1),
        entry("BUY", "2024-02-02", 0.2),
        entry("SELL", "2024-04-01", 0.3),
      ],
      [
        dividend("2024-01-01"),
        dividend("2024-03-01", 0),
        // 0.1 + 0.2 - 0.3 leaves a floating-point residue
        dividend("2024-05-01"),
      ],
    );
    expect(result.dividends).toEqual([]);
    expect(result.skipped).toBe(3);
  });

  it("skips a recorded dividend together with its reinvestment", () => {
    const findPrice = vi.fn(() => 100);
    const result = plan(
      [
        entry("BUY", "2024-01-01", 10, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-01", 10),
      ],
      [dividend("2024-03-01")],
      { findPrice },
    );
    expect(result).toEqual({
      dividends: [],
      reinvestments: [],
      skipped: 1,
      missingPriceDates: [],
      ambiguousDates: [],
    });
    expect(findPrice).not.toHaveBeenCalled();
  });

  it("reinvests the net dividend of opted-in and DRIP shares only", () => {
    const findPrice = vi.fn(() => 150);
    const { dividends, reinvestments } = plan(
      [
        entry("BUY", "2024-01-01", 90, { reinvestDividends: true }),
        entry("BUY", "2024-01-02", 10, { isDrip: true }),
        entry("BUY", "2024-01-03", 50),
      ],
      [dividend("2024-03-01", 1.5)],
      { nraTax: 0.15, findPrice },
    );
    expect(dividends[0]?.quantity).toBe(150);
    expect(findPrice).toHaveBeenCalledWith(
      day("2024-02-16"),
      day("2024-03-09"),
    );
    expect(reinvestments).toEqual([
      {
        type: "BUY",
        isDrip: true,
        date: day("2024-03-01"),
        quantity: expect.closeTo(0.85),
        unitPrice: 150,
        nraTax: 0.15,
        notes: "DRIP auto-buy. Ex-date: 2024-03-01",
      },
    ]);
  });

  it("compounds reinvestments planned in the same run, in date order", () => {
    const { dividends, reinvestments } = plan(
      [entry("BUY", "2024-01-01", 100, { reinvestDividends: true })],
      [dividend("2024-06-01", 10), dividend("2024-03-01", 10)],
    );
    expect(dividends.map((tx) => tx.quantity)).toEqual([100, 110]);
    expect(reinvestments.map((tx) => tx.quantity)).toEqual([10, 11]);
  });

  it("does not repeat a DRIP buy that is already recorded", () => {
    const result = plan(
      [
        entry("BUY", "2024-01-01", 10, { reinvestDividends: true }),
        entry("BUY", "2024-03-01", 0.1, { isDrip: true }),
      ],
      [dividend("2024-03-01")],
    );
    expect(result.dividends).toHaveLength(1);
    expect(result.reinvestments).toEqual([]);
  });

  it.each([undefined, 0])("reports ex-dates whose price is %s", (price) => {
    const result = plan(
      [entry("BUY", "2024-01-01", 10, { reinvestDividends: true })],
      [dividend("2024-03-01")],
      { findPrice: vi.fn(() => price) },
    );
    expect(result.reinvestments).toEqual([]);
    expect(result.missingPriceDates).toEqual([day("2024-03-01")]);
  });
});

describe("planDividendImportEvents", () => {
  const base = {
    provider: "YAHOO" as const,
    accountId: "acc-1",
    instrumentType: "EQUITY" as const,
    symbol: "VT",
    nraTax: 0.15,
    findPrice: () => 100,
  };

  it("uses provider eventId when available and canonical identity otherwise", () => {
    const withId = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-01"),
      amount: 1.5,
      eventId: "evt-123",
    });
    const withoutId = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-01"),
      amount: 1.5,
    });
    expect(withId).toContain("|id:evt-123");
    expect(withoutId).toContain("|ex:2024-03-01|amt:1.5");
    expect(withId).not.toBe(withoutId);
  });

  it("imports two distinct-amount same-day payouts cleanly and rejects identical-amount same-day payouts without eventId", () => {
    const distinct = planDividendImportEvents({
      ...base,
      transactions: [entry("BUY", "2024-01-01", 10)],
      dividends: [
        dividend("2024-12-15", 0.5),
        dividend("2024-12-15", 1.25),
      ],
    });
    expect(distinct.ambiguousDates).toEqual([]);
    expect(distinct.events).toHaveLength(2);
    expect(new Set(distinct.events.map((e) => e.eventKey)).size).toBe(2);

    const ambiguous = planDividendImportEvents({
      ...base,
      transactions: [entry("BUY", "2024-01-01", 10)],
      dividends: [
        dividend("2024-12-15", 0.5),
        dividend("2024-12-15", 0.5),
      ],
    });
    expect(ambiguous.events).toEqual([]);
    expect(ambiguous.ambiguousDates).toHaveLength(1);
  });

  it("rejects ambiguous matches against existing same-day rows while allowing exact canonical matches", () => {
    const unmatched = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 10),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 1.75 }),
      ],
      dividends: [
        dividend("2024-12-15", 0.5),
        dividend("2024-12-15", 1.25),
      ],
    });
    expect(unmatched.events).toEqual([]);
    expect(unmatched.ambiguousDates).toHaveLength(1);

    const partialMatch = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 10),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 0.5 }),
      ],
      dividends: [
        dividend("2024-12-15", 0.5),
        dividend("2024-12-15", 1.25),
      ],
    });
    expect(partialMatch.ambiguousDates).toEqual([]);
    expect(partialMatch.skipped).toBe(1);
    expect(partialMatch.events).toHaveLength(1);
    expect(partialMatch.events[0]?.dividend.unitPrice).toBe(1.25);
  });

  it("clears duplicate-identity ambiguity once all equal same-day payouts are manually recorded", () => {
    const resolved = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 10),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 0.5 }),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 0.5 }),
      ],
      dividends: [
        dividend("2024-12-15", 0.5),
        dividend("2024-12-15", 0.5),
      ],
    });
    expect(resolved.ambiguousDates).toEqual([]);
    expect(resolved.events).toEqual([]);
    expect(resolved.skipped).toBe(2);
  });

  it("handles repeated same-day payouts with distinct eventIds safely, including partial recovery and value corrections", () => {
    const regKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-12-15"),
      amount: 0.75,
      eventId: "div-reg",
    });
    const specKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-12-15"),
      amount: 0.75,
      eventId: "div-spec",
    });
    const feed = [
      { exDate: day("2024-12-15"), amount: 0.75, eventId: "div-reg" },
      { exDate: day("2024-12-15"), amount: 0.75, eventId: "div-spec" },
    ];

    // Both already recorded (even without claim keys): skip cleanly without false ambiguity.
    const bothRecordedNoClaims = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 10),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 0.75 }),
        entry("DIVIDEND", "2024-12-15", 10, { unitPrice: 0.75 }),
      ],
      dividends: feed,
    });
    expect(bothRecordedNoClaims.ambiguousDates).toEqual([]);
    expect(bothRecordedNoClaims.events).toEqual([]);
    expect(bothRecordedNoClaims.skipped).toBe(2);

    // Partial failure recovery: div-reg (+ its DRIP) already claimed, div-spec still missing.
    const partialRecovery = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-12-15", 100, {
          unitPrice: 0.75,
          importEventKey: regKey,
        }),
        entry("BUY", "2024-12-15", 0.6375, { isDrip: true }),
      ],
      dividends: feed,
    });
    expect(partialRecovery.ambiguousDates).toEqual([]);
    expect(partialRecovery.skipped).toBe(1);
    expect(partialRecovery.events).toHaveLength(1);
    expect(partialRecovery.events[0]?.eventKey).toBe(specKey);
    expect(defined(partialRecovery.events[0]).reinvestment).not.toBeNull();

    // User edited unitPrice on claimed row: claim key still matches so correction is preserved.
    const corrected = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 10),
        entry("DIVIDEND", "2024-12-15", 10, {
          unitPrice: 0.79,
          importEventKey: regKey,
        }),
        entry("DIVIDEND", "2024-12-15", 10, {
          unitPrice: 0.75,
          importEventKey: specKey,
        }),
      ],
      dividends: feed,
    });
    expect(corrected.ambiguousDates).toEqual([]);
    expect(corrected.events).toEqual([]);
    expect(corrected.skipped).toBe(2);
  });

  it("uses latest unclaimed dividend as conservative cutoff with skippedHistoricalDates while ignoring claimed rows for the cutoff", () => {
    const manualCutoff = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 100),
        entry("DIVIDEND", "2024-03-22", 100, { unitPrice: 0.5 }),
        entry("DIVIDEND", "2024-06-22", 100, { unitPrice: 0.6 }),
      ],
      dividends: [
        dividend("2024-03-15", 0.5),
        dividend("2024-06-15", 0.6),
        dividend("2024-09-15", 0.7),
      ],
    });
    expect(manualCutoff.events.map((e) => e.dividend.date)).toEqual([
      day("2024-09-15"),
    ]);
    expect(manualCutoff.skipped).toBe(2);
    expect(manualCutoff.skippedHistoricalDates).toEqual([
      day("2024-03-15"),
      day("2024-06-15"),
    ]);

    // Claimed rows must NOT move the cutoff: deleting an older payout while a later claimed payout exists still recovers it.
    const sepClaimKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-09-15"),
      amount: 0.7,
    });
    const claimedLater = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 100),
        entry("DIVIDEND", "2024-09-15", 100, {
          unitPrice: 0.7,
          importEventKey: sepClaimKey,
        }),
      ],
      dividends: [
        dividend("2024-06-15", 0.6),
        dividend("2024-09-15", 0.7),
      ],
    });
    expect(claimedLater.events.map((e) => e.dividend.date)).toEqual([
      day("2024-06-15"),
    ]);
    expect(claimedLater.skipped).toBe(1);
    expect(claimedLater.skippedHistoricalDates).toEqual([]);
  });

  it("matches claimed dividends across date-only corrections without duplicating payouts or DRIP", () => {
    const marKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-15"),
      amount: 0.5,
    });

    // Claimed dividend moved from ex-date 2024-03-15 to payment date 2024-03-22 (with DRIP moved too).
    const movedSingle = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importEventKey: marKey,
        }),
        entry("BUY", "2024-03-22", 0.425, { isDrip: true }),
      ],
      dividends: [dividend("2024-03-15", 0.5)],
    });
    expect(movedSingle.events).toEqual([]);
    expect(movedSingle.skipped).toBe(1);
    expect(movedSingle.skippedHistoricalDates).toEqual([]);
    expect(movedSingle.ambiguousDates).toEqual([]);

    // Same-day multi-payout: one claim + its DRIP moved to payment date, second payout deleted while its DRIP remained on ex-date.
    const regKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-15"),
      amount: 0.5,
      eventId: "reg",
    });
    const movedMultiWithOrphanDrip = planDividendImportEvents({
      ...base,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importEventKey: regKey,
        }),
        entry("BUY", "2024-03-22", 0.425, { isDrip: true }),
        entry("BUY", "2024-03-15", 0.425, { isDrip: true }),
      ],
      dividends: [
        { exDate: day("2024-03-15"), amount: 0.5, eventId: "reg" },
        { exDate: day("2024-03-15"), amount: 0.5, eventId: "spec" },
      ],
    });
    expect(movedMultiWithOrphanDrip.events).toEqual([]);
    expect(movedMultiWithOrphanDrip.ambiguousDates).toHaveLength(1);
  });

  it("defers later payouts after an ambiguous date on reinvesting positions until resolved, while non-reinvesting positions continue", () => {
    const feed = [
      dividend("2024-03-01", 1),
      dividend("2024-06-01", 1),
      dividend("2024-06-01", 1),
      dividend("2024-09-01", 1),
    ];

    // Reinvesting: March (before ambiguous June) still plans, June is ambiguous, September is deferred!
    const reinvesting = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [entry("BUY", "2024-01-01", 100, { reinvestDividends: true })],
      dividends: feed,
    });
    expect(reinvesting.events.map((e) => e.dividend.date)).toEqual([
      day("2024-03-01"),
    ]);
    expect(reinvesting.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-06-01"),
    ]);
    expect(reinvesting.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-09-01"),
    ]);

    // Non-reinvesting: September continues because June has no DRIP impact on share counts.
    const nonReinvesting = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [entry("BUY", "2024-01-01", 100, { reinvestDividends: false })],
      dividends: [
        dividend("2024-06-01", 1),
        dividend("2024-06-01", 1),
        dividend("2024-09-01", 1),
      ],
    });
    expect(nonReinvesting.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-06-01"),
    ]);
    expect(nonReinvesting.deferredDates).toEqual([]);
    expect(nonReinvesting.events.map((e) => e.dividend.date)).toEqual([
      day("2024-09-01"),
    ]);

    // After manual June resolution (2 dividends + 2 DRIP buys of 10 each), September plans with 120 shares and 12 DRIP!
    const afterResolution = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-06-01", 100, { unitPrice: 1 }),
        entry("BUY", "2024-06-01", 10, { isDrip: true, unitPrice: 10 }),
        entry("DIVIDEND", "2024-06-01", 100, { unitPrice: 1 }),
        entry("BUY", "2024-06-01", 10, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: [
        dividend("2024-06-01", 1),
        dividend("2024-06-01", 1),
        dividend("2024-09-01", 1),
      ],
    });
    expect(afterResolution.ambiguousDates).toEqual([]);
    expect(afterResolution.deferredDates).toEqual([]);
    expect(afterResolution.skippedHistoricalDates).toEqual([]);
    expect(afterResolution.events).toHaveLength(1);
    expect(afterResolution.events[0]?.dividend).toMatchObject({
      date: day("2024-09-01"),
      quantity: 120,
      unitPrice: 1,
    });
    expect(afterResolution.events[0]?.reinvestment).toMatchObject({
      date: day("2024-09-01"),
      quantity: 12,
      unitPrice: 10,
      isDrip: true,
    });
  });

  it("matches date-edited claims by persisted original ex-date after provider amount revision while preserving scope, exact eventIds, and ambiguity on multi-payout groups", () => {
    const marKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-15"),
      amount: 0.5,
    });

    // 1. Date-edited claimed dividend (Mar 15 -> Mar 22) + provider amount revision ($0.50 -> $0.25):
    //    matched by persisted original ex-date + account/instrument scope; no duplicate dividend or DRIP.
    const revisedSingle = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importClaim: {
            eventKey: marKey,
            provider: base.provider,
            accountId: base.accountId,
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
        entry("BUY", "2024-03-22", 5, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: [dividend("2024-03-15", 0.25)],
    });
    expect(revisedSingle.events).toEqual([]);
    expect(revisedSingle.skipped).toBe(1);
    expect(revisedSingle.ambiguousDates).toEqual([]);
    expect(revisedSingle.skippedHistoricalDates).toEqual([]);

    // 2. Claim scoped to a different account or symbol must NOT match this account/instrument.
    const wrongAccountClaim = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-02-01", 100, {
          unitPrice: 0.5,
          importClaim: {
            eventKey: marKey,
            provider: base.provider,
            accountId: "other-account",
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
      ],
      dividends: [dividend("2024-03-15", 0.25)],
    });
    expect(wrongAccountClaim.events).toHaveLength(1);
    expect(wrongAccountClaim.events[0]?.dividend).toMatchObject({
      date: day("2024-03-15"),
      unitPrice: 0.25,
    });

    // 3. Multi-payout same-day group with moved claim + amount revision: do not guess, report ambiguous & defer later reinvesting payout.
    const multiRevised = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importClaim: {
            eventKey: marKey,
            provider: base.provider,
            accountId: base.accountId,
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
        entry("DIVIDEND", "2024-03-15", 100, {
          unitPrice: 1.25,
          importClaim: {
            eventKey: buildDividendImportEventKey({
              ...base,
              exDate: day("2024-03-15"),
              amount: 1.25,
            }),
            provider: base.provider,
            accountId: base.accountId,
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
      ],
      dividends: [
        dividend("2024-03-15", 0.25),
        dividend("2024-03-15", 1.25),
        dividend("2024-06-15", 1),
      ],
    });
    expect(multiRevised.events).toEqual([]);
    expect(multiRevised.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-03-15"),
    ]);
    expect(multiRevised.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-06-15"),
    ]);

    // 4. Exact provider eventId is preserved: moved reg payout with revised amount still matches by eventId while missing spec recovers.
    const regIdKey = buildDividendImportEventKey({
      ...base,
      exDate: day("2024-03-15"),
      amount: 0.5,
      eventId: "div-reg",
    });
    const exactIdRecovery = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: false }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importClaim: {
            eventKey: regIdKey,
            provider: base.provider,
            accountId: base.accountId,
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
      ],
      dividends: [
        { exDate: day("2024-03-15"), amount: 0.25, eventId: "div-reg" },
        { exDate: day("2024-03-15"), amount: 0.75, eventId: "div-spec" },
      ],
    });
    expect(exactIdRecovery.ambiguousDates).toEqual([]);
    expect(exactIdRecovery.skipped).toBe(1);
    expect(exactIdRecovery.events).toHaveLength(1);
    expect(exactIdRecovery.events[0]?.eventKey).toContain("|id:div-spec");

    // 5. Conflicting explicit provider eventIds on the same ex-date are flagged ambiguous instead of guessing.
    const conflictingIds = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-03-22", 100, {
          unitPrice: 0.5,
          importClaim: {
            eventKey: regIdKey,
            provider: base.provider,
            accountId: base.accountId,
            symbol: base.symbol,
            exDate: day("2024-03-15"),
          },
        }),
      ],
      dividends: [
        { exDate: day("2024-03-15"), amount: 0.25, eventId: "div-other" },
        { exDate: day("2024-06-15"), amount: 1 },
      ],
    });
    expect(conflictingIds.events).toEqual([]);
    expect(conflictingIds.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-03-15"),
    ]);
    expect(conflictingIds.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-06-15"),
    ]);
  });

  it("keeps later affected DRIP payouts deferred until exact cash total is reconciled in the ex-date interval, including combined legacy payouts", () => {
    const feed = [
      dividend("2024-06-01", 1),
      dividend("2024-06-01", 1),
      dividend("2024-09-01", 1),
    ];

    // 1. Partial payment-date entry (1 of 2 June payouts on Jun 8) must NOT lift the hold.
    const partialPayDate = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-06-08", 100, { unitPrice: 1 }),
        entry("BUY", "2024-06-08", 10, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: feed,
    });
    expect(partialPayDate.events).toEqual([]);
    expect(partialPayDate.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-06-01"),
    ]);
    expect(partialPayDate.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-09-01"),
    ]);

    // 2. Full payment-date entry (both June payouts on Jun 8) lifts the hold and computes 120 shares / 12 DRIP.
    const fullPayDate = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-06-08", 100, { unitPrice: 1 }),
        entry("BUY", "2024-06-08", 10, { isDrip: true, unitPrice: 10 }),
        entry("DIVIDEND", "2024-06-08", 100, { unitPrice: 1 }),
        entry("BUY", "2024-06-08", 10, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: feed,
    });
    expect(fullPayDate.ambiguousDates).toEqual([]);
    expect(fullPayDate.deferredDates).toEqual([]);
    expect(fullPayDate.events).toHaveLength(1);
    expect(fullPayDate.events[0]?.dividend).toMatchObject({
      date: day("2024-09-01"),
      quantity: 120,
      unitPrice: 1,
    });
    expect(fullPayDate.events[0]?.reinvestment).toMatchObject({
      date: day("2024-09-01"),
      quantity: 12,
      unitPrice: 10,
    });

    // 3. Combined legacy payout (single 100 @ $2 + 20 DRIP on Jun 1 or Jun 8) reconciles cash total and lifts the hold.
    for (const recordedDate of ["2024-06-01", "2024-06-08"]) {
      const combinedLegacy = planDividendImportEvents({
        ...base,
        nraTax: 0,
        findPrice: () => 10,
        transactions: [
          entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
          entry("DIVIDEND", recordedDate, 100, { unitPrice: 2 }),
          entry("BUY", recordedDate, 20, { isDrip: true, unitPrice: 10 }),
        ],
        dividends: feed,
      });
      expect(combinedLegacy.ambiguousDates).toEqual([]);
      expect(combinedLegacy.deferredDates).toEqual([]);
      expect(combinedLegacy.events).toHaveLength(1);
      expect(combinedLegacy.events[0]?.dividend).toMatchObject({
        date: day("2024-09-01"),
        quantity: 120,
        unitPrice: 1,
      });
      expect(combinedLegacy.events[0]?.reinvestment).toMatchObject({
        date: day("2024-09-01"),
        quantity: 12,
        unitPrice: 10,
      });
    }

    // 4. Unrelated later manual payout (Sep 1 recorded while Jun 1 is still missing) must keep Dec 1 deferred.
    const laterManualOnly = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-09-01", 100, { unitPrice: 1 }),
        entry("BUY", "2024-09-01", 10, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: [...feed, dividend("2024-12-01", 1)],
    });
    expect(laterManualOnly.events).toEqual([]);
    expect(laterManualOnly.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-06-01"),
    ]);
    expect(laterManualOnly.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-12-01"),
    ]);

    // 5. Distinct-amount same-day payouts with partial payment-date entry still defer September,
    //    while a combined legacy payout (100 @ 1.75) reconciles the interval and unblocks September.
    const distinctFeed = [
      dividend("2024-06-01", 0.5),
      dividend("2024-06-01", 1.25),
      dividend("2024-09-01", 1),
    ];
    const distinctPartial = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-06-08", 100, { unitPrice: 0.5 }),
        entry("BUY", "2024-06-08", 5, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: distinctFeed,
    });
    expect(distinctPartial.events).toEqual([]);
    expect(distinctPartial.ambiguousDates.map((d) => d.exDate)).toEqual([
      day("2024-06-01"),
    ]);
    expect(distinctPartial.deferredDates.map((d) => d.exDate)).toEqual([
      day("2024-09-01"),
    ]);

    const distinctCombined = planDividendImportEvents({
      ...base,
      nraTax: 0,
      findPrice: () => 10,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        entry("DIVIDEND", "2024-06-08", 100, { unitPrice: 1.75 }),
        entry("BUY", "2024-06-08", 17.5, { isDrip: true, unitPrice: 10 }),
      ],
      dividends: distinctFeed,
    });
    expect(distinctCombined.ambiguousDates).toEqual([]);
    expect(distinctCombined.deferredDates).toEqual([]);
    expect(distinctCombined.events).toHaveLength(1);
    expect(distinctCombined.events[0]?.dividend).toMatchObject({
      date: day("2024-09-01"),
      quantity: 117.5,
      unitPrice: 1,
    });
  });
});

describe("holding instead of guessing who owns a DRIP buy", () => {
  const run = (
    transactions: DividendLedgerEntry[],
    dividends: ReturnType<typeof dividend>[],
  ) =>
    planDividendImportEvents({
      ...defaultScope,
      transactions: [
        entry("BUY", "2024-01-01", 100, { reinvestDividends: true }),
        ...transactions,
      ],
      dividends,
      findPrice: () => 10,
      nraTax: null,
    });
  const paid = (date: string, quantity = 100, unitPrice = 1) =>
    entry("DIVIDEND", date, quantity, { unitPrice });
  const drip = (date: string, quantity = 10, notes?: string) =>
    entry("BUY", date, quantity, { isDrip: true, unitPrice: 10, notes });

  it.each(["as listed", "reversed"])(
    "when a later ex-date is half recorded, rows %s",
    (order) => {
      const rows = [
        paid("2024-06-01"),
        paid("2024-06-01"),
        drip("2024-06-01"),
        paid("2024-07-01", 110),
        drip("2024-07-01", 11),
        drip("2024-07-08", 5.5),
      ];
      const result = run(order === "reversed" ? rows.reverse() : rows, [
        dividend("2024-06-01"),
        dividend("2024-06-01"),
        dividend("2024-07-01"),
        dividend("2024-07-01", 0.5),
        dividend("2024-08-01"),
      ]);
      expect(result.events).toEqual([]);
      expect(result.missingReinvestments).toMatchObject([
        { covered: 1, recorded: 2, laterBuy: { date: day("2024-07-08") } },
      ]);
    },
  );

  it.each(["as listed", "reversed"])(
    "when an unnamed buy shares a moved dividend's date, rows %s",
    (order) => {
      const claim = {
        eventKey: buildDividendImportEventKey({
          ...defaultScope,
          exDate: day("2024-06-01"),
          amount: 1,
        }),
        provider: defaultScope.provider,
        accountId: defaultScope.accountId,
        symbol: defaultScope.symbol,
        exDate: day("2024-06-01"),
      };
      const drips = [
        drip("2024-06-08", 10, "DRIP auto-buy. Ex-date: 2024-06-01"),
        drip("2024-06-08", 5, "broker"),
      ];
      const result = run(
        [
          { ...paid("2024-06-08"), importClaim: claim },
          ...(order === "reversed" ? drips.reverse() : drips),
        ],
        [
          dividend("2024-06-01"),
          dividend("2024-06-01", 0.5),
          dividend("2024-07-01"),
        ],
      );
      expect(result.events).toEqual([]);
      expect(result.ambiguousDates.map((d) => d.exDate)).toEqual([
        day("2024-06-01"),
      ]);
    },
  );
});
