import { describe, expect, it, vi } from "vitest";
import { parseTesouroCsv } from "../csv";
import { CSV_HEADER, csv, row, stream } from "./fixtures";

const held = new Map([["TESOURO_SELIC_2029", { bondName: "Tesouro Selic 2029" }]]);
const points = (release: Awaited<ReturnType<typeof parseTesouroCsv>>) =>
  release.heldPrices
    .get("TESOURO_SELIC_2029")
    ?.map(({ date, close }) => [date.toISOString().slice(0, 10), close]);

/** Unordered, as the real file is. */
const file = csv(
  row("Tesouro Selic", "10/01/2024", "3,00"),
  row("Tesouro Selic", "02/01/2024", "1,00"),
  row("Tesouro Prefixado", "09/01/2024"),
  row("Tesouro Selic", "09/01/2024", "2,00"),
  row("Tesouro Selic", "01/01/2024", "0,00"),
  row("Tesouro Prefixado", "10/01/2024", "1.234.567,89"),
  row("Tesouro Matured", "05/01/2024"),
);

describe("parseTesouroCsv", () => {
  it("returns the newest day's quotes and each held bond's weekly prices", async () => {
    const release = await parseTesouroCsv(stream(file), held);
    expect(release.latestBaseDate).toBe("2024-01-10");
    expect(release.latestBonds.map((b) => [b.title, b.puCompra])).toEqual([
      ["Tesouro Selic 2029", 3],
      ["Tesouro Prefixado 2029", 1234567.89],
    ]);
    expect(release.latestBonds[0]).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9]{12}$/),
      maturityDate: "2029-03-01",
      taxaCompra: 0.1,
      puVenda: 999,
    });
    expect(points(release)).toEqual([["2024-01-01", 1], ["2024-01-08", 2]]);
  });

  it("ignores a held bond's quotes before `from`", async () => {
    const release = await parseTesouroCsv(
      stream(file),
      new Map([
        ["TESOURO_SELIC_2029", { bondName: "Tesouro Selic 2029", from: new Date("2024-01-10") }],
      ]),
    );
    expect(points(release)).toEqual([["2024-01-08", 3]]);
  });

  it("reads ISO-8859-1 and a UTF-8 byte order mark", async () => {
    const accented = csv(row("Tesouro Pré", "10/01/2024"));
    for (const input of [stream(accented, "latin1"), stream(`\uFEFF${accented}`)]) {
      const release = await parseTesouroCsv(input);
      expect(release.latestBonds[0]?.title).toBe("Tesouro Pré 2029");
    }
  });

  it("stores a missing sale price as unknown, not zero", async () => {
    const release = await parseTesouroCsv(
      stream(csv("Tesouro Selic;01/03/2029;10/01/2024;0,10;;10,00;;10,00")),
    );
    expect(release.latestBonds[0]).toMatchObject({ taxaVenda: null, puVenda: null });
  });

  it.each([
    ["another header", "a;b\n", "header"],
    ["no quotes", `${CSV_HEADER}\n`, "no quotes"],
    ["a cut last line", csv(row("Tesouro Selic", "10/01/2024")).slice(0, -5), "truncated"],
    ["a blank price", csv(row("Tesouro Selic", "10/01/2024", "")), "line 2"],
    ["a dot decimal", csv(row("Tesouro Selic", "10/01/2024", "1.5")), "line 2"],
    ["an impossible date", csv(row("Tesouro Selic", "31/02/2024")), "line 2"],
    [
      "a repeated bond",
      csv(row("Tesouro Selic", "10/01/2024"), row("Tesouro Selic", "10/01/2024")),
      "Duplicate",
    ],
  ])("throws on %s", async (_name, input, message) => {
    await expect(parseTesouroCsv(stream(input))).rejects.toThrow(message);
  });

  it("rejects a quote dated after today in São Paulo", async () => {
    vi.useFakeTimers({ now: new Date("2024-01-11T02:00:00Z"), toFake: ["Date"] });
    try {
      const today = csv(row("Tesouro Selic", "10/01/2024"));
      await expect(parseTesouroCsv(stream(today))).resolves.toMatchObject({
        latestBaseDate: "2024-01-10",
      });
      const tomorrow = csv(row("Tesouro Selic", "11/01/2024"));
      await expect(parseTesouroCsv(stream(tomorrow))).rejects.toThrow("line 2");
    } finally {
      vi.useRealTimers();
    }
  });
});
