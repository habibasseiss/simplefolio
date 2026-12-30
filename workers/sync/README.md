# Scheduled Sync Worker (`simplefolio-sync`) & Deploy-Time Access Runbook

Private scheduled Cloudflare Worker that triggers Simplefolio's daily sync (`POST /api/cron/sync`) through a private Worker-to-Worker service binding (`APP` -> `simplefolio`), plus the deploy-time security, Access, secret-store, maintenance-mode, and monitoring runbook.

> **Status — Pre-Cutover Gates Not Yet Executed**
>
> Everything below under **Cloudflare Access Policies**, **Secret Provisioning**, **Staging Verification**, and **Monitoring / Missed-Run Alerts** documents **pre-cutover gates** to execute during staging and deployment. The production D1 database, R2 bucket and Tesouro publisher (schedule disabled) exist; neither the app nor the sync Worker is deployed, and no secret, Access policy or schedule has been set up from this repository (`docs/cloudflare-operations.md`, status).

---

## 1. Security & Scheduling Posture (Local Repo Defaults)

- **No public HTTP endpoint on schedulers**:
  - `workers/sync/wrangler.jsonc`: `workers_dev: false`, `preview_urls: false`, no `routes`, and no `fetch` handler in `workers/sync/index.ts`.
  - `workers/tesouro/wrangler.jsonc`: `workers_dev: false`, `preview_urls: false`, no `routes`, and no `fetch` handler in `workers/tesouro/index.ts`.
- **No alternate domains or preview URLs on the app Worker**:
  - `wrangler.jsonc`: `workers_dev: false`, `preview_urls: false`, and no public custom domain bound until Access policies are verified on staging.
- **Both schedules disabled before cutover**:
  - `workers/sync/wrangler.jsonc`: `"triggers": { "crons": [] }` (target post-cutover schedule: `0 0 * * *` UTC).
  - `workers/tesouro/wrangler.jsonc`: `"triggers": { "crons": [] }` (target post-cutover schedule: `15 12,14,16,18,20,22 * * MON-FRI`).
- **Least privilege**:
  - `simplefolio-sync` holds **no D1 or R2 bindings**. It only holds the `APP` service binding and `CRON_SECRET`.
- **Defense-in-depth for `/api/cron/sync`**:
  - `src/proxy.ts` validates ingress once on the original incoming request (before Next.js / OpenNext rewrite host/URL or synthesize `x-forwarded-*` headers), rejecting any request carrying Cloudflare edge/Access/proxy/browser headers (`cf-ray`, `cf-connecting-ip`, `cf-access-*`, `x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `origin`, `cookie`, etc.), mismatched `Host`, or non-internal hostnames (with `CRON_INTERNAL_ONLY="true"` in `wrangler.jsonc`, ONLY `https://cron.simplefolio.internal` is accepted) with HTTP `403` **even if a valid `Authorization: Bearer <CRON_SECRET>` is supplied**.
  - `src/app/api/cron/sync/route.ts` enforces maintenance mode (`503`) and constant-time SHA-256 Bearer secret verification (`401`) on requests that pass the proxy boundary.
- **Enforced clean build guard (`scripts/cf-build-guard.ts`)**:
  - `npm run cf:build` runs `scripts/cf-build-guard.ts`, which **fails closed** before building if any local `.env*` or `.dev.vars*` file (other than `.env.example` / `.dev.vars.example`) exists in the repo root or worker directories, and **fails closed** after building if `.open-next` contains any copied `.env*`/`.dev.vars*` file or any non-empty object in `.open-next/cloudflare/next-env.mjs`.
  - Run `npm run cf:build:verify` before any deploy to re-verify `.open-next` is clean. Never deploy an `.open-next` directory built from a workspace containing local `.env*` or `.dev.vars*` files.
- **Sanitized sync diagnostics**:
  - Sync services emit only allowlisted structured error metadata (`event`, `errorName`, `category`, safe `code`/`httpStatus`) to logs—never raw caught `Error` objects, Drizzle SQL/query parameters, symbols, quantities, or credentials—and redact Basic/Bearer/multi-cookie/JSON credential patterns from reports and alerts.
- **No shared caching for personalized responses**:
  - Both `next.config.ts` and `src/proxy.ts` emit `Cache-Control: private, no-store, no-cache, must-revalidate`, `CDN-Cache-Control: no-store`, `Cloudflare-CDN-Cache-Control: no-store`, `Pragma: no-cache`, and `Vary: Cookie, CF-Access-Jwt-Assertion, CF-Access-Client-Id, Authorization` on every non-static route.

---

## 2. Pre-Cutover Gate — Cloudflare Zero Trust Access & Ingress Policies

`<env>` is `staging` or `production`. Each has its own hostname, Workers,
`CRON_SECRET`, agent service token and owner session; never reuse one across
them. Its Workers are `simplefolio-<env>`, `simplefolio-sync-<env>` and
`simplefolio-tesouro-ingest-<env>`.

Provision these policies on the staging hostname first (**with synthetic data only — prove Access is enforced before attaching any personal data**), then replicate with separate resources/credentials for production.

### 2.1 Custom Hostname & Disabled Alternate URLs
1. Confirm `workers_dev: false` and `preview_urls: false` remain set in `wrangler.jsonc`, `workers/sync/wrangler.jsonc`, and `workers/tesouro/wrangler.jsonc`.
2. Verify in the Cloudflare Dashboard that neither `<worker>.<subdomain>.workers.dev` nor version preview URLs are enabled for any of the three Workers of the environment.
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
- **Verification invariant**: The agent token MUST only pass `/api/agent/*` and MUST be rejected on `/`, `/dashboard`, `/accounts/*`, Server Action `POST`s, `/api/export/*`, and `/api/cron/*`.

### 2.4 Public Cron Path Denial (`<host>/api/cron/*`)
- **Layer 1 — Cloudflare WAF Custom Rule (Required)**:
  - Expression: `(http.host eq "<host>" and starts_with(lower(http.request.uri.path), "/api/cron/"))`
  - Action: `Block` (returns HTTP `403` at the edge before invoking the Worker, even if a valid Bearer or Access token is sent).
- **Layer 2 — Access Application (`<host>/api/cron/*`, Optional Defense-in-Depth)**:
  - Action: `Block` for `Everyone`.
- **Layer 3 — App Worker (`src/proxy.ts` + `src/app/api/cron/sync/route.ts`, Already Implemented)**:
  - Denies public/edge/spoofed requests with HTTP `403` while allowing Worker-to-Worker `APP.fetch("https://cron.simplefolio.internal/api/cron/sync")` with constant-time Bearer verification.

### 2.5 Edge Cache Bypass Rule (Belt-and-Suspenders)
- Add a Cloudflare Cache Rule on `<host>`:
  - Expression: `(http.host eq "<host>" and not starts_with(http.request.uri.path, "/_next/static/"))`
  - Setting: **Bypass cache** (reinforces the app's `private, no-store` and `Cloudflare-CDN-Cache-Control: no-store` headers).

---

## 3. Pre-Cutover Gate — Secrets & Environment Variables

Use **distinct secrets per environment** (staging vs production). Never commit secrets to git, `wrangler.jsonc`, or `.env` during `npm run cf:build` (OpenNext copies `.env` entries into `.open-next/cloudflare/next-env.mjs` and `.open-next/server-functions/default/.env`; `npm run cf:build` enforces `scripts/cf-build-guard.ts` and fails closed if any local `.env*`/`.dev.vars*` files or embedded values are present). Build staging and production bundles from a clean checkout without local `.env*` or `.dev.vars*` files, and verify with `npm run cf:build:verify` before deploying.

1. **Generate and store `CRON_SECRET` in BOTH Workers' secret stores**:
   ```bash
   # Generate a 32-byte random secret locally (do not commit or log):
   openssl rand -hex 32

   # Provision identical value in both Workers for the target environment:
   npx wrangler secret put CRON_SECRET --env <env>
   npx wrangler secret put CRON_SECRET --config workers/sync/wrangler.jsonc --env <env>
   ```
2. **Non-secret app `vars` in `wrangler.jsonc`** (already configured with existing semantics):
   - `CURRENCIES`: `"USD,BRL"` (first entry is default display currency)
   - `NRA_TAX`: `"0.30"` (non-US resident dividend withholding tax rate)
   - `MAINTENANCE_MODE`: `"true"` in production, the safe default until cutover is accepted (`--unfreeze` overrides it); `"false"` elsewhere
   - `CRON_INTERNAL_ONLY`: `"true"` (enforce service-binding-only cron ingress)
3. **Agent Access Service Token credentials**:
   - Store `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, and `SIMPLEFOLIO_ACCESS_HOST` **only** on the agent client machine.
   - Follow `skills/simplefolio/SKILL.md` so credentials are sent only to the trusted `https://` hostname and never forwarded to redirects or localhost.

---

## 4. Temporary Maintenance Mode (Cutover Write Freeze)

Used during the Task 11 migration window to freeze mutations while keeping authenticated reads online:

1. **Enable**: `npm run deploy:<env> -- --apply --confirm simplefolio-<env> --freeze`
   from a local checkout (`docs/cloudflare-operations.md`, section 2, which also
   covers stopping and draining the sync).
   - `src/proxy.ts` immediately denies all mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`), including Server Action `POST`s and `POST /api/cron/sync`, with HTTP `503`, `Retry-After: 300`, and `X-Maintenance-Mode: active`.
   - Mutating Server Actions and `POST /api/cron/sync` also check `MAINTENANCE_MODE` directly as defense-in-depth.
   - Authenticated `GET`/`HEAD` requests (dashboard, accounts, reports, `/api/agent/*`, `/api/export/transactions`) remain available.
2. **Verify**:
   ```bash
   SMOKE_ACCESS_URL="https://<host>" npm run smoke:access -- --expect-maintenance
   ```
   Confirm an attempted edit is rejected (`503`) and D1 row counts remain unchanged.
3. **Disable post-cutover**: deploy with `--unfreeze`.

---

## 5. Pre-Cutover Gate — Monitoring, Partial-Failure & Missed-Run Alerts

### 5.1 Sync Execution Semantics & Structured Logs
`POST /api/cron/sync` preserves the exact step order (`prices` -> `dividends` -> `PTAX rates` -> `FX snapshot backfill`), continues later steps after step or item errors, keeps Task 6 dividend replay protection active for both manual and scheduled sync, calls `revalidatePath("/", "layout")` after writes, and emits structured JSON logs with secret redaction:

| `status` | Meaning | `simplefolio-sync` behavior | Log level |
| --- | --- | --- | --- |
| `ok` | All 4 steps succeeded, 0 errors, 0 warnings | Returns `SyncReport` (invocation succeeds) | `console.log` |
| `warning` | All 4 steps succeeded, 0 errors, non-fatal warnings (e.g., stale/partial Tesouro release or skipped unverified historical dividend) | Returns `SyncReport` with sanitized `warnings` logged | `console.warn` |
| `partial` | 1–3 steps failed OR any step returned non-empty `errors` (`prices.errors`, `dividends.errors`, `ptaxSync.errors`) | Logs counts, duration, sanitized `failures` & `warnings`; throws `ScheduledSyncError` (`status: "partial"`) | `console.error` |
| `failed` | All 4 steps failed OR missing/wrong secret, HTTP error, or non-`SyncReport` response | Logs sanitized failure; throws `ScheduledSyncError` (`status: "failed"`) | `console.error` |

### 5.2 Alert Configuration (Pre-Cutover Gate — Provision Before Enabling Cron)
1. **Partial & Total Failure Alerts**:
   - Because `simplefolio-sync` throws `ScheduledSyncError` on `partial` and `failed` runs, Cloudflare Workers marks the Cron Trigger execution as errored.
   - Enable Workers Logs / Observability (or a Tail Worker) and configure Cloudflare Notifications to alert the owner on:
     - Any `simplefolio-sync` scheduled invocation error (`outcome != "ok"`).
     - Structured log alerts matching `[sync-worker]` with `"status":"warning"` (e.g., persistent stale/partial Tesouro Direto release).
2. **Missed-Run Alert (Dead-Man's Switch — Required Pre-Cutover Gate)**:
   - Cloudflare Cron Triggers do not page when a schedule fails to fire or is left disabled.
   - Provision an external dead-man's-switch check (e.g., a 24h period + 1h grace monitor aligned to `00:00 UTC`, or a scheduled external check querying Cloudflare Workers Analytics / Logs API) that alerts if no successful `simplefolio-sync` completion (`event: "sync.completed"`) is observed within 25 hours.
   - Test both a simulated partial failure alert and a missed-run alert in staging before enabling production `0 0 * * *`.

---

## 6. Pre-Cutover Gate — Staging Verification Checklist

Complete every gate on synthetic staging **before** attaching owner data or enabling `"crons": ["0 0 * * *"]`:

- [ ] **Task 6 dividend follow-ups** landed and verified before enabling automated scheduling.
- [ ] **Clean build guard passed** from a clean checkout without `.env*` / `.dev.vars*` files: run `npm run cf:build` and `npm run cf:build:verify`, confirming zero copied `.env*` files and empty `{}` exports in `.open-next/cloudflare/next-env.mjs` (never deploy a workspace `.open-next` built alongside local secrets).
- [ ] **Isolated synthetic staging deployed** with `workers_dev: false`, `preview_urls: false`, Access policies, WAF `/api/cron/*` block rule, edge cache bypass rule, and staging `CRON_SECRET` in both Workers.
- [ ] **Access smoke suite passed against the environment** (requires positive Access redirect or Access 403 evidence—never 404/405/503—and reports an explicit skip if `--alternate-url` is omitted).

  A Worker that does not exist also looks disabled, so first confirm that all three exist under these names, and note each version ID:
  ```bash
  npx wrangler versions list --env <env>
  npx wrangler versions list --config workers/sync/wrangler.jsonc --env <env>
  npx wrangler versions list --config workers/tesouro/wrangler.jsonc --env <env>
  ```
  Then run it with that environment's credentials, listing every `workers.dev` URL. Add one `--alternate-url "https://<first 8 characters of the version ID>-<worker>.<subdomain>.workers.dev"` per deployed version preview URL:
  ```bash
  SMOKE_ACCESS_URL="https://<env-host>" \
  CF_ACCESS_CLIENT_ID="<env-agent-id>" \
  CF_ACCESS_CLIENT_SECRET="<env-agent-secret>" \
  OWNER_ACCESS_COOKIE="CF_Authorization=<env-owner-jwt>" \
  CRON_SECRET="<env-cron-secret>" \
  npm run smoke:access -- \
    --alternate-url "https://simplefolio-<env>.<subdomain>.workers.dev" \
    --alternate-url "https://simplefolio-sync-<env>.<subdomain>.workers.dev" \
    --alternate-url "https://simplefolio-tesouro-ingest-<env>.<subdomain>.workers.dev"
  ```
  Verify: no anonymous portfolio payload, no agent access to UI/Server Actions/export/cron, public cron denied even with valid Bearer + spoofed headers, owner allowed on UI/export/`/api/agent/*`, no shared caching headers, alternate URLs disabled.
- [ ] **Maintenance mode verified on staging**: enable `MAINTENANCE_MODE="true"`, confirm rejected edit (`503`) + unchanged D1 row counts + working authenticated reads, then restore `"false"`.
- [ ] **Full staging sync exercised twice back-to-back** with the private trigger (`docs/cloudflare-operations.md`, section 3.1):
  - Verify internal service-binding call succeeds (`status: "ok"` or expected `"warning"`).
  - Verify idempotency on second run (no duplicate dividends/DRIP buys).
  - Verify fresh UI/API views immediately reflect scheduled writes (`revalidatePath("/", "layout")`) and manual `Sync All` / `Clear Cache` revalidation works.
  - Inspect Cloudflare Workers telemetry for **D1 query counts**, **CPU time**, **wall-clock duration**, and **subrequest budgets** against plan limits.
- [ ] **Alerting verified**: confirm partial-failure alert and missed-run dead-man's-switch alert both deliver notifications.
- [ ] **Enable post-cutover schedules** only after cutover completes: set `"crons": ["0 0 * * *"]` under `env.production` in `workers/sync/wrangler.jsonc` (and Tesouro schedule per `workers/tesouro/README.md`).
