# Cloudflare operations: deployment, backup and recovery

Status (production, 2026-12-30): D1 is provisioned and still blank. R2 is
provisioned, and the publisher `simplefolio-tesouro-ingest-production` is
deployed with its schedule disabled (version
`16cb85d3-1cb5-4cf8-a903-c8d39063e32e`). `active.json` was read back from the
remote bucket: release `20261230T225621Z-9569a53e`, 180276 rows, latest date
2026-12-29. **Neither the app nor the sync Worker is deployed**, no
`CRON_SECRET` is set, and no schedule is enabled. The production hostname still
reaches the NAS. Staging is not provisioned, and the owner chose to go directly
to production (section 11, "Private direct path"). Every remote command is an
operator step. The local drills in `tests/ops/` use synthetic data only.

Related: `workers/sync/README.md` (Access, secrets, alerts),
`workers/tesouro/README.md` (ingestion and history overrides).

## 1. Environments

| | staging | production |
| --- | --- | --- |
| App Worker | `simplefolio-staging` | `simplefolio-production` |
| Sync Worker | `simplefolio-sync-staging` | `simplefolio-sync-production` |
| Publisher | `simplefolio-tesouro-ingest-staging` | `simplefolio-tesouro-ingest-production` |
| D1 | `simplefolio-staging` | `simplefolio-production` |
| R2 | `simplefolio-tesouro-staging` | `simplefolio-tesouro-production` |

Always pass `--env`. The top-level blocks in the three Wrangler configs exist
for local development and tests; a bare `wrangler deploy` would use them, and
may auto-provision resources. Never run it.

### Provision (once per environment)

1. `npx wrangler d1 create simplefolio-<env>` and
   `npx wrangler r2 bucket create simplefolio-tesouro-<env>`.
2. Add the printed UUID as `database_id` under `env.<env>.d1_databases` in
   `wrangler.jsonc`, then review and commit it. It is an identifier, not a
   secret. Until then, deploy and remote backup refuse to run.
3. Create separate Access applications, a separate agent service token and a
   separate `CRON_SECRET` (see `workers/sync/README.md`, sections 2 and 3).
4. Create a deploy API token per environment, limited to this account, with
   only Workers Scripts edit, D1 edit and Workers R2 Storage edit (add Workers
   Routes edit for that zone only if Wrangler manages the custom domain).
   Verify the minimum set on staging. Cloudflare may not allow narrowing a
   token to one Worker, database or bucket; if so, use separate accounts where
   production isolation matters.
5. In GitHub, create the environments `staging` and `production` with secret
   `CLOUDFLARE_API_TOKEN` and variables `CLOUDFLARE_ACCOUNT_ID` and
   `D1_DATABASE_ID`. Require a reviewer on `production` and restrict it to
   `main`.

## 2. Deploy

The first production deployment follows section 11 instead: it applies
migrations, and the data transfer needs a blank database.

**Staging and, for now, production use local deploys and local `--freeze`.**
GitHub offers manual runs only for workflows on the default branch, and
`.github/workflows/cloudflare.yml` is not on `main` yet. Until it is merged
there, its deploy and freeze jobs cannot be started (the `checks` job still runs
on pushes to the branches it lists).

Deploy only from a clean, committed checkout without `.env*` or `.dev.vars*`.
Never deploy an existing `.open-next`.

```bash
# Check only: no remote call, nothing written.
npm run deploy:staging -- --database-id <uuid>

# Build first, in a shell that has no Cloudflare token or other secret.
npm run cf:build

# Deploy that build.
export CLOUDFLARE_ACCOUNT_ID=<account id>
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
npm run deploy:staging -- --database-id <uuid> --apply --confirm simplefolio-staging --prebuilt
```

`--prebuilt` refuses unless `.open-next` is a verified build of the clean commit
that is checked out. CI builds and deploys this way. Without it, `--apply`
builds by itself. A `cf:build` given any extra argument (`--skipNextBuild`,
`--openNextConfigPath`, ...) is never accepted: rebuild without arguments.

**What the isolation covers.** The build inherits only `PATH`, `TMPDIR`, `LANG`
and `CI`, with an empty temporary `HOME`, so it gets no token, key or stored
Wrangler login through its environment. Wrangler and OpenNext get the
Cloudflare credentials and proxy settings only. This is not a sandbox: build
code runs as your user and can still read files by absolute path, and, on
Linux, the environment of a parent process. Building first without the token
removes the second risk; a hostile dependency needs a separate user or machine.

`--apply` does, stopping at the first failure:

1. refuse uncommitted changes and env files, and a frozen or rolled-back app
   (see below); build with the clean-build guard, or verify it with `--prebuilt`;
2. check that the account's D1 with the configured name has the expected UUID;
3. apply pending migrations (equivalent to
   `npx wrangler d1 migrations apply DB --env <env> --remote`);
4. deploy the publisher, with no schedule;
5. require a valid `active.json` in the environment's bucket;
6. check the freeze again and refuse if anything was deployed since step 1;
7. deploy the app, then check that this upload is the only new deployment and
   that it is frozen only if `--maintenance` was passed. If not, or if that
   cannot be read, restore maintenance and exit nonzero;
8. deploy the sync Worker, only after step 7 passed.

`--apply` needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`: the freeze
check reads the Workers API, so `wrangler login` alone is not enough.

The database name must be `simplefolio-<env>` or `simplefolio-<env>-<suffix>`
(a restored one). The UUID is its identity. Each Worker must bind exactly the
resources in section 1; any other binding or key is refused.

### First Tesouro publication

On a first deployment step 5 stops until data is published. The publisher has
no HTTP handler, so run its scheduled handler once from a clean checkout.
`workers/tesouro/wrangler.publish.jsonc` differs from the publisher's config
only in `"remote": true` on each environment's R2 binding. **The command below
writes to the real bucket.**

```bash
npx wrangler dev --config workers/tesouro/wrangler.publish.jsonc --env <env> --test-scheduled
```

Before going on, the binding table it prints must show `TESOURO_BUCKET` as
`simplefolio-tesouro-<env>` in mode **remote**. If it says `local`, stop: the
data would only reach `.wrangler/state`. Then, in a second terminal:

```bash
curl "http://localhost:8787/__scheduled"
# After the log shows "published", stop wrangler dev and read it back:
npx wrangler r2 object get simplefolio-tesouro-<env>/active.json --remote --pipe
```

Only a readback with the new `versionId` and `latestBaseDate` counts. Then run
the deploy again. **During the production cutover, do not run the plain command
above:** use the `--maintenance` command of section 11, step 8, so the first
deployment stays frozen. This procedure has not been run against Cloudflare.

### Maintenance (write freeze)

**Emergency route: freeze from a local checkout.** It changes only
`MAINTENANCE_MODE` on the deployed app: no build, migration, R2, clean checkout,
review or queue. Keep a checkout with `npm ci` done, the account ID and a token
for each environment ready before you need them.

```bash
export CLOUDFLARE_ACCOUNT_ID=<account id>
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
npm run deploy:<env> -- --apply --confirm simplefolio-<env> --freeze
```

Then check that an authenticated write is refused, and stop and drain the sync
(below): a freeze does not stop a run that has started.

The CI mode `freeze-only` is a secondary route. It cannot be started until the
workflow is on the default branch, and for production it waits for the protected
environment's required reviewer.

`--maintenance` is a full deploy that stays frozen, and `--unfreeze` one that
deploys `MAINTENANCE_MODE` `"false"`, whatever is configured; neither needs a
new commit. Each checks the deployed state and, if it is not the requested one,
restores maintenance and fails before the sync Worker is deployed. While the app
is frozen or rolled back, a normal deploy refuses; among deploys, `--unfreeze`
is the only way to lift it. Neither form stops schedules or writers outside the
app.

A normal deploy also refuses, before any step, while the configured
`MAINTENANCE_MODE` is on. Production commits `"true"`, the safe default, so
normal production deploys (also CI mode `normal`) stay refused until a later,
reviewed release commits `"false"`. Do that only after cutover and the first
sync are accepted: it changes the release, so never between the comparison
approval and the unfreeze. Until then `--unfreeze` on a live app would also lift
an emergency freeze made before the run started.

**A deploy in progress can replace a freeze.** The freeze job is deliberately
not in the deploy's concurrency group, so it never waits. Right after freezing,
cancel every queued or running deploy of that environment:

```bash
gh run list --workflow cloudflare.yml   # queued and in_progress runs
gh run cancel <run id>                  # not the freeze-only run
```

Stop local deploys too. Cancelling does not undo an upload already sent, so wait
until every run has ended, then check the freeze again: rerun `--freeze` and
confirm that an authenticated write is refused. A deploy that sees the change
restores maintenance and fails, but that is a safety net: it needs the Workers
API, and its own cancellation can stop it first. If it reports that the app is
not confirmed frozen, enable the independent freeze below.

### Stop and drain the sync

A freeze blocks new requests only. `/api/cron/sync` checks maintenance on entry,
so a sync already running keeps writing. Before a backup that must be final, and
before a rollback:

1. Disable the sync Worker's cron trigger (dashboard: Workers,
   `simplefolio-sync-<env>`, Settings, Triggers), and remove it from the config
   so a deploy cannot restore it. Cloudflare says a cron change can take up to
   15 minutes to propagate; wait that long. With no cron configured yet, there
   is nothing to disable. Also stop any manual trigger session (section 3.1) and
   any `Sync All` in the browser.
2. Drain: confirm in the Workers logs of both Workers that no scheduled or
   manual sync is still running. A scheduled invocation may run for 15 minutes,
   so one started just before propagation ended needs that long again. Without
   logs, wait 30 minutes from disabling the trigger.
3. Only then take the backup. A manual sync started before the freeze counts.

`--freeze` refuses when the deployed version is not the latest upload (after a
rollback), because patching settings would redeploy that upload.

**Independent freeze.** Prepare a Cloudflare WAF custom rule for the app
hostname, disabled until needed, with action Block:

```
http.host eq "<app hostname>" and http.request.method in {"POST" "PUT" "PATCH" "DELETE"}
```

It survives deploys and rollbacks. It does not see the sync Worker's service
binding, so also stop and drain the sync (above). Verify both on staging: an
authenticated write must be refused.

### Secrets

After the first deployment of an environment, set its `CRON_SECRET`, identical
on both of its Workers and different from the other environment's:

```bash
npx wrangler secret put CRON_SECRET --env <env>
npx wrangler secret put CRON_SECRET --config workers/sync/wrangler.jsonc --env <env>
```

### Without CI

Run the same commands the `checks` job lists in
`.github/workflows/cloudflare.yml`, then the deploy command above.

### Roll back a Worker

After each deploy, record the app's version ID and whether it reads the current
schema:

```bash
npx wrangler deployments list --env <env>
```

A rollback restores that version's variables, including `MAINTENANCE_MODE`, so
an app-level freeze is lost. It also restores that version's
bindings, including `DB`: a version uploaded before a restore still points at the damaged database.
Cancel running deploys, enable the independent freeze, check that it refuses a
write, stop and drain the sync, then name the recorded safe version and the UUID
of the database that must stay connected:

```bash
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...
npm run deploy:<env> -- --apply --confirm simplefolio-<env> \
  --rollback <version id> --database-id <current uuid> --external-freeze-verified
```

It refuses unless the deployed and the target version both bind that UUID as
`DB`, and the account lists it as a `simplefolio-<env>` database. A missing,
mismatched or ambiguous answer is a refusal. There is no override: to run old
code against a restored database, deploy that code with the new binding. Never
use the dashboard's or `wrangler`'s rollback, which do not check this.

Keep the independent freeze until the version is verified. A rollback does not
undo migrations, data or secrets. Never run `wrangler rollback` without a
version ID: its default is usually the release from before the freeze.

## 3. Staging acceptance

With synthetic data only:

- [ ] Access matrix: `npm run smoke:access` (`workers/sync/README.md`, section 6).
- [ ] Create, edit and delete an account and a trade; import a CSV; search;
      charts; every `/api/agent/*` endpoint; export; tax report; manual sync.
- [ ] Provider egress gate passed (section 3.2). Run it first: a provider that
      refuses Cloudflare is a stop condition.
- [ ] Run the scheduled sync twice; the second run creates nothing (section 3.1).
- [ ] A page load writes zero rows: compare D1 `rows_written` in the dashboard
      or `npx wrangler d1 insights simplefolio-staging` before and after.
- [ ] No request goes to a Docker hostname or a NAS URL (check Workers logs).

### Capacity record

Fill from live telemetry against the plan limits current on that day.

| Measure | Dashboard | Sync | Limit | Headroom |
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

Both procedures below use `wrangler dev` with a remote service binding
(`workers/sync/wrangler.trigger.jsonc`,
`tests/smoke/wrangler.probe-trigger.jsonc`). Only `env.staging` exists in them,
they have no route or cron, and they are never deployed. The handler runs on
your machine, on `127.0.0.1`; Wrangler creates a temporary proxy preview on the
account for the length of the session to reach the staging Worker. Neither
procedure has been run against Cloudflare.

Local rehearsal, with synthetic fake Workers and no Cloudflare access:

```bash
npx vitest run --config vitest.workerd.config.ts staging-triggers
```

Expected: 3 tests pass. The real sync handler runs twice and the real ingress
check accepts both; a wrong secret fails with 401; the probe request and its
token are forwarded.

### 3.1 Run the staging sync twice

Needs a deployed staging app with `CRON_SECRET` set, `MAINTENANCE_MODE`
`false`, synthetic data including a holding that pays dividends, and a Wrangler
login or token for the account. Record the row counts first:

```bash
npx wrangler d1 execute simplefolio-staging --env staging --remote --command "SELECT (SELECT COUNT(*) FROM transactions) AS transactions, (SELECT COUNT(*) FROM dividend_import_events) AS claims"
```

Terminal 1. The secret goes into an owner-only file outside the checkout, not
into the command line. Keep
`CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV` unset: set to `false`, as in CI, it
makes Wrangler ignore `--env-file`.

```bash
dir=$(mktemp -d)
read -rs CRON_SECRET   # paste the staging value
(umask 077; printf 'CRON_SECRET=%s\n' "$CRON_SECRET" > "$dir/cron.env"); unset CRON_SECRET
env -u CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV npx wrangler dev --config workers/sync/wrangler.trigger.jsonc --env staging --test-scheduled --env-file "$dir/cron.env" --ip 127.0.0.1 --port 8787
```

Do not add `--local`: the binding would look for a Worker on your machine.
Before going on, the output must show `env.APP (simplefolio-staging)` in mode
`remote`, `env.CRON_SECRET ("(hidden)")`, and no error from the remote session.

Terminal 2, the deployed staging app:

```bash
npx wrangler tail --env staging
```

Terminal 3. Wait for the first command to return before running the second:

```bash
curl -sS -w ' %{http_code}\n' http://127.0.0.1:8787/__scheduled
# record the row counts again (command above)
curl -sS -w ' %{http_code}\n' http://127.0.0.1:8787/__scheduled
# and again
```

Expected evidence:

| Where | First run | Second run |
| --- | --- | --- |
| curl | `Ran scheduled event 200` | the same |
| Terminal 1, `[sync-worker]` | `sync.completed`, `status` `ok` or an explained `warning` | the same, `dividendsInserted` 0 |
| Terminal 2 | one `POST https://cron.simplefolio.internal/api/cron/sync` | a second one |
| Row counts | may grow | identical to after the first run |

Then check in the UI and `/api/agent/*` that the new values show. Stop
`wrangler dev` with Ctrl-C and `rm -rf "$dir"`.

Stop and record if curl prints 500: `httpStatus` 401 is a secret mismatch, 503
is maintenance, and 403 means the ingress check refused the proxied request, so
this method does not work as written. Do not relax the check.

This does **not** show that the deployed `simplefolio-sync-staging` Worker, its
secret or a cron trigger work, and it does not exercise alerts or that Worker's
CPU and time limits. Those stay open: staging keeps `crons` empty, so testing
them needs a separate reviewed change.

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
probe's CPU time from the dashboard. Any failure from Cloudflare blocks cutover.

Then stop both sessions and remove the probe:

```bash
npx wrangler delete --config tests/smoke/wrangler.probe.jsonc --env staging
```

The gate does not cover Tesouro. Publishing with
`wrangler.publish.jsonc` (section 2) downloads the CSV from your machine, so it
is local evidence only for that source; Cloudflare egress for Tesouro is first
shown by a publisher run on Cloudflare.

## 4. Backups

`npm run backup:d1` exports D1, encrypts it (gzip, AES-256-GCM) and writes
`<env>-<timestamp>.sql.gz.enc` plus `.manifest.json`. The plaintext manifest
holds the environment, database name and UUID, time, Time Travel bookmark and
migration ledger, and the encryption authenticates it. Per-table counts and
hashes are inside the encrypted file. The command reads the copy back before
reporting success.

**Backup formats.** This release writes format 2 and reads formats 1 and 2.
An older checkout cannot read format 2 (it fails with `ZodError`), so restore
with this release or a later one. Format 1 manifests expose unkeyed hashes of
every table, which lets someone holding one test guesses about small tables.
They cannot be edited, because the manifest is authenticated. Keep them as
private as the key allows; once a newer backup is verified and no rollback
needs the old one, delete its manifest and `.enc` file from both `--out` and
`--offsite`, and from any other copy. Retention pruning also removes them in
time.

```bash
export BACKUP_ENCRYPTION_KEY=...   # openssl rand -hex 32, kept off both disks
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...
npm run backup:d1 -- --env production \
  --out /srv/simplefolio-backups --offsite /mnt/offsite/simplefolio \
  --prune --keep-daily 30 --keep-monthly 12
```

- Losing the key loses every backup. Store it in a password manager.
- `--offsite` must already exist on another device than `--out` and hold the
  marker file. Create it once, with the volume mounted:
  `touch /mnt/offsite/simplefolio/.simplefolio-offsite`. A missing mount then
  fails the run. The tool cannot tell two partitions of one disk apart, so
  choosing separate hardware is the operator's job.
- The plaintext dump exists briefly in an owner-only temporary directory.
- `d1 export` blocks the database while it runs; schedule it off-hours.
- Inside the repository, only `private/` and `backups/` are accepted.
- Never upload a backup as a CI artifact.
- 30 daily and 12 monthly copies are a starting point; the owner decides.

### Daily schedule (not installed)

Run it from an owner-controlled machine. Example crontab line, with the
variables in a file only that user can read:

`cron` starts with a minimal `PATH`, which lacks a Node installed by nvm, and
sourcing a file passes on only what it exports. `backup.env` (`chmod 600`):

```bash
export PATH="$HOME/.nvm/versions/node/<version>/bin:$PATH"
export BACKUP_ENCRYPTION_KEY=<64 hex characters>
export CLOUDFLARE_ACCOUNT_ID=<account id>
export CLOUDFLARE_API_TOKEN=<token>
```

Run the line once by hand under `env -i HOME="$HOME" sh -c '...'` to prove that
it needs nothing from your login shell.

```cron
30 3 * * * . $HOME/.config/simplefolio/backup.env && cd $HOME/simplefolio-ops && npm run backup:d1 -- --env production --out /srv/simplefolio-backups --offsite /mnt/offsite/simplefolio --prune
```

Alert when it exits nonzero, and when no new manifest appears within 25 hours.

## 5. Restore

Restore always goes into a new, empty database, using the release that wrote
the backup (the ledger must match). A raw `d1 export` cannot be replayed: it
creates and fills child tables before their parents. `restore:d1` applies the
migrations, which records the ledger, inserts rows parent first with bound
values, and compares every table with the manifest. A remote restore accepts
only a backup of the same environment, into a database named for it whose UUID
the account confirms. A local restore is a rehearsal and accepts any backup.

```bash
# Local rehearsal
npm run restore:d1 -- --target local --persist-to <new dir> --from <manifest>

# Remote: create simplefolio-<env>-<suffix>, keeping the damaged database. Put
# that name and UUID in env.<env> of wrangler.jsonc, then
npm run restore:d1 -- --target remote --env <env> --database-id <new uuid> \
  --confirm-inactive --from <manifest>
```

A failed restore leaves a partial database: discard it and create another.
Deploy to bind the app to the restored database only after it succeeds. The
remote form has never run.

### Shadow comparison of a remote database

`parity:capture` reads local D1 only, so compare through a backup:

```bash
npm run backup:d1 -- --env <env> --out private/shadow --offsite /mnt/offsite/simplefolio
npm run restore:d1 -- --target local --persist-to private/shadow-d1 --from private/shadow/<manifest>
npm run parity:capture -- --out private/shadow-capture --persist-to private/shadow-d1 --inputs-from <baseline snapshot>
npm run parity:compare -- <baseline snapshot> private/shadow-capture/parity-snapshot.json
```

Freeze writes and drain the sync first (section 2), or later changes show as
differences. Delete
`private/shadow-d1` and the captures afterwards: they are plaintext.

## 6. Tesouro release rollback

```bash
npm run rollback:tesouro -- --env <env> --expect-active <bad versionId>          # plan
npm run rollback:tesouro -- --env <env> --expect-active <bad versionId> --apply
```

It restores the previous release after checking that all its objects exist,
and writes `active.json` only if it did not change meanwhile. Keep the
publisher schedule disabled until the source is fixed. Only one step back is
supported, within the 7-day retention window.

## 7. D1 Time Travel (disposable staging only)

```bash
npx wrangler d1 time-travel info simplefolio-staging --json      # record the bookmark
npx wrangler d1 time-travel restore simplefolio-staging --bookmark <bookmark>
```

It rewinds the database in place and discards later writes. Never use it as a
production rollback without first exporting and reconciling those writes. The
retention window depends on the plan.

## 8. Rollback of the cutover

Take a backup at the frozen cutover state, before D1 accepts its first write,
and keep it outside retention. It is the `--before` of every comparison below.

### A: before D1 takes writes

1. Keep both new schedules disabled and remove new traffic.
2. Stop and drain the sync (section 2). Back up D1 and run
   `npm run rollback:delta` against the cutover backup.
   Every table must show 0 created, 0 edited, 0 deleted. Otherwise follow B.
3. Restore the old routing and agent `SIMPLEFOLIO_URL`, reopen the intact
   PostgreSQL app and restart exactly one NAS cron.
4. Reconcile any missed scheduled run.

### B: once D1 may have taken writes

1. Cancel running deploys, enable the independent freeze (section 2) and
   disable both schedules. Also run `--freeze` if the deployed version is the
   latest upload. Stop other writers.
2. Stop and drain the sync (section 2), then back up D1. Its manifest holds the recovery bookmark and timestamp.
3. Prefer a schema-compatible Worker on the same D1: `--rollback` with a
   recorded version ID (section 2).
4. For a database incident, restore into an isolated target and reconcile each
   change listed by `rollback:delta`.
5. To return to PostgreSQL, restore the cutover PostgreSQL dump into a **new**
   copy, then:

```bash
export ROLLBACK_TARGET_URL=<restored copy>
npm run rollback:delta -- --before <cutover manifest> --after <frozen manifest> --out private/delta
# Read the counts and private/delta/delta.json, then:
npm run rollback:delta -- --before <cutover manifest> --after <frozen manifest> --out private/delta \
  --apply --confirm-restored-copy
```

Both backups must come from the same environment. It applies creations, edits
and deletions in one transaction, and commits only if all six tables equal the
cutover backup before and the frozen D1 after. Handle by hand, when it says so:

- dividend claim rows (PostgreSQL has no table for them), so check the old
  sync cannot import those dividends again;
- new rows with identical date and creation time, whose order PostgreSQL does
  not keep.

`private/delta/delta.json` holds plaintext financial rows, also after a dry run
or a failed apply. Once the hand reconciliation above is finished or abandoned,
remove it and clear the target URL:

```bash
rm -rf private/delta
unset ROLLBACK_TARGET_URL
```

Also delete any copy made of it (editor swap files, snapshots, synced folders).
`rm` does not scrub the disk, so `private/` belongs on an encrypted one.

Then repeat the parity capture comparison and switch only when it passes. If
reconciliation is incomplete, stay in maintenance. Never redirect to a stale
writable NAS or rewind production blindly.

## 9. Drill record

| Drill | Local synthetic (`tests/ops`) | Staging |
| --- | --- | --- |
| Encrypted backup and fresh restore | automated | pending |
| Rollback A | automated (empty delta) | pending |
| Rollback B: new, edited and deleted trade | automated (PGlite copy) | pending |
| R2 manifest rollback | automated | pending |
| Time Travel | not possible locally | pending |
| Worker version rollback | not possible locally | pending |
| Recovery time / last recoverable timestamp | test output, synthetic | record here |

The last recoverable timestamp is the newest verified manifest's `createdAt`
(or a later Time Travel bookmark). Recovery time is measured from the decision
to the reopened app, not only the restore command.

## 10. Gates still open before cutover

A gate that names staging needs, on this direct path, a production equivalent
(synthetic writes are not possible once the owner's data is in D1) or a waiver
by the owner, recorded with its date in the release record. None is waived now.

- [ ] Strict parity on the owner's data. Synthetic tied rows still differ in
      listing order (Task 9); nothing is waived. A NAS snapshot with no
      timestamp ties passed local migration verification and strict parity
      (USD and BRL, 0 differences, baseline against `151dc16`); this does not
      cover the final frozen export or a later release.
- [ ] Owner-only `npm run test:integration` on a private migrated copy, never in
      CI. On that snapshot the baseline and `151dc16` had the same five failing
      and nine passing assertions; no expectation was changed.
- [ ] Provisioned environments, scoped tokens and a protected production job.
- [ ] Access policies, WAF rule, disabled alternate URLs, verified on staging.
- [ ] Failure and missed-run alerts for sync and backups.
- [ ] Task 6 follow-ups: a sync landing between a manual dividend and its DRIP
      can size a later DRIP wrongly; unresolved claims; moved orphan DRIP.
- [ ] Full-size Tesouro source on staging: format, publication time, duration,
      memory and R2 operations; then the publisher schedule.
- [ ] Capacity record and the test at twice the observed history.
- [ ] Provider egress gate (section 3.2) and two staging sync runs (section 3.1).
      The probe has no D1 or R2 binding, so section 3.2 can run without a staging
      app; its Worker only carries the staging name.
- [ ] The deployed sync Worker's own binding, secret and cron, on Cloudflare.
- [ ] First dividend sync after cutover: run the comparison of section 12 on a
      rehearsal export, and have the owner review every item. It is run again,
      and reviewed again, on the cutover export (section 11, step 4).
- [ ] Every "pending" drill above.
- [ ] Emergency freeze that works without an API token (WAF write block,
      tested), or a scoped token ready.
- [ ] A verified remote backup of production D1.

Enabling a schedule is a deliberate change: add the cron to that environment
**and** relax the empty-`crons` check in `scripts/ops/environment.ts`.

## 11. Production cutover (first deployment)

Never deploy the production app before step 8: a deploy applies migrations, and
`migration:prepare` refuses a database that is not blank. Apart from the Tesouro
publication (step 7), none of this has been run remotely. Work from one clean checkout of the accepted release, and keep
`private/` (git-ignored, plaintext financial data) off shared storage.

Before starting: every item of section 10 that precedes the cutover is closed
or has a recorded owner waiver, production is provisioned (section 1)
with its `database_id` committed, and its Access applications and WAF rule are
ready. No production Worker named `simplefolio-production` exists yet. Open a
private release record; it collects the old image digest, the last completed
cron run, the snapshot time, the database name and UUID, the Tesouro `versionId`,
the Worker version IDs, every verification result, the comparison approval and
the write boundary (step 10). Keep the current agent `SIMPLEFOLIO_URL` and the
old routing in it: rollback needs them.

**Until step 10, any failed check or rejected review item means rollback A**
(section 8): the old app and its database are untouched. Before step 8 nothing
new is serving, so that is restarting the old app and exactly one cron.

1. **Freeze the old app.** Stop its scheduler and the app, and wait for a sync
   in progress to finish; no other writer may remain. PostgreSQL stays up.

   The plan names the NAS compose file `../simplefolio_docker/compose.yaml`
   (relative to the source checkout on the NAS). It is not in this repository.
   The copy beside the development checkout defines the services `app`, `cron`,
   `db` and `api_tesouro_direto`; only those names were read. The database name
   `simplefolio` below is an assumption. Confirm both on the NAS first, and
   replace what differs. `api_tesouro_direto` is left running for rollback A;
   confirm that it does not write to `db`. Both commands print names only;
   never paste the output of a plain `config`, which includes secrets.

   ```bash
   export COMPOSE=/absolute/path/to/simplefolio_docker/compose.yaml
   docker compose -f "$COMPOSE" config --services
   docker compose -f "$COMPOSE" exec -T db psql -U postgres -Atc "SELECT datname FROM pg_database WHERE NOT datistemplate"
   ```

   Then, from a private directory outside the release checkout:

   ```bash
   docker compose -f "$COMPOSE" stop cron   # check the app log: no sync still running
   docker compose -f "$COMPOSE" stop app
   mkdir -p -m 700 backups
   (umask 077; docker compose -f "$COMPOSE" exec -T db pg_dump -U postgres -Fc simplefolio > backups/cutover.dump)
   ```

   Keep this dump outside retention (rollback, section 8).

2. **Export**, then resolve timestamp ties if it reports any
   (`tie-order.json` in the export folder).

   ```bash
   read -rs MIGRATION_SOURCE_URL && export MIGRATION_SOURCE_URL
   npm run migration:export -- --out private/cutover
   unset MIGRATION_SOURCE_URL
   ```

3. **Test-restore the dump** into a new scratch database, and export it. An
   unrestored dump is not a rollback. `createdb` must succeed: if the name
   exists, choose another, and drop only the database you created here.

   ```bash
   docker compose -f "$COMPOSE" exec -T db createdb -U postgres simplefolio_restore_test
   docker compose -f "$COMPOSE" exec -T db pg_restore -U postgres --exit-on-error -d simplefolio_restore_test < <private dir>/backups/cutover.dump

   read -rs MIGRATION_SOURCE_URL && export MIGRATION_SOURCE_URL   # same URL, database simplefolio_restore_test
   npm run migration:export -- --out private/restore-test
   unset MIGRATION_SOURCE_URL
   cmp private/cutover/manifest.json private/restore-test/manifest.json && echo "restore verified"

   docker compose -f "$COMPOSE" exec -T db dropdb -U postgres simplefolio_restore_test
   rm -rf private/restore-test
   ```

   The manifests hold the row count and checksum of all six tables. No output
   from `cmp` other than the confirmation means they are equal.

4. **Compare the first sync** on this export, with its tie order (section 12),
   and get the owner's review of the whole report. Record provider data now,
   into a new file. Do not continue without the approval: nothing has been
   written to production D1 yet, so a rejection only restarts the old app
   (rollback A), and the same blank database serves the next attempt.

5. **Prepare** the blank database, only after that approval.

   ```bash
   export CLOUDFLARE_ACCOUNT_ID=<account id>
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   npm run migration:prepare -- --target remote --env production --database-id <uuid> --confirm-inactive
   ```

6. **Import and verify.** Verification must list every table as verified and
   report `foreign_key_check empty, quick_check ok`.

   ```bash
   npm run migration:import -- --target remote --env production --database-id <uuid> --confirm-inactive --from private/cutover
   npm run migration:verify -- --target remote --env production --database-id <uuid> --from private/cutover
   ```

   If step 5 or 6 fails, stop. Do not retry into a partial database. Keep the
   failed one for diagnosis, create `simplefolio-production-<suffix>`, commit
   **both its name (`database_name`) and its UUID (`database_id`)** in
   `env.production` of `wrangler.jsonc`, and continue from that commit. It is a
   new release, so the approval is void: repeat step 4 on the same export and
   recording with a new `--out`, have the owner approve that report, then run
   step 5 with the new UUID. A changed UUID under the old name is refused at
   deploy time.

7. **Publish Tesouro** to the production bucket (section 2, "First Tesouro
   publication", with `--env production`). Do not run the plain deploy that
   section ends with.

8. Make the **first deployment, frozen**. Unset the token that step 5
   exported, build, then deploy that build:

   ```bash
   unset CLOUDFLARE_API_TOKEN
   npm run cf:build
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   npm run deploy:production -- --database-id <uuid> --apply --confirm simplefolio-production --maintenance --prebuilt
   ```

9. Still frozen:
   - set the production secrets (section 2) and attach the hostname behind
     Access and the WAF rule;
   - run the smoke suite with `--expect-maintenance` (`workers/sync/README.md`);
   - **switch the agents.** On each agent machine, set `SIMPLEFOLIO_URL` to the
     new `https://` URL, `SIMPLEFOLIO_ACCESS_HOST` to its hostname, and
     `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` to the production
     service token (`skills/simplefolio/SKILL.md`; an exported variable
     overrides `.env`). Then make one owner read and one agent read;
   - check charts, the tax report and export, and run the shadow comparison
     (section 5);
   - take the frozen cutover backup (section 4). It is the `--before` of any
     rollback.

10. **Record the write boundary**, then lift the freeze, from the same commit
    that was compared and approved. Do not edit `wrangler.jsonc`: `--unfreeze`
    overrides `MAINTENANCE_MODE` to `"false"`, and a new commit would void the
    approval. Write the UTC time and
    the backup manifest's name into the release record *before* running the
    command: from that moment D1 may hold writes that PostgreSQL does not, and
    rollback A no longer applies (use B).

    ```bash
    unset CLOUDFLARE_API_TOKEN
    npm run cf:build
    read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
    date -u +%Y-%m-%dT%H:%M:%SZ
    npm run deploy:production -- --database-id <uuid> --apply --confirm simplefolio-production --unfreeze --prebuilt
    ```

    It must exit 0. A failure restores maintenance, or says that the app is not
    confirmed frozen: then block writes outside the Worker at once.

    Schedules stay disabled until their own gates pass. Unfreezing also enables
    manual syncs and dividend imports in the browser, which is why step 4 comes
    first. Delete `private/cutover` and the comparison directory once
    reconciled; keep the report's hash and the approval.

### Private direct path (Wrangler OAuth, no API token)

`npm run deploy:production -- --apply` does not run on `wrangler login` alone: it
needs `CLOUDFLARE_API_TOKEN`. Do not extract the OAuth token to provide one. The
commands below replace steps 5, 8 and 10. **They skip the script's guards**
(committed checkout, env files, D1 UUID, freeze and concurrent-deploy checks,
restored maintenance), so do each by hand, and make sure nobody else deploys
this Worker during the cutover.

The read-only checks use the Cloudflare tools of the Executor connector (or the
dashboard). Before relying on them, confirm that they can read this account's
Workers (deployments, versions and bindings), D1 and domains. If a check cannot
be read, it has not passed.

1. Work from a fresh clone of the approved commit, after `npm ci`, with no
   `.env*` or `.dev.vars*` and no `CLOUDFLARE_API_TOKEN`. `git status
   --porcelain` prints nothing. `export CLOUDFLARE_ACCOUNT_ID=<account id>`, and
   `npx wrangler whoami` shows that account.
2. Freeze, export, test-restore and get the comparison approval (steps 1 to 4).
3. Check the target: `npm run deploy:production -- --database-id <uuid>` passes
   (configuration only), and through Executor the name `simplefolio-production`
   maps to that D1 UUID and no Worker `simplefolio-production` exists.
4. Run `migration:prepare`, `import` and `verify` (steps 5 and 6) without a token.
5. Publication (step 7) is done; read it again, and stop if it fails:
   `npx wrangler r2 object get simplefolio-tesouro-production/active.json --remote --pipe`
6. Build and deploy frozen:

   ```bash
   npm run cf:build && npm run cf:build:verify
   npx opennextjs-cloudflare deploy --env production --var MAINTENANCE_MODE:true
   ```

7. Verify through Executor, and stop if anything differs: exactly one
   deployment, serving the latest version; `MAINTENANCE_MODE` is `"true"`; D1,
   R2 and the self-reference are production's; no custom domain or route, and
   `workers.dev` and preview URLs are off.
8. Only then deploy the scheduler, confirm it has no cron, and set both secrets
   (section 2):

   ```bash
   OPEN_NEXT_DEPLOY=true npx wrangler deploy --config workers/sync/wrangler.jsonc --env production
   ```

   Setting a secret makes a new app deployment. Verify again that it is still
   frozen, and record its deployment and version IDs.
9. Attach the hostname in Cloudflare, not in `wrangler.jsonc` (a committed route
   would change the approved release), only once Access and the WAF rule are
   active. It moves traffic off the NAS. Then run the rest of step 9.
10. From the same clone and commit, confirm through Executor that the deployment
    is still the recorded one and no domain or binding changed unexpectedly.
    Record the write boundary (step 10), then:

    ```bash
    npm run cf:build && npm run cf:build:verify
    date -u +%Y-%m-%dT%H:%M:%SZ
    npx opennextjs-cloudflare deploy --env production --var MAINTENANCE_MODE:false
    ```

    Success means Executor shows one new deployment, serving the latest version,
    with `MAINTENANCE_MODE` `"false"` and the same bindings. If not, block writes
    outside the Worker and do not continue.

`--freeze` and `--rollback` need a token too. Before unfreezing, have a scoped
token ready for them, or prepare and test the independent WAF write block
(section 2).

## 12. First-sync comparison

The first sync after cutover can add, hold or size dividends and reinvestments
differently from the old release, and parity cannot show it: parity compares
the ledger before any sync writes to it. This comparison runs, on two
disposable copies of one export:

- the **legacy release** (tag `cloudflare-migration-baseline-v1`, commit
  `1ede724`: the application code of `8773111`) on an in-memory PostgreSQL;
- **this checkout** on a temporary local D1,

both through the sync's steps (Yahoo prices, dividends, PTAX, FX snapshots)
with the same recorded provider data. It reads no database URL, touches no real
database and calls no provider.

**Preconditions.** Stop if one does not hold.

- The NAS runs the application code of `8773111`, or one identical to it where
  the sync is concerned:
  `git diff --stat <deployed commit> 8773111 -- src/services src/domain src/data src/integrations prisma`
  prints nothing.
- `git rev-parse 'cloudflare-migration-baseline-v1^{commit}'` prints
  `1ede7240acff17ee63e6011d62f670f343f9e7d5`.
- `NRA_TAX` on the NAS equals `env.production.vars.NRA_TAX` in
  `wrangler.jsonc`. Pass that value as `--nra-tax` (or `none` if unset).
- A clean checkout of the release being deployed, after `npm ci`, on an
  owner-controlled encrypted disk. The report header must say
  `newCheckoutModified: false` and name that release as `newCommit`. Any
  modified or untracked file counts, including `package-lock.json` and
  `wrangler.jsonc`; ignored files such as `private/` do not.

**1. Record provider data.** This step, and only this one, calls Yahoo and
PTAX, sending the export's symbols, currencies and dates from your machine.
PTAX is read through BrasilAPI, one request per needed day: each non-BRL trade
day, sale settlement day and recorded dividend ex-day that is past and that the
export has no PTAX rate for. A day without a rate or a refused request ends the
recording. The comparison exits 2 if a release asks for a past day that was not
recorded. It reads the export it will be compared with, so record after that
export: during cutover, after section 11, step 3. **Never reuse the rehearsal
recording**, or that of an earlier export. The commands below show the cutover
paths; a rehearsal uses its own export, recording and output paths.

```bash
npm run first-sync:record -- --from private/cutover --out private/first-sync/cutover-provider.json
```

**2. Compare.** `--out` must be a new or empty directory under `private/`.

```bash
npm run first-sync:compare -- --from private/cutover \
  --provider private/first-sync/cutover-provider.json \
  --nra-tax 0.3 --out private/first-sync/run-1
echo "exit $?"
```

| Exit | Meaning |
| --- | --- |
| 0 | Neither release added, changed or held anything, and nothing differs |
| 1 | A report was written and **needs the owner's review** |
| 2 | Nothing was compared: fix the cause and run again. Never proceed |

Repeating the command with a new `--out` must give the same summary. The
terminal shows only counts, the report path and its SHA-256.

**3. Review.** `report.md` (and `report.json`) are owner-only files with account
names, symbols and amounts. Do not copy them into tickets, chat or CI. The owner
reads, in full:

- every dividend and reinvestment **added** by each release, and those marked
  **backdated** (dated on or before a dividend already on record for that
  account and symbol);
- every **held** payout and warning;
- every existing row that was **changed** or removed (accounts may share a
  name; `accountId` tells them apart, while held payouts and warnings are
  reported per symbol);
- every **difference**: rows only one release adds, payouts with different
  amounts, positions, cost basis and income per year, the Brazilian tax report
  per year, and stored prices and rates.

A difference is not waived by being small, expected or explained elsewhere. For
each one the owner records approval, or rejects it. Known examples: the new
release adds a same-day payout the old one never saved (changing past income
and tax), and holds a later payout where it cannot tell which DRIP belongs to
which dividend.

**4. Gate.** Record in the release record: the report's SHA-256; `newCommit`
and the export manifest, tie order (`null` without ties) and recording hashes
from its header; the owner's name, the date and the decision per item. **Without that approval, do not unfreeze, do not press
any sync or dividend import button, and do not enable a schedule.** If an item
is rejected, stay on the old app (rollback A). Correct the ledger there, or fix
the code, then export, record and compare again. Any new export, tie order,
recording or release voids the earlier approval.

A nonzero `missingRates` count means a tax report left conversions out, the
same way for both releases perhaps, so no difference shows it. Record again or
explain it before approving. An interrupted run can leave a plaintext copy in a
`work-*` directory under `--out`: delete that directory.

**Limits.** The result holds for the recorded data only: a payout announced or
a price revised afterwards is not covered, so read the first real sync's report
too. Replay returns entries dated from the requested day, which may differ at
the edge from Yahoo's own range handling. Both sides get this release's
provider data, so a difference between the old and new Yahoo libraries in how
they read a date or amount is not shown. Tesouro prices are not synced. Tax
figures use each release's own calculator, so they can include calculation
differences besides sync effects.
