import { fetchPtaxRates } from "@/integrations/ptax";
import {
  fetchDividends,
  fetchQuote,
  fetchSymbolInfo,
  fetchUsdRate,
  searchSymbols,
  yahooPrices,
} from "@/integrations/yahoo";
import {
  runProviderProbes,
  sanitizeProbeError,
  type ProviderProbeDeps,
} from "./providers";

const ACTUAL_INTEGRATION_DEPS: ProviderProbeDeps = {
  searchSymbols,
  fetchSymbolInfo,
  fetchQuote,
  fetchPrices: (ticker, from) => yahooPrices.fetchPrices(ticker, from),
  fetchDividends,
  fetchUsdRate,
  fetchPtaxRates,
};

export interface ProbeWorkerEnv {
  PROBE_TOKEN?: string;
}

const PROBE_PATH = "/__probe/providers";
const PRIVATE_NO_STORE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, private",
};

async function timingSafeTokenMatch(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(providedDigest);
  const b = new Uint8Array(expectedDigest);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Temporary no-route Cloudflare Worker for probing external market/FX/PTAX
 * integrations inside workerd (local or private staging via service binding).
 * Never exposed on production routes or public workers.dev/preview URLs.
 */
export function createProbeWorker(
  deps: ProviderProbeDeps = ACTUAL_INTEGRATION_DEPS,
) {
  return {
    async fetch(request: Request, env: ProbeWorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== PROBE_PATH) {
        return new Response(JSON.stringify({ error: "Not found" }), {
          status: 404,
          headers: PRIVATE_NO_STORE_HEADERS,
        });
      }

      if (request.method !== "POST" && request.method !== "GET") {
        return new Response(JSON.stringify({ error: "Method not allowed" }), {
          status: 405,
          headers: PRIVATE_NO_STORE_HEADERS,
        });
      }

      const expectedToken = env.PROBE_TOKEN?.trim();
      if (!expectedToken) {
        return new Response(
          JSON.stringify({
            error: "Probe disabled: PROBE_TOKEN secret is not configured",
          }),
          {
            status: 503,
            headers: PRIVATE_NO_STORE_HEADERS,
          },
        );
      }

      const providedToken = request.headers.get("x-probe-token") ?? "";
      const authorized =
        providedToken.length > 0 &&
        (await timingSafeTokenMatch(providedToken, expectedToken));
      if (!authorized) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: PRIVATE_NO_STORE_HEADERS,
        });
      }

      const redactSecrets = [
        expectedToken,
        providedToken,
        request.headers.get("cf-access-client-id") ?? "",
        request.headers.get("cf-access-client-secret") ?? "",
        request.headers.get("authorization") ?? "",
      ].filter(Boolean);

      try {
        const report = await runProviderProbes(deps, {
          redactSecrets,
        });
        return new Response(JSON.stringify(report), {
          status: report.ok ? 200 : 502,
          headers: PRIVATE_NO_STORE_HEADERS,
        });
      } catch (error) {
        return new Response(
          JSON.stringify({
            error: sanitizeProbeError(error, redactSecrets),
          }),
          {
            status: 500,
            headers: PRIVATE_NO_STORE_HEADERS,
          },
        );
      }
    },
  };
}

const probeWorker = createProbeWorker();

export default probeWorker;
