# Cloudflare operations: deployment, backup and recovery

Production runs on D1. `wrangler.jsonc` commits no route and no
schedule. Staging is not provisioned. Builds run in Cloudflare Workers Builds
(section 2); the other remote commands here are operator steps.

Related: `docs/cloudflare-access.md` (Access, alerts).

The deployment needs the **Workers Paid** plan: parsing Tesouro Transparente's
CSV (about 15 MB) takes far more CPU than the Free plan allows per invocation.

## 1. Environments

| | staging | production |
| --- | --- | --- |
| Worker | `simplefolio-staging` | `simplefolio` |
| D1 | `simplefolio-staging` | `simplefolio` |

Always pass `--env`. The top-level block of `wrangler.jsonc` exists for local
development and tests; never deploy it.

### Provision (once per environment)

1. `npx wrangler d1 create simplefolio-<env>`.
2. Add the printed UUID as `database_id` under `env.<env>.d1_databases` in
   `wrangler.jsonc`, then review and commit it. It is an identifier, not a
   secret. Until then, deploy refuses to run.
3. Create separate Access applications and a separate agent service token (see
   `docs/cloudflare-access.md`, sections 2 and 3).
4. Log in with `npx wrangler login`, or export `CLOUDFLARE_ACCOUNT_ID` and a
   `CLOUDFLARE_API_TOKEN` limited to Workers Scripts edit and D1 edit.

## 2. Deploy

**Cloudflare Workers Builds** is the automated path. It is configured in the
Cloudflare dashboard, and this repository does not record its triggers or its
build and deploy commands. Nothing in this repository runs the tests remotely,
so run them before pushing:

```bash
npm run typecheck && npm run lint && npm run knip && npm test && npm run test:d1 && npm run test:workerd
```

To deploy from a local checkout, commit first and remove `.env*` and
`.dev.vars*` files:

```bash
npm run deploy:staging              # dry run: prints the commands
npm run deploy:staging -- --apply   # runs them
```

The steps, stopping at the first failure:

1. `npm run cf:build`, which refuses local env files and checks that
   `.open-next` holds none of their values. With `--prebuilt`,
   `npm run cf:build:verify` checks the existing build instead;
2. `npx wrangler d1 migrations apply DB --remote --env <env>`;
3. `npx wrangler deploy --env <env>`.

The script checks neither the git state nor concurrent deploys, and the build
inherits your shell's environment. With `--prebuilt`, make sure `.open-next`
was built from the commit you mean to ship.

### Tesouro Direto quotes

The bond list and bond prices live in D1. A new database has none until a sync
runs: use `Sync All` or `Sync Bond Prices` after the first deploy. The sync
downloads Tesouro Transparente's CSV, and `TESOURO_SOURCE_URL` overrides its
address. A download that ends before the stored quotes is refused.

A day's quotes are published on the next business morning, so the app expects
the previous business day's from 12:00 in São Paulo. `Sync All` and the
scheduled syncs skip the download while the stored quotes and prices are up to
date; `Sync Bond Prices` always downloads.

### Block writes and drain the sync

The app has no read-only mode. To stop writes, prepare a Cloudflare WAF custom
rule for the app hostname, disabled until needed, with action Block:

```
http.host eq "<app hostname>" and http.request.method in {"POST" "PUT" "PATCH" "DELETE"}
```

It survives deploys and rollbacks. Verify it on staging: an authenticated write
must be refused.

It blocks new requests only. A sync already running keeps writing, and the rule
does not see the Cron Trigger. Before a backup that must be final, and before a
rollback:

1. Disable the app Worker's cron trigger (dashboard: Workers,
   the environment's Worker, Settings, Triggers), and remove it from the config so a
   deploy cannot restore it. Cloudflare says a cron change can take up to
   15 minutes to propagate; wait that long. With no cron configured yet, there
   is nothing to disable. Also stop any `Sync All` in the browser.
2. Drain: confirm in the Workers logs that no scheduled or manual sync is still
   running. A scheduled invocation may run for 15 minutes, so one started just
   before propagation ended needs that long again. Without logs, wait 30 minutes
   from disabling the trigger.
3. Only then take the backup. A manual sync started before the block counts.

### Roll back a Worker

After each deploy, record the version ID and whether it reads the current
schema:

```bash
npx wrangler deployments list --env <env>
```

A rollback restores that version's variables and bindings, including `DB`: a
version uploaded before a restore still points at the damaged database. Stop
running and automatic deploys, enable the WAF write block, check that it
refuses a write, stop and drain the sync, check the target version's `DB`
binding (`npx wrangler versions view <version id> --env <env>`), then:

```bash
npx wrangler rollback <version id> --env <env>
```

Never omit the version ID: the default may not be the safe version you
recorded. A rollback does not undo migrations, data or secrets. A later deploy
replaces a rolled-back version without asking, so disable Workers Builds until
the fault is fixed.

## 3. Staging acceptance

With synthetic data only:

- [ ] Access matrix: `npm run smoke:access` (`docs/cloudflare-access.md`, section 5).
- [ ] Create, edit and delete an account and a trade; import a CSV; search;
      charts; every `/api/agent/*` endpoint; export; tax report; manual sync.
- [ ] Provider egress gate passed (section 3.2). Run it first: a provider that
      refuses Cloudflare is a stop condition.
- [ ] Run the scheduled sync twice; the second run creates nothing (section 3.1).
- [ ] A page load writes zero rows: compare D1 `rows_written` in the dashboard
      or `npx wrangler d1 insights simplefolio-staging` before and after.

### Capacity record

Fill from live telemetry against the plan limits current on that day.

| Measure | Dashboard | Scheduled sync | Limit | Headroom |
| --- | --- | --- | --- | --- |
| D1 rows read | | | | |
| D1 rows written | | | | |
| Largest batch time | | | | |
| CPU time | | | | |
| Memory | | | | |
| Bundle size (gzip) | | | | |

Chosen plan: ______. Run `EXPLAIN QUERY PLAN` on anything that scans, and fix
it with an index before considering a cache. Then repeat on a synthetic dataset
with twice the owner's observed accounts, transactions and price rows.

### Local evidence and Cloudflare evidence

The two are not interchangeable.

- **Local evidence**: `wrangler dev` with synthetic fakes, or a provider call
  that leaves from your own machine. It shows that the code and configs work.
  It says nothing about Cloudflare's network, limits or bindings.
- **Cloudflare evidence**: a `wrangler tail` line or Workers log from the
  deployed Worker that served the request. Record the time and Worker name.

A passing result without the matching tail line is not Cloudflare evidence. The
`remote` label in Wrangler's binding table is not either: 4.177.0 prints it even
with `--local`, when nothing remote is connected.

The provider probe (section 3.2) uses `wrangler dev` with a remote service
binding (`tests/smoke/wrangler.probe-trigger.jsonc`). Only `env.staging` exists
in it, it has no route or cron, and it is never deployed. It has not been run
against Cloudflare.

Local rehearsal, with synthetic fake Workers and no Cloudflare access:

```bash
npx vitest run --config vitest.workerd.config.ts staging-triggers
```

Expected: 1 test passes: the probe request and its token are forwarded. The
scheduled handler itself is exercised by `npm run test:workerd`.

### 3.1 Run the scheduled sync twice

**Local evidence**, from a clean checkout with synthetic data in the local D1
(`npx wrangler d1 migrations apply DB --env staging --local` first):

```bash
npm run cf:build
npx wrangler dev --env staging --test-scheduled --ip 127.0.0.1 --port 8787
```

In a second terminal, one at a time:

```bash
curl -sS -w ' %{http_code}\n' http://127.0.0.1:8787/__scheduled
curl -sS -w ' %{http_code}\n' http://127.0.0.1:8787/__scheduled
```

Each answers `200` and logs `[cron-sync]` with status `ok` or an explained
`warning`; the second has `dividendsInserted` 0 and leaves the row counts as
they were. A status of `error` answers `500`.

**Cloudflare evidence** needs the deployed Worker's own Cron Trigger. Enabling
it on staging is a separate reviewed change. Then watch `npx wrangler tail --env staging` for two
runs and compare the row counts:

```bash
npx wrangler d1 execute simplefolio-staging --env staging --remote --command "SELECT (SELECT COUNT(*) FROM transactions) AS transactions, (SELECT COUNT(*) FROM dividend_import_events) AS claims"
```

### 3.2 Provider egress gate

Yahoo and PTAX must answer requests that leave from Cloudflare. The private
probe (`tests/smoke/probe-worker.ts`) runs the app's own integration functions.

```bash
npx wrangler deploy --config tests/smoke/wrangler.probe.jsonc --env staging
npx wrangler secret put PROBE_TOKEN --config tests/smoke/wrangler.probe.jsonc --env staging   # new random value: openssl rand -hex 32
```

Confirm in the dashboard that `simplefolio-provider-probe-staging` has no route,
`workers.dev` or preview URL. Terminal 1:

```bash
npx wrangler dev --config tests/smoke/wrangler.probe-trigger.jsonc --env staging --ip 127.0.0.1 --port 8788
```

Terminal 2:

```bash
npx wrangler tail --config tests/smoke/wrangler.probe.jsonc --env staging
```

Terminal 3:

```bash
read -rs SMOKE_PROBE_TOKEN && export SMOKE_PROBE_TOKEN
npm run smoke:providers -- --url http://127.0.0.1:8788/__probe/providers --invalid-url http://127.0.0.1:8788/invalid-probe --timeout-ms 60000
unset SMOKE_PROBE_TOKEN
```

Expected: exit 0, `Provider smoke probe (workerd, ..., HTTP 200)`, a `PASS` line
for each of the 7 probes, the invalid endpoint refused, **and** the
`/__probe/providers` request in the tail of terminal 2. `workerd` alone proves
nothing: a local run reports it too. Record each provider, duration and the
probe's CPU time from the dashboard. Any failure from Cloudflare blocks enabling the sync.

Then stop both sessions and remove the probe:

```bash
npx wrangler delete --config tests/smoke/wrangler.probe.jsonc --env staging
```

The gate does not cover Tesouro. Cloudflare egress for it is first shown by a
sync on the deployed Worker.

## 4. Backups

```bash
npm run backup:d1 -- --output <path>.sql                              # local D1
npm run backup:d1 -- --output <path>.sql --remote --env production
```

The command exports the schema and then the data into one SQL file, because a
plain `wrangler d1 export` cannot be replayed: it inserts child rows before
their parent tables exist. It refuses to overwrite a file.

- The file is **plain SQL with all your financial data**. Store it encrypted,
  outside the repository and on another device; never upload it as a CI
  artifact.
- The two exports are separate, and each blocks the database while it runs.
  Back up while no one is writing.
- Nothing schedules backups or prunes old ones.

## 5. Restore

Restore into a new, empty database. A database that already has the tables is
refused by the first `CREATE TABLE`.

```bash
# Local rehearsal
npm run restore:d1 -- --file <path>.sql --persist-to <new dir>

# Remote: create simplefolio-<env>-<suffix>, keeping the damaged database. Put
# that name and UUID in env.<env> of wrangler.jsonc, then
npm run restore:d1 -- --file <path>.sql --remote --env <env> --confirm <env>
```

The file carries the migration ledger, so afterwards `npx wrangler d1
migrations apply DB` applies only newer migrations. Compare row counts before
using the database. A failed restore may leave a partial database: discard it
and create another. Deploy to bind the app to the restored database only after
it succeeds. The remote form has never run.

## 6. D1 Time Travel (disposable staging only)

```bash
npx wrangler d1 time-travel info simplefolio-staging --json      # record the bookmark
npx wrangler d1 time-travel restore simplefolio-staging --bookmark <bookmark>
```

It rewinds the database in place and discards later writes. Never use it as a
production rollback without first exporting and reconciling those writes. The
retention window depends on the plan.

## 7. Open items

None of these is recorded as done in this repository.

- [ ] Provisioned staging and scoped tokens.
- [ ] Workers Builds triggers and commands checked and recorded here.
- [ ] Access policies, WAF rule and disabled alternate URLs, verified.
- [ ] Failure and missed-run alerts for sync and backups.
- [ ] Dividend follow-ups: a sync landing between a manual dividend and its DRIP
      can size a later DRIP wrongly; unresolved claims; moved orphan DRIP.
- [ ] Full-size Tesouro source on Cloudflare: format, publication time,
      duration, CPU and memory; then the Tesouro schedule.
- [ ] Capacity record and the test at twice the observed history.
- [ ] Provider egress gate (section 3.2) and two scheduled sync runs (section 3.1).
      The probe has no D1 binding, so section 3.2 can run without a staging
      app; its Worker only carries the staging name.
- [ ] The deployed app Worker's Cron Trigger, on Cloudflare.
- [ ] Delete any deployed `simplefolio-sync*` Worker and the app's `CRON_SECRET`
      secret, left from the two-Worker setup.
- [ ] WAF write block created and tested.
- [ ] A verified remote backup of production D1, and its restore drill.
- [ ] Time Travel and Worker rollback drills.

Enabling a schedule is a deliberate change: add the cron to that environment in
`wrangler.jsonc`.
