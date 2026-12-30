/**
 * Runs only under `wrangler dev`: hands each request to the private provider
 * probe, so `smoke:providers` can reach a Worker that has no URL.
 */
const forwarder = {
  fetch(request: Request, env: { PROBE: Fetcher }): Promise<Response> {
    return env.PROBE.fetch(request);
  },
};

export default forwarder;
