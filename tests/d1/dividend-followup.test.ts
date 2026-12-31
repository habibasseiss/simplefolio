import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "@/data/accounts";
import { setTestDbResolver } from "@/data/db";
import { savePrices } from "@/data/prices";
import {
  createTransactions,
  deleteTransaction,
  findTransactions,
  updateTransaction,
  type NewTransaction,
} from "@/data/transactions";
import { fetchDividends } from "@/integrations/yahoo";
import { importAllDividends, importDividends } from "@/services/sync/dividends";
import { createLocalD1, type LocalD1Handle } from "./setup";
import { defined } from "../../src/domain/required";

vi.mock("@/integrations/yahoo", () => ({
  fetchDividends: vi.fn(),
  fetchSymbolInfo: vi.fn(),
}));

const USER = "user-followup";
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const pay = (iso: string, amount = 1) => ({ exDate: day(iso), amount });
let handle: LocalD1Handle | undefined;

afterEach(async () => {
  setTestDbResolver(null);
  vi.unstubAllEnvs();
  await handle?.dispose();
  handle = undefined;
});

function feed(...items: ReturnType<typeof pay>[]) {
  vi.mocked(fetchDividends).mockImplementation(async (_symbol, from) =>
    items.filter((item) => !from || item.exDate >= from),
  );
}

async function setup() {
  handle = await createLocalD1({ migrate: true, bindGlobal: true });
  vi.stubEnv("NRA_TAX", "0");
  const account = await createAccount(USER, { name: "A", currency: "USD" });
  const tx = (values: Partial<NewTransaction>): NewTransaction => ({
    accountId: account.id,
    type: "BUY",
    symbol: "VT",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: day("2024-01-01"),
    quantity: 100,
    unitPrice: 100,
    fee: 0,
    reinvestDividends: false,
    isDrip: false,
    ...values,
  });
  await createTransactions([tx({ reinvestDividends: true })]);
  await savePrices(
    "VT",
    "YAHOO",
    ["2024-06-03", "2024-07-01", "2024-08-01", "2024-09-02"].map((date) => ({
      date: day(date),
      close: 10,
      currency: "USD",
    })),
  );
  const dividend = (date: string, notes?: string) =>
    tx({ type: "DIVIDEND", date: day(date), unitPrice: 1, notes });
  const drip = (date: string) =>
    tx({ date: day(date), quantity: 10, unitPrice: 10, isDrip: true });
  return { dividend, drip };
}

const stored = async () => findTransactions(USER);
const on = async (date: string, type: string) =>
  (await stored()).filter(
    (tx) => +tx.date === +day(date) && tx.type === type,
  );
const sync = () => importDividends(USER, "VT");

describe("partly recorded manual reinvestments", () => {
  const twoJune = () =>
    feed(pay("2024-06-01"), pay("2024-06-01"), pay("2024-09-01"));

  it("defers until the last DRIP is saved, then imports once", async () => {
    const { dividend, drip } = await setup();
    twoJune();
    await createTransactions([
      dividend("2024-06-08"),
      drip("2024-06-08"),
      dividend("2024-06-08"),
    ]);

    const partial = await sync();
    expect(partial.inserted).toBe(0);
    expect(partial.error).toContain("1 of 2");
    expect(partial.error).toContain("[no-drip]");

    await createTransactions([drip("2024-06-08")]);
    expect(await sync()).toMatchObject({ inserted: 1 });
    expect((await on("2024-09-01", "DIVIDEND"))[0]?.quantity).toBe(120);
    expect((await on("2024-09-01", "BUY"))[0]?.quantity).toBe(12);
    expect(await sync()).toMatchObject({ inserted: 0 });
  });

  it("warns but imports after unmarked cash dividends", async () => {
    const { dividend } = await setup();
    twoJune();
    await createTransactions([
      dividend("2024-06-08"),
      dividend("2024-06-08"),
    ]);
    const result = await sync();
    expect(result).toMatchObject({ inserted: 1 });
    expect(result.error).toBeUndefined();
    expect(result.warning).toContain("no reinvestment buy");
    expect((await on("2024-09-01", "DIVIDEND"))[0]?.quantity).toBe(100);
  });

  it("shows a nearby buy instead of asking for another", async () => {
    const { dividend, drip } = await setup();
    feed(pay("2024-06-01"), pay("2024-09-01"));
    await createTransactions([
      dividend("2024-06-01"),
      { ...drip("2024-06-03"), quantity: 9, isDrip: false },
    ]);
    const held = await sync();
    expect(held.inserted).toBe(0);
    expect(held.error).toContain("90.00");
    expect(held.error).toContain("100.00");
    expect(held.error).toContain("Do not add another");

    await updateTransaction(defined((await on("2024-06-01", "DIVIDEND"))[0]?.id), {
      notes: "[no-drip]",
    });
    expect(await sync()).toMatchObject({ inserted: 1 });
  });
});

describe("same-day corrections of imported payouts", () => {
  it("recovers once the revised amount is corrected", async () => {
    await setup();
    feed(pay("2024-06-01", 0.5), pay("2024-06-01", 1));
    expect((await sync()).inserted).toBe(2);

    feed(pay("2024-06-01", 0.6), pay("2024-06-01", 1), pay("2024-09-01"));
    const ambiguous = await sync();
    expect(ambiguous.inserted).toBe(0);
    expect(ambiguous.error).toContain("0.6 and 1 per share");

    const revised = (await stored()).find((tx) => tx.unitPrice === 0.5)!;
    await updateTransaction(revised.id, { unitPrice: 0.6 });
    const resolved = await sync();
    expect(resolved).toMatchObject({ inserted: 1 });
    expect(resolved.error).toBeUndefined();
  });

  it("recovers once a second equal payout is recorded with its DRIP", async () => {
    const { dividend, drip } = await setup();
    feed(pay("2024-06-01"));
    await sync();
    feed(pay("2024-06-01"), pay("2024-06-01"), pay("2024-09-01"));
    expect((await sync()).error).toContain("Ambiguous");

    await createTransactions([dividend("2024-06-01"), drip("2024-06-01")]);
    expect(await sync()).toMatchObject({ inserted: 1 });
    expect((await on("2024-09-01", "DIVIDEND"))[0]?.quantity).toBe(120);
  });
});

describe("a DRIP buy left behind after both dates moved", () => {
  async function orphan() {
    await setup();
    feed(pay("2024-06-01"));
    await sync();
    for (const row of await stored()) {
      if (+row.date !== +day("2024-06-01")) continue;
      await updateTransaction(row.id, { date: day("2024-06-08") });
    }
    await deleteTransaction(defined((await on("2024-06-08", "DIVIDEND"))[0]?.id));
  }

  it("restores the dividend without a second DRIP", async () => {
    await orphan();
    expect(await sync()).toMatchObject({ inserted: 1 });
    expect((await stored()).filter((tx) => tx.isDrip)).toHaveLength(1);
    expect(await sync()).toMatchObject({ inserted: 0 });
    expect((await stored()).filter((tx) => tx.isDrip)).toHaveLength(1);
  });

  it("asks for review when its note was replaced", async () => {
    await orphan();
    await updateTransaction(defined((await on("2024-06-08", "BUY"))[0]?.id), {
      notes: "broker",
    });
    const result = await sync();
    expect(result.inserted).toBe(0);
    expect(result.error).toContain("has no dividend");
  });
});

describe("a moved DRIP buy beside a newly listed same-day payout", () => {
  it("reinvests the new payout and compounds both", async () => {
    await setup();
    feed(pay("2024-06-01"));
    await sync();
    await updateTransaction(defined((await on("2024-06-01", "BUY"))[0]?.id), {
      date: day("2024-06-08"),
    });

    feed(pay("2024-06-01"), pay("2024-06-01", 0.5), pay("2024-09-01"));
    expect(await sync()).toMatchObject({ inserted: 2 });
    expect((await on("2024-06-01", "BUY")).map((tx) => tx.quantity)).toEqual([
      5,
    ]);
    expect((await on("2024-09-01", "DIVIDEND"))[0]?.quantity).toBe(115);
    expect((await on("2024-09-01", "BUY"))[0]?.quantity).toBe(11.5);
    expect(await sync()).toMatchObject({ inserted: 0 });
  });
});

describe("a DRIP dated on the next ex-date", () => {
  const months = () =>
    feed(pay("2024-06-01"), pay("2024-07-01"), pay("2024-08-01"));
  const drips = async () => (await stored()).filter((tx) => tx.isDrip);

  async function expectCompounded() {
    expect(await sync()).toMatchObject({ inserted: 2 });
    expect((await on("2024-07-01", "DIVIDEND"))[0]?.quantity).toBe(110);
    expect((await on("2024-08-01", "DIVIDEND"))[0]?.quantity).toBe(121);
    expect((await on("2024-08-01", "BUY"))[0]?.quantity).toBe(12.1);
    expect(await on("2024-07-01", "BUY")).toHaveLength(1);
    expect(await sync()).toMatchObject({ inserted: 0 });
  }

  it("stays July's in the scheduled import", async () => {
    const { dividend, drip } = await setup();
    months();
    await createTransactions([
      dividend("2024-06-01"),
      drip("2024-06-01"),
      { ...drip("2024-07-01"), quantity: 11 },
    ]);
    expect(await importAllDividends(USER)).toMatchObject({ inserted: 2 });
    expect((await on("2024-08-01", "DIVIDEND"))[0]?.quantity).toBe(121);
    expect((await on("2024-08-01", "BUY"))[0]?.quantity).toBe(12.1);
    expect(await drips()).toHaveLength(3);
    expect(await importAllDividends(USER)).toMatchObject({ inserted: 0 });
  });

  it("stays July's after its note was edited and dividend deleted", async () => {
    const { dividend, drip } = await setup();
    await createTransactions([
      dividend("2024-06-01"),
      { ...drip("2024-06-01"), isDrip: false, reinvestDividends: true },
    ]);
    feed(pay("2024-06-01"), pay("2024-07-01"));
    expect(await sync()).toMatchObject({ inserted: 1 });
    await updateTransaction(defined((await on("2024-07-01", "BUY"))[0]?.id), {
      notes: "broker",
    });
    await deleteTransaction(defined((await on("2024-07-01", "DIVIDEND"))[0]?.id));
    months();
    await expectCompounded();
  });

  it("does not complete a partly recorded June", async () => {
    const { dividend, drip } = await setup();
    feed(pay("2024-06-01"), pay("2024-06-01"), pay("2024-07-01"));
    await createTransactions([
      dividend("2024-06-01"),
      dividend("2024-06-01"),
      drip("2024-06-01"),
      { ...drip("2024-07-01"), quantity: 11 },
    ]);
    const result = await importAllDividends(USER);
    expect(result.inserted).toBe(0);
    expect(result.errors[0]?.error).toContain("1 of 2");
  });

  it("reports a moved unnamed DRIP, or an unclear later one", async () => {
    const { dividend, drip } = await setup();
    months();
    await createTransactions([
      dividend("2024-06-01"),
      drip("2024-06-01"),
      { ...drip("2024-07-08"), quantity: 11 },
    ]);
    const orphaned = await importAllDividends(USER);
    expect(orphaned.inserted).toBe(0);
    expect(orphaned.errors[0]?.error).toContain("has no dividend");

    await deleteTransaction(defined((await on("2024-06-01", "BUY"))[0]?.id));
    const unclear = await importAllDividends(USER);
    expect(unclear.inserted).toBe(0);
    expect(unclear.errors[0]?.error).toContain("2024-07-08 could be");
  });
});

const ORDERS = ["as listed", "reversed"] as const;
const inOrder = <T>(order: (typeof ORDERS)[number], rows: T[]) =>
  order === "reversed" ? [...rows].reverse() : rows;
const unchanged = async () =>
  (await stored()).map((tx) => [tx.id, +tx.date, tx.type, tx.quantity]).sort();

describe.each(ORDERS)("an unnamed DRIP on a moved date, rows %s", (order) => {
  it("holds the scheduled import until its dividend is recorded", async () => {
    const { dividend, drip } = await setup();
    feed(pay("2024-06-01"), pay("2024-06-01", 0.5));
    expect(await importAllDividends(USER)).toMatchObject({ inserted: 2 });
    for (const row of await stored()) {
      if (+row.date !== +day("2024-06-01")) continue;
      if (row.type === "BUY") await deleteTransaction(row.id);
      else if (row.unitPrice === 0.5) await deleteTransaction(row.id);
      else await updateTransaction(row.id, { date: day("2024-06-08") });
    }
    // Recreated here so that the test controls the order of the rows.
    for (const row of inOrder(order, [
      { ...drip("2024-06-08"), notes: "DRIP auto-buy. Ex-date: 2024-06-01" },
      { ...drip("2024-06-08"), quantity: 5, notes: "broker" },
    ])) {
      await createTransactions([row]);
    }
    feed(pay("2024-06-01"), pay("2024-06-01", 0.5), pay("2024-07-01"));

    const before = await unchanged();
    const held = await importAllDividends(USER);
    expect(held.inserted).toBe(0);
    expect(held.errors[0]?.error).toContain("Ambiguous");
    expect(held.errors[0]?.error).toContain("2024-06-01");
    expect(await unchanged()).toEqual(before);

    await createTransactions([{ ...dividend("2024-06-08"), unitPrice: 0.5 }]);
    expect(await importAllDividends(USER)).toMatchObject({
      inserted: 1,
      errors: [],
    });
    expect((await on("2024-07-01", "DIVIDEND"))[0]?.quantity).toBe(115);
    expect((await stored()).filter((tx) => tx.isDrip)).toHaveLength(3);
  });
});

describe.each(ORDERS)("a later ex-date half recorded, rows %s", (order) => {
  it("holds a late DRIP instead of crediting it to June", async () => {
    const { dividend, drip } = await setup();
    feed(
      pay("2024-06-01"),
      pay("2024-06-01"),
      pay("2024-07-01"),
      pay("2024-07-01", 0.5),
      pay("2024-08-01"),
    );
    for (const row of inOrder(order, [
      dividend("2024-06-01"),
      dividend("2024-06-01"),
      drip("2024-06-01"),
      { ...dividend("2024-07-01"), quantity: 110 },
      { ...drip("2024-07-01"), quantity: 11 },
      { ...drip("2024-07-08"), quantity: 5.5 },
    ])) {
      await createTransactions([row]);
    }

    const before = await unchanged();
    const held = await importAllDividends(USER);
    expect(held.inserted).toBe(0);
    expect(held.errors[0]?.error).toContain("1 of 2");
    expect(held.errors[0]?.error).toContain("2024-07-08");
    expect(await unchanged()).toEqual(before);

    // The buy was for July's second payout, and June's second was cash.
    await createTransactions([
      { ...dividend("2024-07-08"), quantity: 110, unitPrice: 0.5 },
    ]);
    const june = (await on("2024-06-01", "DIVIDEND"))[0];
    await updateTransaction(defined(june?.id), { notes: "[no-drip]" });
    expect(await importAllDividends(USER)).toMatchObject({
      inserted: 1,
      errors: [],
    });
    expect((await on("2024-08-01", "DIVIDEND"))[0]?.quantity).toBe(126.5);
    expect((await stored()).filter((tx) => tx.isDrip)).toHaveLength(4);
  });
});

describe.each(ORDERS)("a moved date shared by two ex-dates, rows %s", (order) => {
  it("holds the scheduled import until June's payout is recorded", async () => {
    const { dividend, drip } = await setup();
    const payouts = [
      pay("2024-05-30"),
      pay("2024-06-01"),
      pay("2024-06-01", 0.5),
    ];
    feed(...payouts);
    expect(await importAllDividends(USER)).toMatchObject({ inserted: 3 });
    for (const row of await stored()) {
      if (+row.date === +day("2024-01-01")) continue;
      const june = +row.date === +day("2024-06-01");
      // June's $0.50 payout goes; its DRIPs are recreated in a chosen order.
      if (june && (row.type === "BUY" || row.unitPrice === 0.5)) {
        await deleteTransaction(row.id);
      } else {
        await updateTransaction(row.id, { date: day("2024-06-08") });
      }
    }
    for (const row of inOrder(order, [
      {
        ...drip("2024-06-08"),
        quantity: 11,
        notes: "DRIP auto-buy. Ex-date: 2024-06-01",
      },
      { ...drip("2024-06-08"), quantity: 5.1, notes: "broker" },
    ])) {
      await createTransactions([row]);
    }
    feed(...payouts, pay("2024-07-01"));

    const before = await unchanged();
    const held = await importAllDividends(USER);
    expect(held.inserted).toBe(0);
    expect(held.errors[0]?.error).toContain("Ambiguous");
    expect(await unchanged()).toEqual(before);

    await createTransactions([
      { ...dividend("2024-06-01"), quantity: 110, unitPrice: 0.5 },
    ]);
    const recovered = await importAllDividends(USER);
    expect(recovered.errors).toEqual([]);
    expect(recovered.inserted).toBe(1);
    expect((await on("2024-07-01", "DIVIDEND"))[0]?.quantity).toBeCloseTo(126.1);
  });
});
