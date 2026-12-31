/**
 * The deployed Worker: OpenNext serves HTTP, and the Cron Triggers run the sync
 * in the same Worker.
 * See https://opennext.js.org/cloudflare/howtos/custom-worker
 */
// `.open-next/worker.js` exists only after `npm run cf:build`, so this cannot be
// `@ts-expect-error`.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import openNext from "./.open-next/worker.js";
import { runScheduledSync } from "./src/services/sync/scheduled";

export default {
  fetch: openNext.fetch,
  async scheduled(controller, env) {
    await runScheduledSync(env, controller.cron);
  },
} satisfies ExportedHandler<CloudflareEnv>;
