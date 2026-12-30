import { describe, expect, it } from "vitest";
import {
  buildDividendImportEventKey,
  planDividendImportEvents,
  type DividendLedgerEntry,
} from "../dividends";

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const scope = {
  provider: "YAHOO" as const,
  accountId: "acc-1",
  instrumentType: "EQUITY" as const,
  symbol: "VT",
};
const row = (
  type: DividendLedgerEntry["type"],
  date: string,
  quantity: number,
  unitPrice: number,
  extra: Partial<DividendLedgerEntry> = {},
): DividendLedgerEntry => ({
  type,
  date: day(date),
  quantity,
  unitPrice,
  reinvestDividends: false,
  isDrip: false,
  ...extra,
});
const held = row("BUY", "2024-01-01", 100, 100, { reinvestDividends: true });
const cash = (date = "2024-06-08", extra: Partial<DividendLedgerEntry> = {}) =>
  row("DIVIDEND", date, 100, 1, extra);
const drip = (date = "2024-06-08", extra: Partial<DividendLedgerEntry> = {}) =>
  row("BUY", date, 10, 10, { isDrip: true, ...extra });
const pay = (date: string, amount = 1) => ({ exDate: day(date), amount });
const twoJune = [pay("2024-06-01"), pay("2024-06-01"), pay("2024-09-01")];

function run(
  transactions: DividendLedgerEntry[],
  dividends: ReturnType<typeof pay>[],
) {
  return planDividendImportEvents({
    ...scope,
    transactions,
    dividends,
    nraTax: 0,
    findPrice: () => 10,
  });
}
const quantities = (plan: ReturnType<typeof run>) =>
  plan.events.map((e) => [e.dividend.quantity, e.reinvestment?.quantity]);

describe("manual reinvestments that are only partly recorded", () => {
  const deferred = (plan: ReturnType<typeof run>) =>
    plan.deferredDates.map((d) => d.exDate);

  it("defers later payouts with one of two DRIPs saved", () => {
    const plan = run([held, cash(), drip(), cash()], twoJune);
    expect(plan.events).toEqual([]);
    expect(plan.missingReinvestments).toEqual([
      { exDate: day("2024-06-01"), recorded: 2, covered: 1, expected: 100 },
    ]);
    expect(deferred(plan)).toEqual([day("2024-09-01")]);
  });

  it.each([
    ["a same-day pair", [cash(), cash()], twoJune],
    [
      "a single dividend",
      [cash("2024-06-01")],
      [pay("2024-06-01"), pay("2024-09-01")],
    ],
  ])("only warns for %s without any buy", (_name, rows, feed) => {
    const plan = run([held, ...rows], feed);
    expect(quantities(plan)).toEqual([[100, 10]]);
    expect(plan.unreinvestedDates).toEqual([day("2024-06-01")]);
    expect(plan.missingReinvestments).toEqual([]);
  });

  it("ignores an unrelated buy when warning about cash history", () => {
    const rows = [cash("2024-06-01"), row("BUY", "2024-07-15", 50, 10)];
    const plan = run(
      [held, ...rows],
      [pay("2024-06-01"), pay("2024-09-01")],
    );
    expect(plan.events).toHaveLength(1);
    expect(plan.unreinvestedDates).toEqual([day("2024-06-01")]);
  });

  const single = [pay("2024-06-01"), pay("2024-09-01")];
  const manual = cash("2024-06-01");

  it.each([
    ["3-decimal shares", [manual, row("BUY", "2024-06-01", 0.205, 487.31)], 0],
    [
      "a flagged DRIP with residual cash",
      [manual, row("BUY", "2024-06-01", 1, 95, { isDrip: true })],
      0,
    ],
    ["a buy net of the configured tax", [manual, row("BUY", "2024-06-01", 7, 10)], 0.3],
  ])("accepts %s", (_name, rows, nraTax) => {
    const plan = planDividendImportEvents({
      ...scope,
      transactions: [held, ...rows],
      dividends: single,
      nraTax,
      findPrice: () => 10,
    });
    expect(plan.events).toHaveLength(1);
    expect(plan.missingReinvestments).toEqual([]);
    expect(plan.unreinvestedDates).toEqual([]);
    expect(plan.orphanedReinvestmentDates).toEqual([]);
  });

  it("holds a DRIP after a later ex-date that has no dividend", () => {
    const plan = run(
      [held, cash("2024-06-28"), drip("2024-07-03")],
      [pay("2024-06-01"), pay("2024-07-01")],
    );
    expect(plan.events).toEqual([]);
    expect(plan.missingReinvestments).toMatchObject([
      { laterBuy: { date: day("2024-07-03"), exDate: day("2024-07-01") } },
    ]);
  });

  it("accepts a second unflagged DRIP on the compounded shares", () => {
    const rows = [
      cash("2024-03-01"),
      row("BUY", "2024-03-01", 10, 10),
      row("DIVIDEND", "2024-06-01", 110, 1),
      row("BUY", "2024-06-01", 11, 10),
    ];
    const plan = run(
      [held, ...rows],
      [pay("2024-03-01"), pay("2024-06-01"), pay("2024-09-01")],
    );
    expect(plan.events).toHaveLength(1);
    expect(plan.missingReinvestments).toEqual([]);
    expect(plan.unreinvestedDates).toEqual([]);
  });

  it("defers on a nearby buy of another value and reports it", () => {
    const plan = run([held, manual, row("BUY", "2024-06-03", 1, 95)], single);
    expect(plan.events).toEqual([]);
    expect(plan.missingReinvestments).toEqual([
      {
        exDate: day("2024-06-01"),
        recorded: 1,
        covered: 0,
        expected: 100,
        candidate: { date: day("2024-06-03"), value: 95 },
      },
    ]);
  });

  it.each([
    ["DRIP buys", {}, [120, 12]],
    // Without the reinvest flag these add shares but do not compound.
    ["plain buys of the net value", { isDrip: false }, [120, 10]],
    [
      "plain buys flagged to reinvest",
      { isDrip: false, reinvestDividends: true },
      [120, 12],
    ],
  ])("continues once complete with %s", (_name, extra, expected) => {
    const buy = () => drip(undefined, extra);
    const plan = run([held, cash(), buy(), cash(), buy()], twoJune);
    expect(quantities(plan)).toEqual([expected]);
    expect(plan.missingReinvestments).toEqual([]);
  });

  it("continues for dividends marked as taken in cash", () => {
    const marked = { notes: "Paid out [no-drip]" };
    const plan = run(
      [held, cash("2024-06-08", marked), cash("2024-06-08", marked)],
      twoJune,
    );
    expect(quantities(plan)).toEqual([[100, 10]]);
    expect(plan.missingReinvestments).toEqual([]);
  });

  it("stays quiet when there is no later payout to defer", () => {
    const plan = run([held, cash("2024-06-01")], [pay("2024-06-01")]);
    expect(plan.missingReinvestments).toEqual([]);
  });
});

describe("same-day corrections of claimed payouts", () => {
  const claimed = (amount: number, unitPrice: number) =>
    row("DIVIDEND", "2024-06-01", 100, unitPrice, {
      importClaim: {
        eventKey: buildDividendImportEventKey({
          ...scope,
          exDate: day("2024-06-01"),
          amount,
        }),
        provider: scope.provider,
        accountId: scope.accountId,
        symbol: scope.symbol,
        exDate: day("2024-06-01"),
      },
    });
  const revised = [pay("2024-06-01", 0.6), pay("2024-06-01", 1), pay("2024-09-01")];
  const drips = [
    drip("2024-06-01", { quantity: 6 }),
    drip("2024-06-01"),
  ];

  it("resolves once the stored amount matches the revised one", () => {
    const plan = run([held, claimed(0.5, 0.6), claimed(1, 1), ...drips], revised);
    expect(plan.ambiguousDates).toEqual([]);
    expect(quantities(plan)).toEqual([[116, 11.6]]);
  });

  it("stays ambiguous while the amount differs, naming the provider amounts", () => {
    const plan = run([held, claimed(0.5, 0.5), claimed(1, 1), ...drips], revised);
    expect(plan.events).toEqual([]);
    expect(plan.ambiguousDates).toMatchObject([{ amounts: [0.6, 1] }]);
  });

  it("resolves a second equal payout recorded manually after the first was imported", () => {
    const plan = run(
      [held, claimed(1, 1), drip("2024-06-01"), cash("2024-06-01"), drip("2024-06-01")],
      twoJune,
    );
    expect(plan.ambiguousDates).toEqual([]);
    expect(quantities(plan)).toEqual([[120, 12]]);
  });
});

describe("a moved DRIP buy left behind by a deleted dividend", () => {
  const note = { notes: "DRIP auto-buy. Ex-date: 2024-06-01" };

  it.each(["2024-06-08", "2024-09-05"])(
    "is not duplicated when moved to %s",
    (date) => {
      const plan = run([held, drip(date, note)], [pay("2024-06-01")]);
      expect(quantities(plan)).toEqual([[100, undefined]]);
    },
  );

  it("asks for review when the orphan no longer names its payout", () => {
    const plan = run([held, drip("2024-06-08")], [pay("2024-06-01")]);
    expect(plan.events).toEqual([]);
    expect(plan.orphanedReinvestmentDates).toEqual([day("2024-06-08")]);
  });
});

describe("a moved DRIP buy that a recorded dividend already owns", () => {
  const note = { notes: "DRIP auto-buy. Ex-date: 2024-06-01" };
  const claimed = (date: string) =>
    row("DIVIDEND", date, 100, 1, {
      importClaim: {
        eventKey: buildDividendImportEventKey({
          ...scope,
          exDate: day("2024-06-01"),
          amount: 1,
        }),
        provider: scope.provider,
        accountId: scope.accountId,
        symbol: scope.symbol,
        exDate: day("2024-06-01"),
      },
    });
  const added = [pay("2024-06-01"), pay("2024-06-01", 0.5), pay("2024-09-01")];
  const moved = drip("2024-06-08", note);

  it.each([
    ["an imported dividend", claimed("2024-06-01")],
    ["a dividend moved to another date", claimed("2024-06-09")],
    ["a manual dividend", cash("2024-06-01")],
  ])("reinvests a new same-day payout beside %s", (_name, dividend) => {
    const plan = run([held, dividend, moved], added);
    expect(quantities(plan)).toEqual([
      [100, 5],
      [115, 11.5],
    ]);
    expect(plan.ambiguousDates).toEqual([]);
  });

  it("does not reinvest again the payout whose dividend was deleted", () => {
    const plan = run([held, moved], added.slice(0, 1));
    expect(quantities(plan)).toEqual([[100, undefined]]);
  });

  it("asks for review when the owner among new payouts is unclear", () => {
    const plan = run([held, moved], added);
    expect(plan.events).toEqual([]);
    expect(plan.ambiguousDates).toHaveLength(1);
  });
});

describe.each(["oldest", "newest"])("DRIP ownership, %s row first", (order) => {
  const plan = (rows: DividendLedgerEntry[], feed: ReturnType<typeof pay>[]) => {
    const sorted = [held, ...rows].sort((a, b) => +a.date - +b.date);
    return run(order === "oldest" ? sorted : sorted.reverse(), feed);
  };
  const months = [pay("2024-06-01"), pay("2024-07-01"), pay("2024-08-01")];
  const june = cash("2024-06-01");
  const own = drip("2024-06-01");
  const july = (date: string) => drip(date, { quantity: 11 });

  it.each([
    ["June is complete with a flagged buy", [june, own]],
    ["June is complete with a plain buy", [june, drip("2024-06-01", { isDrip: false, reinvestDividends: true })]],
  ])("leaves the next ex-date's DRIP to July when %s", (_name, rows) => {
    const result = plan([...rows, july("2024-07-01")], months);
    expect(quantities(result)).toEqual([
      [110, undefined],
      [121, 12.1],
    ]);
    expect(result.orphanedReinvestmentDates).toEqual([]);
  });

  it("never takes the next ex-date's DRIP for unmarked cash", () => {
    const result = plan([june, july("2024-07-01")], months.slice(0, 2));
    // July's dividend is restored beside its DRIP, which is not repeated.
    expect(quantities(result)).toEqual([[100, undefined]]);
    expect(result.unreinvestedDates).toEqual([day("2024-06-01")]);
  });

  it("keeps a partly recorded June on hold despite July's DRIP", () => {
    const result = plan([june, june, own, july("2024-07-01")], [
      pay("2024-06-01"),
      pay("2024-06-01"),
      pay("2024-07-01"),
    ]);
    expect(result.events).toEqual([]);
    expect(result.missingReinvestments).toMatchObject([
      { recorded: 2, covered: 1 },
    ]);
  });

  it("reports a moved unnamed DRIP beside a complete June as an orphan", () => {
    const result = plan([june, own, july("2024-07-08")], months);
    expect(result.events).toEqual([]);
    expect(result.orphanedReinvestmentDates).toEqual([day("2024-07-08")]);
  });

  it.each([
    ["cash", [june], 0],
    ["partly recorded", [june, june, own], 1],
  ])("holds a later DRIP that may be June's when %s", (_name, rows, covered) => {
    const feed = [...rows.filter((r) => r === june).map(() => pay("2024-06-01")), pay("2024-07-01")];
    const result = plan([...rows, july("2024-07-08")], feed);
    expect(result.events).toEqual([]);
    expect(result.missingReinvestments).toMatchObject([
      {
        covered,
        laterBuy: { date: day("2024-07-08"), exDate: day("2024-07-01") },
      },
    ]);
  });

  it("does not take the late DRIP of a recorded July payout", () => {
    const rows = [june, june, own, cash("2024-07-01"), july("2024-07-08")];
    const result = plan(rows, [pay("2024-06-01"), ...months]);
    expect(result.events).toEqual([]);
    expect(result.missingReinvestments).toEqual([
      { exDate: day("2024-06-01"), recorded: 2, covered: 1, expected: 100 },
    ]);
  });

  it("credits June with a surplus DRIP beside a complete July", () => {
    const rows = [
      june,
      june,
      own,
      cash("2024-07-01"),
      july("2024-07-01"),
      july("2024-07-03"),
    ];
    const result = plan(rows, [pay("2024-06-01"), ...months]);
    expect(result.events).toHaveLength(1);
    expect(result.unreinvestedDates).toEqual([]);
    expect(result.missingReinvestments).toEqual([]);
  });

  it("never gives a buy naming another payout to June", () => {
    const named = drip("2024-06-08", {
      isDrip: false,
      notes: "DRIP auto-buy. Ex-date: 2024-07-01",
    });
    const result = plan([june, named], months.slice(0, 2));
    expect(result.unreinvestedDates).toEqual([day("2024-06-01")]);
  });

  it("holds a new same-day payout beside a hand-split DRIP", () => {
    const half = drip("2024-06-08", {
      quantity: 5,
      notes: "DRIP auto-buy. Ex-date: 2024-06-01",
    });
    const result = plan(
      [june, half, { ...half }],
      [pay("2024-06-01"), pay("2024-06-01", 0.5), pay("2024-07-01")],
    );
    expect(result.events).toEqual([]);
    expect(result.ambiguousDates).toHaveLength(1);
  });

  it("allows for share rounding when the last decimal is zero", () => {
    const result = plan(
      [june, row("BUY", "2024-06-01", 0.2, 499)],
      months.slice(0, 2),
    );
    expect(result.events).toHaveLength(1);
    expect(result.missingReinvestments).toEqual([]);
    expect(result.unreinvestedDates).toEqual([]);
  });

  it("still rejects a one-decimal buy beyond share rounding", () => {
    const result = plan(
      [june, row("BUY", "2024-06-01", 0.2, 490)],
      months.slice(0, 2),
    );
    expect(result.events).toEqual([]);
    expect(result.missingReinvestments).toMatchObject([{ covered: 0 }]);
  });
});

describe.each(["named", "unnamed"])(
  "a moved date shared by two ex-dates, %s June DRIP first",
  (first) => {
    const claimed = (exDate: string) =>
      cash("2024-06-08", {
        importClaim: {
          eventKey: buildDividendImportEventKey({
            ...scope,
            exDate: day(exDate),
            amount: 1,
          }),
          provider: scope.provider,
          accountId: scope.accountId,
          symbol: scope.symbol,
          exDate: day(exDate),
        },
      });
    const named = (exDate: string, quantity: number) =>
      drip("2024-06-08", {
        quantity,
        notes: `DRIP auto-buy. Ex-date: ${exDate}`,
      });

    it("holds instead of borrowing the other ex-date's dividend", () => {
      const june = [named("2024-06-01", 11), drip("2024-06-08", { quantity: 5.1 })];
      const plan = run(
        [
          held,
          claimed("2024-05-30"),
          named("2024-05-30", 10),
          claimed("2024-06-01"),
          ...(first === "named" ? june : june.reverse()),
        ],
        [
          pay("2024-05-30"),
          pay("2024-06-01"),
          pay("2024-06-01", 0.5),
          pay("2024-07-01"),
        ],
      );
      expect(plan.events).toEqual([]);
      expect(plan.ambiguousDates).toMatchObject([{ exDate: day("2024-06-01") }]);
    });
  },
);
