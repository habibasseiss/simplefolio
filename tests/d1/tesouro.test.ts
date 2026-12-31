import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findTesouroBonds,
  findTesouroBondTitles,
  findTesouroLatestDate,
  replaceTesouroBonds,
} from "@/data/tesouro";
import type { TesouroBondQuote } from "@/domain/tesouro/types";
import { createLocalD1, type LocalD1Handle } from "./setup";

const bond = (title: string, puCompra = 10): TesouroBondQuote => ({
  id: title,
  title,
  maturityDate: "2029-03-01",
  baseDate: "2025-12-02",
  taxaCompra: 0.1,
  puCompra,
  puBase: 10,
  taxaVenda: null,
  puVenda: null,
});

describe("tesouro_bonds in D1", () => {
  let d1: LocalD1Handle;
  beforeAll(async () => {
    d1 = await createLocalD1({ bindGlobal: true });
  });
  afterAll(async () => {
    await d1.dispose();
  });

  const titles = async (options?: Parameters<typeof findTesouroBonds>[0]) =>
    (await findTesouroBonds(options)).map(({ title }) => title);

  it("is empty before the first sync", async () => {
    expect(await findTesouroBonds()).toEqual([]);
    expect(await findTesouroLatestDate()).toBeNull();
  });

  it("replaces more bonds than one statement can bind, and searches them", async () => {
    await replaceTesouroBonds([bond("Old")]);
    await replaceTesouroBonds([
      ...Array.from({ length: 60 }, (_, i) => bond(`Tesouro Selic ${2100 + i}`)),
      bond("Tesouro IPCA+ 2035"),
      bond("Tesouro Off Sale", 0),
    ]);
    expect(await findTesouroLatestDate()).toBe("2025-12-02");
    expect(await titles()).toHaveLength(61);
    expect(await titles({ title: "ipca+" })).toEqual(["Tesouro IPCA+ 2035"]);
    expect(await titles({ title: "old" })).toEqual([]);
    expect(await titles({ title: "%" })).toEqual([]);
  });

  it("lists Selic bonds that sort after 50 others", async () => {
    await replaceTesouroBonds([
      ...Array.from({ length: 55 }, (_, i) => bond(`Tesouro IPCA+ ${2100 + i}`)),
      bond("Tesouro Selic 2029"),
      bond("Tesouro Selic 2031", 0),
    ]);
    expect(await titles()).toContain("Tesouro Selic 2029");
    expect(await findTesouroBondTitles()).toContain("Tesouro Selic 2031");
  });

  it("keeps the stored bonds when the replacement fails", async () => {
    await replaceTesouroBonds([bond("Kept")]);
    await expect(replaceTesouroBonds([bond("Twice"), bond("Twice")])).rejects.toThrow();
    await expect(replaceTesouroBonds([])).rejects.toThrow();
    expect(await titles()).toEqual(["Kept"]);
  });
});
