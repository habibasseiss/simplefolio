# Cloudflare operations: deployment, backup and recovery

Status: **nothing described here has been run against Cloudflare.** No
resource, credential, secret, Access policy, deployment or schedule exists
because of this repository. Every remote command is an operator step. The local
drills in `tests/ops/` use synthetic data only.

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

Deploy only from a clean, committed checkout without `.env*` or `.dev.vars*`.
Never deploy an existing `.open-next`.

```bash
# Check only: no remote call, nothing written.
npm run deploy:staging -- --database-id <uuid>

# Deploy.
export CLOUDFLARE_ACCOUNT_ID=<account id>
npm run deploy:staging -- --database-id <uuid> --apply --confirm simplefolio-staging
```

`--apply` does, stopping at the first failure:

1. refuse uncommitted changes and env files, and a frozen or rolled-back app
   (see below); build with the clean-build guard;
2. check that the account's D1 with the configured name has the expected UUID;
3. apply pending migrations (equivalent to
   `npx wrangler d1 migrations apply DB --env <env> --remote`);
4. deploy the publisher, with no schedule;
5. require a valid `active.json` in the environment's bucket;
6. check the freeze again and refuse if anything was deployed since step 1;
7. deploy the app, then check that this upload is the only new deployment. If
   not, or if that cannot be read, restore maintenance and exit nonzero;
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
the deploy again. This procedure has not been run against Cloudflare.

### Maintenance (write freeze)

```bash
# Emergency: changes only MAINTENANCE_MODE on the deployed app. No build,
# migration, R2 or clean checkout. In CI: mode "freeze-only".
npm run deploy:<env> -- --apply --confirm simplefolio-<env> --freeze
```

`--maintenance` is a full deploy that stays frozen. While the app is frozen or
rolled back, a normal deploy refuses; `--unfreeze` is the only way to lift it.
Neither form stops schedules or writers outside the app.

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

1. Disable the sync Worker's cron trigger. Cloudflare says a cron change can
   take up to 15 minutes to propagate; wait that long.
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
binding, so also stop and drain the sync (above). Verify both on staging: an authenticated write must be refused.

Set `CRON_SECRET` afterwards, identically on both Workers:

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
- [ ] Run the scheduled sync twice; the second run creates nothing.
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

## 4. Backups

`npm run backup:d1` exports D1, encrypts it (gzip, AES-256-GCM) and writes
`<env>-<timestamp>.sql.gz.enc` plus `.manifest.json`, with the UUID, Time
Travel bookmark, migration ledger and per-table counts and hashes. It reads the
copy back before reporting success.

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
cutover backup before and the frozen D1 after. `private/delta` holds plaintext
financial data: delete it once reconciled. Handle by hand, when it says so:

- dividend claim rows (PostgreSQL has no table for them), so check the old
  sync cannot import those dividends again;
- new rows with identical date and creation time, whose order PostgreSQL does
  not keep.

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

- [ ] Strict parity on the owner's data. Synthetic tied rows still differ in
      listing order (Task 9); nothing is waived.
- [ ] Owner-only `npm run test:integration` on a private migrated copy, never in CI.
- [ ] Provisioned environments, scoped tokens and a protected production job.
- [ ] Access policies, WAF rule, disabled alternate URLs, verified on staging.
- [ ] Failure and missed-run alerts for sync and backups.
- [ ] Task 6 follow-ups: a sync landing between a manual dividend and its DRIP
      can size a later DRIP wrongly; unresolved claims; moved orphan DRIP.
- [ ] Full-size Tesouro source on staging: format, publication time, duration,
      memory and R2 operations; then the publisher schedule.
- [ ] Capacity record and the test at twice the observed history.
- [ ] Every "pending" drill above.

Enabling a schedule is a deliberate change: add the cron to that environment
**and** relax the empty-`crons` check in `scripts/ops/environment.ts`.
