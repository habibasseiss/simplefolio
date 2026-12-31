import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tesouroPrices } from "../provider";
import { csv, row, stream } from "./fixtures";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const fetchPrices = () => {
  const result = tesouroPrices.fetchPrices("TESOURO_SELIC_2029", new Date("2024-01-01"));
  result.catch(() => {});
  return vi.runAllTimersAsync().then(() => result);
};

describe("Tesouro download", () => {
  it("retries a failed request and returns the bond's prices", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(stream(csv(row("Tesouro Selic", "10/01/2024")))));
    expect(await fetchPrices()).toEqual([
      { date: new Date("2024-01-08"), close: 1000.5, currency: "BRL" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the HTTP status after three attempts", async () => {
    fetchMock.mockImplementation(async () => new Response("no", { status: 503 }));
    await expect(fetchPrices()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries when the body breaks off mid-download", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start: (controller) => controller.error(new TypeError("terminated")),
    });
    fetchMock
      .mockResolvedValueOnce(new Response(broken))
      .mockResolvedValueOnce(new Response(stream(csv(row("Tesouro Selic", "10/01/2024")))));
    expect(await fetchPrices()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a file it cannot accept", async () => {
    fetchMock.mockImplementation(async () => new Response("a;b\n"));
    await expect(fetchPrices()).rejects.toThrow("header");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
