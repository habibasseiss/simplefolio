import { describe, expect, it, vi } from "vitest";
import { type DividendLedgerEntry, planDividendImport } from "../dividends";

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

function plan(
  transactions: DividendLedgerEntry[],
  dividends: ReturnType<typeof dividend>[],
  { nraTax = null as number | null, findPrice = vi.fn(() => 100 as number | undefined) } = {},
) {
  return planDividendImport({ transactions, dividends, nraTax, findPrice });
}

describe("planDividendImport", () => {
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
    expect(reinvestments[0].quantity).toBeCloseTo(4 / 100);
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
    expect(dividends[0].quantity).toBe(10);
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
    expect(dividends[0].quantity).toBe(150);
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
