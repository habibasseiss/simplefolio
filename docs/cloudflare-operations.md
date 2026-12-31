# Cloudflare operations: deployment, backup and recovery

Production runs on Cloudflare Workers + D1 (`simplefolio`). Builds run in
Cloudflare Workers Builds (section 2); the other remote commands here are
operator steps.

Related: `docs/cloudflare-access.md` (Access, alerts).

The deployment needs the **Workers Paid** plan: parsing Tesouro Transparente's
CSV (about 15 MB) takes more CPU than the Free plan allows per invocation.

## 1. Environment

| Resource | Name |
| --- | --- |
| Worker | `simplefolio` |
| D1 | `simplefolio` (`204488aa-b717-46f2-bf31-8f402a2a40ff`) |

Log in with `npx wrangler login`, or export `CLOUDFLARE_ACCOUNT_ID` and a
`CLOUDFLARE_API_TOKEN` limited to Workers Scripts edit and D1 edit.

## 2. Deploy

**Cloudflare Workers Builds** is the automated path. Configure in the Cloudflare
dashboard (`Workers & Pages -> simplefolio -> Settings -> Build`):

- **Build command:** `npm run cf:build`
- **Deploy command:** `npm run deploy:production -- --apply --prebuilt`

Nothing in this repository runs tests remotely, so run them before pushing:

```bash
npm run typecheck && npm run lint && npm run knip && npm test && npm run test:d1 && npm run test:workerd
```

To deploy from a local checkout, commit first and remove `.env*` and
`.dev.vars*` files:

```bash
npm run deploy:production              # dry run: prints the commands
npm run deploy:production -- --apply   # runs them
```

The steps, stopping at the first failure:

1. `npm run cf:build`, which refuses local env files and checks that
   `.open-next` holds none of their values. With `--prebuilt`,
   `npm run cf:build:verify` checks the existing build instead;
2. `npx wrangler d1 migrations apply DB --remote --env production`;
3. `npx wrangler deploy --env production`.

### Tesouro Direto quotes

The bond list and bond prices live in D1 (`tesouro_bonds` and `price_history`).
A new database has none until a sync runs: use `Sync All` or `Sync Bond Prices`
after the first deploy. The sync downloads Tesouro Transparente's CSV, and
`TESOURO_SOURCE_URL` overrides its address. A download that ends before the
stored quotes is refused.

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

Before a final backup or a rollback:

1. Disable the Worker's Cron Triggers in the dashboard (`Workers -> simplefolio
   -> Settings -> Triggers`) and wait up to 15 minutes for propagation. Also
   stop any manual `Sync All` in the browser.
2. Drain: confirm in Workers Logs (`npx wrangler tail --env production`) that
   no scheduled or manual sync is still running.
3. Only then take the backup.

### Roll back a Worker

After each deploy, record the version ID and whether it reads the current
schema:

```bash
npx wrangler deployments list --env production
```

A rollback restores that version's variables and bindings, including `DB`. Stop
automatic deploys, enable the WAF write block, stop and drain the sync, verify
the target version's `DB` binding (`npx wrangler versions view <version id> --env production`), then:

```bash
npx wrangler rollback <version id> --env production
```

Never omit the version ID. A rollback does not undo migrations, data or
secrets. Disable Workers Builds until the fault is fixed so a later push does
not overwrite the rollback.

## 3. Local scheduled sync rehearsal

From a clean checkout with local D1 (`npx wrangler d1 migrations apply DB --local` first):

```bash
npm run cf:build
npx wrangler dev --test-scheduled --ip 127.0.0.1 --port 8787
```

In a second terminal:

```bash
curl -sS -w ' %{http_code}\n' http://127.0.0.1:8787/__scheduled
```

Each run answers `200` and logs `[cron-sync]` with status `ok` or an explained
`warning`; a status of `error` answers `500`.

## 4. Backups

```bash
npm run backup:d1 -- --output <path>.sql                              # local D1
npm run backup:d1 -- --output <path>.sql --remote --env production
```

The command exports the schema and then the data into one SQL file, because a
plain `wrangler d1 export` cannot be replayed: it inserts child rows before
their parent tables exist. It refuses to overwrite an existing file.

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

# Remote: create a fresh D1 database (keeping the damaged one), put its name
# and UUID in wrangler.jsonc, then:
npm run restore:d1 -- --file <path>.sql --remote --env production --confirm production
```

The file carries the migration ledger, so afterwards `npx wrangler d1
migrations apply DB` applies only newer migrations. Compare row counts before
binding the app to the restored database.

## 6. D1 Time Travel

```bash
npx wrangler d1 time-travel info simplefolio --json      # record the bookmark
npx wrangler d1 time-travel restore simplefolio --bookmark <bookmark>
```

It rewinds the database in place and discards later writes. Export and
reconcile any writes before rewinding production.
