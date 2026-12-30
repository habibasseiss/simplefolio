import { refreshTesouro, type Env } from "./ingest";

/**
 * Private scheduled Cloudflare Worker that ingests Tesouro Direto CSV quotes
 * into immutable R2 versions and conditionally promotes `active.json`.
 *
 * Intentionally exposes no public HTTP routes (`workers_dev: false`,
 * `preview_urls: false`, and no `fetch` handler).
 */
const worker: ExportedHandler<Env> = {
  async scheduled(controller, env) {
    const now = new Date(controller.scheduledTime || Date.now());
    const report = await refreshTesouro(env, now);
    console.log("[tesouro-ingest]", JSON.stringify(report));
    if (report.warning) {
      console.warn("[tesouro-ingest] warning:", report.warning);
    }
  },
};

export { refreshTesouro };
export type { Env, RefreshOptions, RefreshReport } from "./ingest";
export default worker;
