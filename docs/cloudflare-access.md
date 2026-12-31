# Cloudflare Access, scheduled sync and alerts: deploy-time runbook

The app Worker (`worker.ts`) serves HTTP through OpenNext and runs the syncs
in-process from its Cron Triggers. There is no HTTP endpoint for the sync.

---

## 1. Security & Scheduling Posture (Repo Defaults)

- `wrangler.jsonc`: `workers_dev: false`, `preview_urls: false`, no `routes`.
- **Cron Triggers** (configured in `wrangler.jsonc`):
  - `0 0 * * *` UTC for the full sync (`syncAll`).
  - `15 12,14,16,18,20,22 * * MON-FRI` for Tesouro Direto quotes only (`TESOURO_CRON` in `src/services/sync/scheduled.ts`).
- **Clean build guard (`scripts/cf-build-guard.ts`)**: `npm run cf:build`
  **fails closed** before building if any local `.env*` or `.dev.vars*` file
  (other than the `.example` ones) exists in the repo root, and after building
  if `.open-next` contains a copied env file or a non-empty object in
  `.open-next/cloudflare/next-env.mjs`.
- **Sanitized diagnostics**: sync logs carry no SQL, bound parameters, stack
  traces or URL query strings.
- **No shared caching**: `next.config.ts` and `src/proxy.ts` send
  `Cache-Control: private, no-store, ...` on every non-static route.

---

## 2. Cloudflare Zero Trust Access & Ingress Policies

### 2.1 Custom Hostname & Disabled Alternate URLs
1. Confirm `workers_dev: false` and `preview_urls: false` remain set in `wrangler.jsonc`.
2. Verify in the Cloudflare Dashboard that neither `simplefolio.<subdomain>.workers.dev` nor version preview URLs are enabled.
3. Attach the custom domain only after the Access applications and cache bypass rule below are active.

### 2.2 Access Application 1 — Owner-Only App (`<host>/*`)
- **Application domain**: `<host>` (path: `/*`)
- **Policy 1 (Allow — Owner Only)**:
  - Action: `Allow`
  - Include: `Emails` -> `<owner-email>`
- **Do NOT attach any Service Token policy to the root application.**

### 2.3 Access Application 2 — Agent Read-Only API (`<host>/api/agent/*`)
- **Application domain**: `<host>` (path: `/api/agent/*`)
- **Policy 1 (Service Auth — Agent)**:
  - Action: `Service Auth`
  - Include: `Service Token` -> dedicated `simplefolio-agent` token
- **Policy 2 (Allow — Owner)**:
  - Action: `Allow`
  - Include: `Emails` -> `<owner-email>`
- **Verification invariant**: The agent token MUST only pass `/api/agent/*` and MUST be rejected on `/`, `/dashboard`, `/accounts/*`, Server Action `POST`s, and `/api/export/*`.

### 2.4 Edge Cache Bypass Rule (Belt-and-Suspenders)
- Add a Cloudflare Cache Rule on `<host>`:
  - Expression: `(http.host eq "<host>" and not starts_with(http.request.uri.path, "/_next/static/"))`
  - Setting: **Bypass cache** (reinforces `private, no-store` and `Cloudflare-CDN-Cache-Control: no-store`).

---

## 3. Environment Variables

The app needs no secret of its own. Never put secrets in git, `wrangler.jsonc`,
or a `.env` present during `npm run cf:build`.

1. **Non-secret app `vars` in `wrangler.jsonc`**:
   - `CURRENCIES`: `"USD,BRL"` (first entry is default display currency)
   - `NRA_TAX`: `"0.30"` (non-US resident dividend withholding tax rate)
2. **Agent Access Service Token credentials**:
   - Store `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, and `SIMPLEFOLIO_ACCESS_HOST` **only** on the agent client machine.
   - Follow `skills/simplefolio/SKILL.md` so credentials are sent only to the trusted `https://` hostname and never forwarded to redirects or localhost.

---

## 4. Monitoring, Failure & Missed-Run Alerts

### 4.1 Sync Execution Semantics & Structured Logs
The Cron Trigger runs `prices` -> `dividends` -> `PTAX rates` -> `FX snapshot
backfill`, continues after a step or item error, and logs one `[cron-sync]`
JSON line (`event: "cron.sync.completed"`, with counts, duration and issues):

| `status` | Meaning | Invocation | Log level |
| --- | --- | --- | --- |
| `ok` | All steps succeeded without warnings | succeeds | `console.log` |
| `warning` | Non-fatal warnings (e.g. stale Tesouro release, skipped unverified dividend) | succeeds | `console.warn` |
| `error` | A step failed, or could not process some of its items | **throws** | `console.error` |

### 4.2 Alerts
1. **Failures**: the handler throws on `error`, so Cloudflare records the Cron
   Trigger execution as errored. Enable Workers Logs and alert on any scheduled
   invocation of `simplefolio` with `outcome != "ok"`, and on persistent
   `[cron-sync]` warnings.
2. **Missed runs (dead-man's switch)**: alert from an external monitor if no
   `cron.sync.completed` with status `ok` or `warning` appears within 25 hours.

---

## 5. Access Smoke Verification

```bash
SMOKE_ACCESS_URL="https://<host>" \
CF_ACCESS_CLIENT_ID="<agent-id>" \
CF_ACCESS_CLIENT_SECRET="<agent-secret>" \
OWNER_ACCESS_COOKIE="CF_Authorization=<owner-jwt>" \
npm run smoke:access -- \
  --alternate-url "https://simplefolio.<subdomain>.workers.dev"
```

Verify: no anonymous portfolio payload, no agent access to UI/Server Actions/export, owner allowed on UI/export/`/api/agent/*`, no shared caching headers, and alternate URLs disabled.
