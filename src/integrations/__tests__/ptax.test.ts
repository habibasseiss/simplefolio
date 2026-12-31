import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PtaxFetchError } from "@/domain/transaction/ptax";
import { fetchPtaxRates } from "../ptax";
import { defined } from "@/domain/required";

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const TODAY = "2024-06-20";

const closing = { tipo_boletim: "FECHAMENTO PTAX", cotacao_compra: 5, cotacao_venda: 5.1 };
const body = (date: string, overrides: object = {}) => ({
  moeda: "USD",
  data: date,
  cotacoes: [closing],
  ...overrides,
});
const reply = (value: unknown, status = 200) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status,
  });
const requested = (url: unknown) => defined(String(url).split("/").at(-1));

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(`${TODAY}T01:00:00Z`), toFake: ["Date"] });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => reply(body(requested(url))));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const failure = async (dates: Date[]) => {
  const error = await fetchPtaxRates("USD", dates).then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PtaxFetchError);
  return error as PtaxFetchError;
};

describe("fetchPtaxRates", () => {
  it("asks BrasilAPI for one date with a generic client name and a timeout", async () => {
    expect(await fetchPtaxRates("USD", [day("2024-03-15")])).toEqual(
      new Map([["2024-03-15", { buy: 5, sell: 5.1 }]]),
    );
    const [url, init] = defined(fetchMock.mock.calls[0]);
    expect(url).toBe(
      "https://brasilapi.com.br/api/cambio/v1/cotacao/USD/2024-03-15",
    );
    expect(init).toMatchObject({
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; PortfolioSync/1.0)",
      },
      signal: expect.any(AbortSignal),
    });
  });

  it("takes only the PTAX closing bulletin", async () => {
    fetchMock.mockResolvedValue(
      reply(
        body("2024-03-15", {
          cotacoes: [
            { ...closing, tipo_boletim: "ABERTURA", cotacao_compra: 4 },
            { ...closing, tipo_boletim: "FECHAMENTO INTERBANCÁRIO", cotacao_compra: 3 },
            closing,
          ],
        }),
      ),
    );
    const rates = await fetchPtaxRates("USD", [day("2024-03-15")]);
    expect(rates.get("2024-03-15")).toEqual({ buy: 5, sell: 5.1 });
  });

  it("keys a holiday's rate by the day it was published", async () => {
    fetchMock.mockResolvedValue(reply(body("2024-03-28")));
    const rates = await fetchPtaxRates("USD", [day("2024-03-29")]);
    expect([...rates.keys()]).toEqual(["2024-03-28"]);
  });

  it("accepts a rate exactly 7 days old", async () => {
    fetchMock.mockResolvedValue(reply(body("2024-03-08")));
    const rates = await fetchPtaxRates("USD", [day("2024-03-15")]);
    expect([...rates.keys()]).toEqual(["2024-03-08"]);
  });

  it.each([
    ["a stale date", body("2024-03-07"), "outside the accepted days"],
    ["a future date", body("2024-03-16"), "outside the accepted days"],
    ["an invalid date", body("15/03/2024"), "unexpected response"],
    ["another currency", body("2024-03-15", { moeda: "EUR" }), "another currency"],
    ["no closing bulletin", body("2024-03-15", { cotacoes: [{ ...closing, tipo_boletim: "FECHAMENTO INTERBANCÁRIO" }] }), "0 closing rates"],
    ["two closing bulletins", body("2024-03-15", { cotacoes: [closing, closing] }), "2 closing rates"],
    ["a zero rate", body("2024-03-15", { cotacoes: [{ ...closing, cotacao_compra: 0 }] }), "invalid closing rate"],
    ["a missing rate", body("2024-03-15", { cotacoes: [{ ...closing, cotacao_venda: null }] }), "invalid closing rate"],
    ["text that is not JSON", "<html>", "invalid JSON"],
  ])("rejects %s", async (_, value, message) => {
    fetchMock.mockResolvedValue(reply(value));
    const error = await failure([day("2024-03-15")]);
    expect(error.message).toContain(message);
    expect(error.rates.size).toBe(0);
  });

  it("reports a timeout and still answers the other dates", async () => {
    fetchMock.mockRejectedValueOnce(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    const error = await failure([day("2024-03-14"), day("2024-03-15")]);
    expect(error.message).toContain("2024-03-14 The operation timed out.");
    expect([...error.rates.keys()]).toEqual(["2024-03-15"]);
    expect([...error.unresolved]).toEqual(["2024-03-14"]);
    expect(error.httpStatus).toBeUndefined();
  });

  it("keeps the status of a failed response", async () => {
    fetchMock.mockResolvedValue(reply({}, 500));
    expect((await failure([day("2024-03-15")])).httpStatus).toBe(500);
  });

  it("skips today and future dates", async () => {
    expect(
      await fetchPtaxRates("USD", [day(TODAY), day("2024-06-24")]),
    ).toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks once per date, at most 2 at a time", async () => {
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async (url) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return reply(body(requested(url)));
    });
    const dates = ["2024-03-11", "2024-03-12", "2024-03-13", "2024-03-14"];
    await fetchPtaxRates("USD", [...dates, ...dates].map(day));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(peak).toBe(2);
  });

  it("asks for the 20 oldest dates and says the rest are left", async () => {
    const dates = Array.from({ length: 23 }, (_, i) =>
      day(`2024-03-${String(23 - i).padStart(2, "0")}`),
    );
    const error = await failure(dates);
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(error.message).toContain("limited to 20 dates per run");
    expect(error.rates.size).toBe(20);
    expect([...error.unresolved]).toEqual(["2024-03-21", "2024-03-22", "2024-03-23"]);
  });

  it.each([403, 429])("stops on %s and keeps what it has", async (status) => {
    fetchMock.mockImplementation(async (url) =>
      requested(url) === "2024-03-12"
        ? reply({}, status)
        : reply(body(requested(url))),
    );
    const error = await failure(
      [11, 12, 13, 14, 15].map((d) => day(`2024-03-${d}`)),
    );
    expect(error.message).toContain(`2024-03-12 failed: ${status}`);
    expect(error.httpStatus).toBe(status);
    expect(fetchMock.mock.calls.length).toBeLessThan(5);
    expect(error.rates.has("2024-03-11")).toBe(true);
    expect(error.unresolved.has("2024-03-15")).toBe(true);
  });
});
