# Cloudflare Access, scheduled sync and alerts: deploy-time runbook

The app Worker (`worker.ts`) serves HTTP through OpenNext and runs the syncs
in-process from its Cron Triggers. There is no HTTP endpoint for the sync.

> **Status**
>
> The **Access Policies**, **Environment Variables**, **Staging Verification**
> and **Alerts** sections below are operator steps. No schedule is committed,
> and this repository does not record which of those steps have been done.

---

## 1. Security & Scheduling Posture (Repo Defaults)

- `wrangler.jsonc`: `workers_dev: false`,
  `preview_urls: false`, no `routes`. No public custom domain is bound until
  Access policies are verified on staging.
- **Both schedules disabled** (`"triggers": { "crons": [] }`). Target schedules:
  `0 0 * * *` UTC for the full sync and `15 12,14,16,18,20,22 * * MON-FRI` for
  Tesouro Direto quotes only (`TESOURO_CRON` in
  `src/services/sync/scheduled.ts`).
- **Clean build guard (`scripts/cf-build-guard.ts`)**: `npm run cf:build`
  **fails closed** before building if any local `.env*` or `.dev.vars*` file
  (other than the `.example` ones) exists in the repo root,
  and after building if `.open-next` contains a copied env file or a non-empty
  object in `.open-next/cloudflare/next-env.mjs`. Run `npm run cf:build:verify`
  before any deploy.
- **Sanitized diagnostics**: sync logs carry no SQL, bound parameters, stack
  traces or URL query strings.
- **No shared caching**: `next.config.ts` and `src/proxy.ts` send
  `Cache-Control: private, no-store, ...` on every non-static route.

---

## 2. Pre-Cutover Gate — Cloudflare Zero Trust Access & Ingress Policies

`<env>` is `staging` or `production`. Each has its own hostname, Workers,
agent service token and owner session; never reuse one across them. Its Worker
is `simplefolio-<env>`.

Provision these policies on the staging hostname first (**with synthetic data only — prove Access is enforced before attaching any personal data**), then replicate with separate resources/credentials for production.

### 2.1 Custom Hostname & Disabled Alternate URLs
1. Confirm `workers_dev: false` and `preview_urls: false` remain set in `wrangler.jsonc`.
2. Verify in the Cloudflare Dashboard that neither `<worker>.<subdomain>.workers.dev` nor version preview URLs are enabled for the environment's Worker.
3. Attach the custom domain (e.g., `staging-portfolio.<domain>` first, later `portfolio.<domain>`) **only after** the Access applications and WAF rule below are active.

### 2.2 Access Application 1 — Owner-Only App (`<host>/*`)
- **Application domain**: `<host>` (path: `/*`)
- **Policy 1 (Allow — Owner Only)**:
  - Action: `Allow`
  - Include: `Emails` -> `<owner-email>` (authenticated via configured IdP / OTP)
- **Do NOT attach any Service Token policy to the root application.**

### 2.3 Access Application 2 — Agent Read-Only API (`<host>/api/agent/*`)
- **Application domain**: `<host>` (path: `/api/agent/*`)
- **Policy 1 (Service Auth — Agent)**:
  - Action: `Service Auth`
  - Include: `Service Token` -> dedicated `simplefolio-agent` token (separate tokens for staging and production)
- **Policy 2 (Allow — Owner)**:
  - Action: `Allow`
  - Include: `Emails` -> `<owner-email>` (ensures the owner can also query `/api/agent/*`)
- **Verification invariant**: The agent token MUST only pass `/api/agent/*` and MUST be rejected on `/`, `/dashboard`, `/accounts/*`, Server Action `POST`s, and `/api/export/*`.

### 2.4 Edge Cache Bypass Rule (Belt-and-Suspenders)
- Add a Cloudflare Cache Rule on `<host>`:
  - Expression: `(http.host eq "<host>" and not starts_with(http.request.uri.path, "/_next/static/"))`
  - Setting: **Bypass cache** (reinforces the app's `private, no-store` and `Cloudflare-CDN-Cache-Control: no-store` headers).

---

## 3. Pre-Cutover Gate — Environment Variables

The app needs no secret of its own. Never put secrets in git, `wrangler.jsonc`,
or a `.env` present during `npm run cf:build` (OpenNext copies `.env` entries
into the bundle; the build guard refuses such a build).

1. **Non-secret app `vars` in `wrangler.jsonc`** (already configured with existing semantics):
   - `CURRENCIES`: `"USD,BRL"` (first entry is default display currency)
   - `NRA_TAX`: `"0.30"` (non-US resident dividend withholding tax rate)
2. **Agent Access Service Token credentials**:
   - Store `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, and `SIMPLEFOLIO_ACCESS_HOST` **only** on the agent client machine.
   - Follow `skills/simplefolio/SKILL.md` so credentials are sent only to the trusted `https://` hostname and never forwarded to redirects or localhost.

---

## 4. Pre-Cutover Gate — Monitoring, Failure & Missed-Run Alerts

### 4.1 Sync Execution Semantics & Structured Logs
The Cron Trigger runs `prices` -> `dividends` -> `PTAX rates` -> `FX snapshot
backfill`, continues after a step or item error, and logs one `[cron-sync]`
JSON line (`event: "cron.sync.completed"`, with counts, duration and issues):

| `status` | Meaning | Invocation | Log level |
| --- | --- | --- | --- |
| `ok` | All steps succeeded without warnings | succeeds | `console.log` |
| `warning` | Non-fatal warnings (e.g. stale Tesouro release, skipped unverified dividend) | succeeds | `console.warn` |
| `error` | A step failed, or could not process some of its items | **throws** | `console.error` |

### 4.2 Alert Configuration (Provision Before Enabling Cron)
1. **Failures**: the handler throws on `error`, so Cloudflare records the Cron
   Trigger execution as errored. Enable Workers Logs and alert on any scheduled
   invocation of `simplefolio-<env>` with `outcome != "ok"`, and on
   `[cron-sync]` lines with `"status":"warning"` that persist.
2. **Missed runs (dead-man's switch)**: Cron Triggers do not page when a
   schedule fails to fire or is left disabled. Alert from an external monitor if
   no `cron.sync.completed` with status `ok` or `warning` appears within 25
   hours. Test both alerts in staging before enabling production.

---

## 5. Pre-Cutover Gate — Staging Verification Checklist

Complete every gate on synthetic staging **before** attaching owner data or enabling `"crons": ["0 0 * * *"]`:

- [ ] **Dividend follow-ups** landed and verified before enabling automated scheduling.
- [ ] **Clean build guard passed** from a clean checkout: `npm run cf:build` and `npm run cf:build:verify`.
- [ ] **Isolated synthetic staging deployed** with `workers_dev: false`, `preview_urls: false`, Access policies and the edge cache bypass rule.
- [ ] **Access smoke suite passed against the environment** (requires positive Access redirect or Access 403 evidence—never 404/405/503—and reports an explicit skip if `--alternate-url` is omitted).

  A Worker that does not exist also looks disabled, so first confirm that it exists under this name, and note its version ID:
  ```bash
  npx wrangler versions list --env <env>
  ```
  Then run it with that environment's credentials, listing every `workers.dev` URL. Add one `--alternate-url "https://<first 8 characters of the version ID>-<worker>.<subdomain>.workers.dev"` per deployed version preview URL:
  ```bash
  SMOKE_ACCESS_URL="https://<env-host>" \
  CF_ACCESS_CLIENT_ID="<env-agent-id>" \
  CF_ACCESS_CLIENT_SECRET="<env-agent-secret>" \
  OWNER_ACCESS_COOKIE="CF_Authorization=<env-owner-jwt>" \
  npm run smoke:access -- \
    --alternate-url "https://simplefolio-<env>.<subdomain>.workers.dev"
  ```
  Verify: no anonymous portfolio payload, no agent access to UI/Server Actions/export, owner allowed on UI/export/`/api/agent/*`, no shared caching headers, alternate URLs disabled.
- [ ] **Scheduled sync run twice on staging** (`docs/cloudflare-operations.md`, section 3.1): the second run creates nothing, and D1 query counts, CPU time, duration and subrequests fit the plan.
- [ ] **Alerting verified**: the failure alert and the missed-run alert both deliver.
- [ ] **Enable schedules** only after the other items pass: set `"crons": ["0 0 * * *"]` under `env.production` in `wrangler.jsonc`. The Tesouro schedule is added the same way.
