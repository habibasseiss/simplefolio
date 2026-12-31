import {
  type HeldBond,
  parseTesouroCsv,
  TesouroFormatError,
  type TesouroRelease,
} from "./csv";

const TESOURO_SOURCE_URL =
  "https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/precotaxatesourodireto.csv";
/** Covers the whole download, not only the response headers. */
const TIMEOUT_MS = 60_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

/** The CSV's bytes. `TESOURO_SOURCE_URL` overrides the official address. */
async function fetchTesouroCsvStream(): Promise<ReadableStream<Uint8Array>> {
  const url = process.env.TESOURO_SOURCE_URL || TESOURO_SOURCE_URL;
  const response = await fetch(url, {
    headers: { "User-Agent": "Simplefolio" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.ok && response.body) return response.body;
  await response.body?.cancel();
  throw Object.assign(
    new Error(`Tesouro download failed with HTTP ${response.status}`),
    { status: response.status },
  );
}

/**
 * Downloads and reads the CSV, again if the request or the download fails.
 */
export async function loadTesouroRelease(
  held?: ReadonlyMap<string, HeldBond>,
): Promise<TesouroRelease> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await parseTesouroCsv(await fetchTesouroCsvStream(), held);
    } catch (error) {
      if (error instanceof TesouroFormatError || attempt === ATTEMPTS) {
        throw error;
      }
      await new Promise((done) => setTimeout(done, RETRY_DELAY_MS * attempt));
    }
  }
}
