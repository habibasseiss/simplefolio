import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exportSnapshot } from "../../scripts/migration/export-pg";
import { importDataset } from "../../scripts/migration/import-d1";
import { diagnoseTies, separateTies } from "../../scripts/migration/ties";
import { transform, type TieOrder } from "../../scripts/migration/transform";
import { runCaptureCli } from "../../scripts/parity/capture";
import type { PortfolioSnapshot } from "../../scripts/parity/compare";
import { createLocalD1 } from "../d1/setup";
import { SYNTHETIC_FX_RATES } from "./fixtures";
import { createLegacyPg, seedLegacyPg, syntheticTieOrder } from "./pg-source";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const scratch = mkdtempSync(join(tmpdir(), "simplefolio-ties-test-"));
let before: PortfolioSnapshot;
/** The same data with the two same-type lots recorded the other way round. */
let after: PortfolioSnapshot;

async function capture(name: string, order: TieOrder) {
  const pg = await createLegacyPg();
  await seedLegacyPg(pg);
  const persist = join(scratch, name);
  const d1 = await createLocalD1({ persistPath: join(persist, "v3") });
  await importDataset(d1.binding, transform(await exportSnapshot(pg), order));
  await d1.dispose();
  await pg.close();
  const out = join(scratch, `${name}-capture`);
  const code = await runCaptureCli([
    "--out", out, "--persist-to", persist, "--currencies", "USD,BRL",
    "--fx-rates", JSON.stringify(SYNTHETIC_FX_RATES),
  ]);
  expect(code).toBe(0);
  return JSON.parse(
    readFileSync(join(out, "parity-snapshot.json"), "utf8"),
  ) as PortfolioSnapshot;
}

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const order = syntheticTieOrder();
  before = await capture("before", order);
  after = await capture("after", {
    ...order,
    groups: order.groups.map((g) =>
      g.ids.includes("tx-12-tie-same-type-a")
        ? { ...g, ids: [...g.ids].reverse() }
        : g,
    ),
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function swap<T>(list: T[], a: number, b: number): void {
  [list[a], list[b]] = [list[b], list[a]];
}

type AgentList = { transactions: Record<string, unknown>[] };
const agentRows = (s: PortfolioSnapshot) =>
  (s.agent.transactions.aggregate as AgentList).transactions;
const view = (s: PortfolioSnapshot) => s.portfolios.aggregate.USD;
const csvLines = (s: PortfolioSnapshot) => s.transactionExport.csv.split("\n");

const ALTERATIONS: [string, (s: PortfolioSnapshot) => void][] = [
  ["an agent total and quantity", (s) => {
    agentRows(s)[0].total = 999;
    agentRows(s)[0].quantity = 999;
  }],
  ["a reversed ledger", (s) => void s.ledgerOrderTransactionIds.reverse()],
  ["swapped unrelated transactions", (s) =>
    swap(s.orderedTransactionIds, 0, s.orderedTransactionIds.length - 1)],
  ["a reversed portfolio list", (s) => void view(s).transactionIds.reverse()],
  ["swapped unrelated agent rows", (s) =>
    swap(agentRows(s), 0, agentRows(s).length - 1)],
  ["an omitted agent row", (s) => void agentRows(s).pop()],
  ["an altered note on a tied agent row", (s) => {
    const row = agentRows(s).find((r) => String(r.notes).includes("lot A"))!;
    row.notes = "altered";
  }],
  ["an altered raw row", (s) => {
    s.rawTransactions[0].unitPrice += 0.01;
  }],
  ["an omitted raw row", (s) => void s.rawTransactions.pop()],
  ["an altered CSV value", (s) => {
    s.transactionExport.csv = s.transactionExport.csv.replace("BUY", "SELL");
  }],
  ["swapped unrelated CSV lines", (s) => {
    const lines = csvLines(s);
    swap(lines, 1, lines.length - 1);
    s.transactionExport.csv = lines.join("\n");
  }],
  ["CSV lines that disagree with the raw rows", (s) => {
    const lines = csvLines(s);
    const ids = s.orderedTransactionIds;
    swap(
      lines,
      ids.indexOf("tx-12-tie-same-type-a") + 1,
      ids.indexOf("tx-13-tie-same-type-b") + 1,
    );
    s.transactionExport.csv = lines.join("\n");
  }],
  ["a holding cost", (s) => {
    view(s).holdings[0].cost += 1;
  }],
  ["a chart value", (s) => {
    view(s).chart[0].cost += 1e-9;
  }],
];

const TIED_PAIRS = [
  ["tx-10-tie-glob-buy", "tx-11-tie-glob-div"],
  ["tx-12-tie-same-type-a", "tx-13-tie-same-type-b"],
];
const PAIR_NOTES = [
  ["Mixed-type timestamp tie buy", "Mixed-type timestamp tie dividend"],
  ["Same-type timestamp tie lot A", "Same-type timestamp tie lot B"],
];

function swapWhere<T>(list: T[], keys: unknown[], keyOf: (item: T) => unknown) {
  const [a, b] = keys.map((key) => list.findIndex((i) => keyOf(i) === key));
  if (a >= 0 && b >= 0) swap(list, a, b);
}

/** `before` with each tied pair listed the other way round; no figure changes. */
function relisted(): PortfolioSnapshot {
  const s = structuredClone(before);
  const lines = csvLines(s);
  TIED_PAIRS.forEach((pair, index) => {
    swapWhere(lines, pair.map((id) => lines[s.orderedTransactionIds.indexOf(id) + 1]), (l) => l);
    swapWhere(s.orderedTransactionIds, pair, (id) => id);
    swapWhere(s.ledgerOrderTransactionIds, pair, (id) => id);
    swapWhere(s.rawTransactions, pair, (row) => row.id);
    for (const scope of Object.values(s.portfolios)) {
      for (const v of Object.values(scope)) {
        swapWhere(v.allTransactionIds, pair, (id) => id);
        swapWhere(v.transactionIds, pair, (id) => id);
      }
    }
    for (const list of Object.values(s.agent.transactions)) {
      swapWhere((list as AgentList).transactions, PAIR_NOTES[index], (r) => r.notes);
    }
  });
  s.transactionExport.csv = lines.join("\n");
  return s;
}

describe("tie diagnostics", () => {
  it("explains a pure reordering inside tie groups, in every list", () => {
    const result = diagnoseTies(before, relisted());
    expect(result.differences.join()).toMatch(/orderedTransactionIds/);
    expect(result.differences.join()).toMatch(/agent\.transactions/);
    expect(result.differences.join()).toMatch(/transactionExport/);
    expect(result.differences.join()).toMatch(/rawTransactions/);
    expect(result.unexplained).toEqual([]);
  });

  it("leaves the figures a different recorded order changes unexplained", () => {
    expect(diagnoseTies(before, after).unexplained.join()).toMatch(
      /taxReports.*totals/,
    );
  });

  it("has nothing to say about identical snapshots", () => {
    expect(diagnoseTies(before, before)).toEqual({
      differences: [],
      unexplained: [],
    });
  });

  it.each(ALTERATIONS)("rejects %s", (_, alter) => {
    const altered = relisted();
    alter(altered);
    let unexplained: string[];
    try {
      unexplained = diagnoseTies(before, altered).unexplained;
    } catch (error) {
      // Snapshot validation rejects it before any comparison.
      expect((error as Error).message).toMatch(/Invalid parity snapshot/);
      return;
    }
    expect(unexplained).not.toEqual([]);
  });
});

describe("verified-order control", () => {
  const at = (ms: number) => Date.parse("2025-01-01T00:00:00.000Z") + ms;
  const row = (id: string, createdAt: number, date = at(0)) => ({
    id,
    date,
    createdAt: at(createdAt),
  });
  const order = {
    schemaVersion: 1 as const,
    groups: [
      {
        date: new Date(at(0)).toISOString(),
        createdAt: new Date(at(0)).toISOString(),
        ids: ["b", "a", "c"],
      },
    ],
  };
  const tied = [row("a", 0), row("b", 0), row("c", 0)];

  it("spreads a group by milliseconds in verified order", () => {
    // A neighbour just outside the span, and another date inside it, are fine.
    const rows = [...tied, row("next", 3), row("other-day", 1, at(86_400_000))];
    expect(separateTies(rows, order)).toEqual([
      { id: "a", createdAt: at(1) },
      { id: "b", createdAt: at(0) },
      { id: "c", createdAt: at(2) },
    ]);
  });

  it.each([1, 2])("refuses to reach a neighbour %i ms later", (ms) => {
    expect(() => separateTies([...tied, row("next", ms)], order)).toThrow(
      /collide with or cross/,
    );
  });

  it("requires the verified order", () => {
    expect(() => separateTies(tied, undefined)).toThrow(/tie/i);
  });
});
