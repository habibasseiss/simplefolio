# Cloudflare operations: deployment, backup and recovery

Production runs on D1 and R2. `wrangler.jsonc` commits no route and no
schedule. Staging is not provisioned. Builds run in Cloudflare Workers Builds
(section 2); the other remote commands here are operator steps. The local drills
in `tests/ops/` use synthetic data only.

Related: `workers/sync/README.md` (Access, secrets, alerts),
`workers/tesouro/README.md` (ingestion and history overrides).

## 1. Environments

| | staging | production |
| --- | --- | --- |
| App Worker | `simplefolio-staging` | `simplefolio` |
| Sync Worker | `simplefolio-sync-staging` | `simplefolio-sync-production` |
| Publisher | `simplefolio-tesouro-ingest-staging` | `simplefolio-tesouro-ingest-production` |
| D1 | `simplefolio-staging` | `simplefolio` |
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
## 2. Deploy

**Cloudflare Workers Builds** is the automated path. It is configured in the
Cloudflare dashboard, and this repository does not record its triggers or its
build and deploy commands. The checks below belong to `scripts/deploy.ts`: a
Workers Builds deploy command that does not call it skips them. Nothing in this
repository runs the tests remotely, so run them before pushing:

```bash
npm run typecheck && npm run lint && npm test && npm run test:d1 && npm run test:workerd
```

The rest of this section deploys from a local checkout.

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
that is checked out. Without it, `--apply` builds by itself. A `cf:build` given any extra argument (`--skipNextBuild`,
`--openNextConfigPath`, ...) is never accepted: rebuild without arguments.

**What the isolation covers.** The build inherits only `PATH`, `TMPDIR`, `LANG`
and `CI`, with an empty temporary `HOME`, so it gets no token, key or stored
Wrangler login through its environment. Wrangler and OpenNext get the
Cloudflare credentials and proxy settings only. This is not a sandbox: build
code runs as your user and can still read files by absolute path, and, on
Linux, the environment of a parent process. Building first without the token
removes the second risk; a hostile dependency needs a separate user or machine.

`--apply` does, stopping at the first failure:

1. refuse uncommitted changes and env files; build with the clean-build guard,
   or verify it with `--prebuilt`;
2. check that the account's D1 with the configured name has the expected UUID;
3. apply pending migrations (equivalent to
   `npx wrangler d1 migrations apply DB --env <env> --remote`);
4. deploy the publisher, with no schedule;
5. require a valid `active.json` in the environment's bucket;
6. refuse if the app was deployed or rolled back since step 1;
7. deploy the app, then check that this upload is the only new deployment and
   that it is the one serving. If not, or if that cannot be read, exit nonzero;
8. deploy the sync Worker, only after step 7 passed.

`--apply` needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`: the
deployment checks read the Workers API, so `wrangler login` alone is not enough.

A deploy replaces a rolled-back version without asking. After a rollback, do not
deploy (and disable Workers Builds) until the fault is fixed.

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
the deploy again.

### Block writes and drain the sync

The app has no read-only mode. To stop writes, prepare a Cloudflare WAF custom
rule for the app hostname, disabled until needed, with action Block:

```
http.host eq "<app hostname>" and http.request.method in {"POST" "PUT" "PATCH" "DELETE"}
```

It survives deploys and rollbacks. Verify it on staging: an authenticated write
must be refused.

It blocks new requests only. A sync already running keeps writing, and the rule
does not see the sync Worker's service binding. Before a backup that must be
final, and before a rollback:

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
3. Only then take the backup. A manual sync started before the block counts.

### Secrets

After the first deployment of an environment, set its `CRON_SECRET`, identical
on both of its Workers and different from the other environment's:

```bash
npx wrangler secret put CRON_SECRET --env <env>
npx wrangler secret put CRON_SECRET --config workers/sync/wrangler.jsonc --env <env>
```

### Roll back a Worker

After each deploy, record the app's version ID and whether it reads the current
schema:

```bash
npx wrangler deployments list --env <env>
```

A rollback restores that version's variables and bindings, including `DB`: a
version uploaded before a restore still points at the damaged database.
Stop running and automatic deploys, enable the WAF write block, check that it
refuses a write, stop and drain the sync, then name the recorded safe version and the UUID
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

Keep the write block until the version is verified. A rollback does not
undo migrations, data or secrets. Never run `wrangler rollback` without a
version ID: its default may not be the safe version you recorded.

## 3. Staging acceptance

With synthetic data only:

- [ ] Access matrix: `npm run smoke:access` (`workers/sync/README.md`, section 5).
- [ ] Create, edit and delete an account and a trade; import a CSV; search;
      charts; every `/api/agent/*` endpoint; export; tax report; manual sync.
- [ ] Provider egress gate passed (section 3.2). Run it first: a provider that
      refuses Cloudflare is a stop condition.
- [ ] Run the scheduled sync twice; the second run creates nothing (section 3.1).
- [ ] A page load writes zero rows: compare D1 `rows_written` in the dashboard
      or `npx wrangler d1 insights simplefolio-staging` before and after.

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

Needs a deployed staging app with `CRON_SECRET` set, synthetic data including a holding that pays dividends, and a Wrangler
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

Stop and record if curl prints 500: `httpStatus` 401 is a secret mismatch and 403 means the ingress check refused the proxied request, so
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
probe's CPU time from the dashboard. Any failure from Cloudflare blocks enabling the sync.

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

## 8. Drill record

| Drill | Local synthetic (`tests/ops`) | Staging |
| --- | --- | --- |
| Encrypted backup and fresh restore | automated | pending |
| R2 manifest rollback | automated | pending |
| Time Travel | not possible locally | pending |
| Worker version rollback | not possible locally | pending |
| Recovery time / last recoverable timestamp | test output, synthetic | record here |

The last recoverable timestamp is the newest verified manifest's `createdAt`
(or a later Time Travel bookmark). Recovery time is measured from the decision
to the reopened app, not only the restore command.

## 9. Open items

None of these is recorded as done in this repository.

- [ ] Provisioned staging and scoped tokens.
- [ ] Workers Builds triggers and commands checked and recorded here.
- [ ] Access policies, WAF rule and disabled alternate URLs, verified.
- [ ] Failure and missed-run alerts for sync and backups.
- [ ] Dividend follow-ups: a sync landing between a manual dividend and its DRIP
      can size a later DRIP wrongly; unresolved claims; moved orphan DRIP.
- [ ] Full-size Tesouro source on Cloudflare: format, publication time,
      duration, memory and R2 operations; then the publisher schedule.
- [ ] Capacity record and the test at twice the observed history.
- [ ] Provider egress gate (section 3.2) and two staging sync runs (section 3.1).
      The probe has no D1 or R2 binding, so section 3.2 can run without a staging
      app; its Worker only carries the staging name.
- [ ] The deployed sync Worker's own binding, secret and cron, on Cloudflare.
- [ ] Every "pending" drill above.
- [ ] WAF write block created and tested.
- [ ] A verified remote backup of production D1.

Enabling a schedule is a deliberate change: add the cron to that environment
**and** relax the empty-`crons` check in `scripts/ops/environment.ts`.
