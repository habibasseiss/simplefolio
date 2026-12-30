# Cloudflare Workers, D1 and Drizzle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** — Move all four NAS responsibilities to Cloudflare while preserving the portfolio, tax results and existing user workflows.

**Architecture** — The OpenNext Worker owns the Drizzle repositories and reads Tesouro data from R2. A small scheduled Worker invokes the existing sync endpoint through a service binding. A separate ingestion Worker publishes validated Tesouro data.

**Tech Stack** — Next.js 16, React 19, TypeScript, OpenNext, Wrangler, Drizzle ORM and Kit, D1, R2, Access, Vitest.

**Spec** — [Cloudflare migration design](../specs/2026-12-29-cloudflare-migration-design.md). Baseline commit `8773111`. All paths below are relative to this checkout unless marked otherwise.

## Global Constraints

- Work on a migration branch. Keep PostgreSQL serving the old release until cutover. Never run new SQLite migrations against PostgreSQL. Never edit `src/generated/`.
- Follow `AGENTS.md` and query Codegraph before changing symbols. Keep ORM calls in `src/data/`, integration clients free of portfolio DB access, and domain code pure. Only actions belong in `"use server"` files.
- Preserve `loadPortfolio`, average cost, same-day ordering, UTC dates, split-only prices, dividend separation, PTAX settlement and buy/sell rules. Read `TAX_INSTRUCTIONS.md` before any tax-domain change. Missing inputs remain null, visible warnings or errors.
- No portfolio writes on page views. Query in sets, batch writes, and bound remote calls with `mapWithConcurrency`. No client-visible secrets or sensitive CI artifacts.
- Run each new regression test against missing or broken behavior first. Run `npm run typecheck && npm run lint && npm test` before each handoff. Commit each numbered task separately once its checks pass. Base checkout passed 374 tests in 50 files. Preserve test intent as coverage grows.
- Commands named `npm run …` below are deliverables to add in the indicated task unless already present. Remote provisioning, uploads and cutover are execution steps. This plan changes no infrastructure.

## Review Focus

1. Identical timestamps or a sale covered by later same-day purchases must preserve the original positions (1, 4, 9).
2. Failed replacement of adjusted prices must leave the old complete series visible (5).
3. Concurrent manual and scheduled imports must create one dividend and its correct DRIP purchase per eligible account (6, 8).
4. Null FX snapshots, foreign withholding and December sales settling in January must yield identical tax reports (1, 4, 9).
5. A stale or incomplete Tesouro release must never appear as fresh data or erase prior history (7).

## Delivery sequence and file ownership

| Tasks | Deliverable | Release boundary |
| --- | --- | --- |
| 1–2 | Baseline and Worker feasibility | Stop if required providers cannot run or be replaced |
| 3–6 | Local D1 schema, repositories, atomic writes | No production DB access from new runtime |
| 7–8 | R2 ingestion, private scheduled sync and Access | Synthetic staging only |
| 9–10 | Repeatable import, parity, deployment and restore | No traffic until all gates pass |
| 11–12 | Maintenance window, observation and retirement | One writable system at a time |

Tasks 2 and 7 can start once task 1 defines the fixtures. Tasks 4 and 5 use task 3. Task 8 requires 2, 6 and 7. Task 9 can begin after 6. Task 10 joins both tracks. A failed gate leaves the previous release serving traffic.

---

### Task 1 — Freeze the observable PostgreSQL behavior

**Files** — Create `scripts/parity/capture.ts`, `scripts/parity/compare.ts`, `tests/parity/fixtures.ts` and `tests/parity/compare.test.ts`. Modify `package.json`, `vitest.config.ts` and `.gitignore`.

**Interface** — `capture(userId: string, asOf: Date): Promise<PortfolioSnapshot>` calls existing services. `compare(before: PortfolioSnapshot, after: PortfolioSnapshot): string[]` returns differing field paths. Include schema version, fixed clock, input identifiers, service outputs and ordered transaction IDs.

- [ ] Add a Node Vitest project for `tests/parity/**/*.test.ts`. Write `rejects missing rates, swapped ties and changed tax cents`. Require nonempty differences for null → 0, reversed trade IDs and a 0.01 change. Run `npx vitest run tests/parity` and confirm missing comparator failure.
- [ ] Implement capture with a fixed clock and identical recorded provider inputs on both runs. Use `loadPortfolio`, chart calculations, `getTaxReport`, agent service outputs and transaction export. Include every account, aggregate views, configured currencies, all years including the following settlement year and a missing-rate case. Compare raw persisted numbers exactly and reported cents exactly. Normalize JSON key order only. Investigate any calculated float discrepancy before accepting it.
- [ ] On a disposable PostgreSQL copy seed same-day buys/sales, timestamp ties, DRIP, partial sale, nullable bond fields, withholding, missing quotes and a December sale. Capture the observed order. Check for timestamp ties whose outcomes vary between repeated reads. Resolve ambiguous order from verified source records before migration.
- [ ] Add `npm run parity:capture -- --out <private-dir>` and `npm run parity:compare -- <before> <after>`. Keep dumps, fixtures containing owner data and credentials outside Git. Run the comparison suite and a self-comparison, expecting zero differences.
- [ ] Tag the baseline with capture tooling included and retain its executable release and lockfile. Run `npm run test:integration` only against the owner's matching private snapshot. Record pre-existing failures separately. Never change expected figures to force parity. Commit the baseline tooling.

### Task 2 — Prove OpenNext and provider compatibility early

**Files** — Modify `package.json`, `package-lock.json`, `next.config.ts`, `tsconfig.json`, `eslint.config.mjs` and `.gitignore`. Create `open-next.config.ts`, `wrangler.jsonc`, `cloudflare-env.d.ts` and `tests/smoke/providers.ts`.

**Interface** — `npm run cf:build` builds with OpenNext. `npm run preview` runs that build in workerd. `npm run cf:typegen` generates environment types. `npm run smoke:providers` probes a private staging deployment.

- [ ] Write probes for symbol search, metadata, quotes, historical split-only prices, dividends, FX and PTAX. Require valid nonempty results for known trading dates, explicit upstream errors and no disclosure of credentials. Verify an invalid endpoint fails the probe.
- [ ] Pin compatible Node, OpenNext and Wrangler versions after checking peer requirements and supported Next.js patches. Use the adapter's current template for assets, self-reference, Node compatibility and a tested compatibility date. Initialize OpenNext bindings for `next dev`. Exclude build output, local state and `.dev.vars*` from Git. Keep browser types separate from Worker entrypoint types if needed.
- [ ] Disable public Workers and preview URLs. Use a temporary no-route Worker with a private test binding for provider probes if the Prisma application cannot bundle yet. Import the actual integration functions. Keep the probe out of production. A local success alone does not prove Yahoo accepts Cloudflare egress.
- [ ] Record failures by provider, runtime CPU, memory pressure and bundle size. If Yahoo fails, test a compatible replacement behind `src/integrations/yahoo.ts` against identical fixtures. Block cutover on missing feature coverage. Repeat full `npm run cf:build` and `npm run preview` after task 6. Commit config and probes.

### Task 3 — Establish the D1 schema and test harness

**Files** — Create `src/data/schema.ts`, `src/data/db.ts`, `src/data/batch.ts`, `drizzle.config.ts`, `migrations/`, `vitest.d1.config.ts`, `tests/d1/setup.ts` and `tests/d1/schema.test.ts`. Modify `wrangler.jsonc` and package manifests.

**Interface** — `createDatabase(binding: D1Database)` returns a schema-aware Drizzle instance. `getDb()` resolves `getCloudflareContext().env.DB` lazily per invocation. Tests and local parity capture inject a real isolated Miniflare binding via a test-only resolver. For private remote verification, read back actual D1 rows into an isolated local copy before running service comparisons. `chunkForSql<T>(rows: readonly T[], perRow: number, reserved = 0): T[][]` caps each statement at 100 bound parameters.

- [ ] Add `npm run test:d1` using a compatible Workers Vitest pool or Miniflare with the existing Vitest major. Apply real migrations to a fresh local DB. Run `npm run test:d1 -- tests/d1/schema.test.ts`. Confirm an uninitialized DB fails.
- [ ] Install `drizzle-orm` and development-only `drizzle-kit`. Declare SQLite tables for User, Account, Transaction, PriceHistory, FxRateHistory and Symbol. Preserve every field from `prisma/schema.prisma`, including refundability, legacy adjustment flags and both DRIP flags. Keep text IDs, generate new opaque IDs consistently, and verify ID validation across actions. Use REAL for existing Float fields, integer UTC milliseconds for dates, checked 0/1 booleans and typed JSON text for snapshots. Distinguish omitted updates from explicit null. Maintain created/updated timestamps explicitly.
- [ ] Preserve cascade FKs and existing unique keys (symbol/provider/date and date/currency/source). Index account/date/created order, transaction symbol and FX currency/source. Add a stable transaction sequence for timestamp ties, backfilled from task 1 and assigned monotonically on new inserts. Keep the public ID unique and the sequence internal.
- [ ] Generate and review the SQLite baseline with `npx drizzle-kit generate`. Configure Wrangler's migration directory to match Kit output, excluding metadata. Use Wrangler as the sole migration executor. Keep seed separate from DDL. Seed user `default` idempotently for fresh installations only. Imported installations retain the source user.
- [ ] Run `npx wrangler d1 migrations apply DB --local` twice. Expect no pending migrations on repeat. Verify FK rejection, cascade, uniqueness, JSON null, timestamp round-trip and partial updates. Test 0, 1, 100 and 101 parameters, reserved slots and invalid widths. Commit schema and harness.

### Task 4 — Port accounts, symbols and transaction reads

**Files** — Create `src/data/d1/accounts.ts`, `src/data/d1/symbols.ts`, `src/data/d1/transactions.ts`, `tests/d1/reads.test.ts`. Keep existing modules as the contract until task 6.

**Interface** — Match all existing exports of `src/data/accounts.ts`, `symbols.ts` and transaction reads in `transactions.ts`. `findTransactions(userId, filter?)` returns `Promise<TransactionRow[]>` with nested account ID, name and currency. Replace generated Prisma types with Drizzle-inferred rows narrowed to domain types.

- [ ] Write `scopes joins, filters and mutations to the owner` and `preserves same-day order and settlement dates`. Run `npm run test:d1 -- tests/d1/reads.test.ts` and confirm missing repository failure.
- [ ] Implement account CRUD, scoped updates/deletes with missing-row errors, metadata lookup/upsert and refundability updates without erasing unrelated metadata. Preserve existing return shapes and nullable values.
- [ ] Implement joined transaction reads, ID lookup, missing-snapshot selection, traded-instrument aggregates and foreign-rate dates. Match account, currency, symbol and inclusive date filters. Order newest first by trade date, creation time and verified sequence. Reuse settlement helpers. Never expose the internal sequence in API responses.
- [ ] Verify two users, duplicate symbols across accounts, 101 tickers, empty filters, same-day ties and sale settlement on a later business day. Confirm bounded query counts and no writes during reads. Commit the passing repositories.

### Task 5 — Make price and PTAX writes safe under D1 limits

**Files** — Create `src/data/d1/prices.ts`, `src/data/d1/fx-rates.ts` and `tests/d1/history.test.ts`. Extend `src/data/batch.ts`.

**Interface** — Preserve `findPrices`, `findStoredPriceStates`, `savePrices(symbol, provider, points, { replaceAll }?)`, `FxRateTable`, `loadPtaxRates`, `findPtaxRate` and `savePtaxRates`. Writes return the same counts as today.

- [ ] Write `rolled-back replacement retains every old candle`. Inject a constraint failure after the delete inside the batch. Also test duplicate dates, provider isolation, an empty update and an existing PTAX quote. Run `npm run test:d1 -- tests/d1/history.test.ts` to see the failures.
- [ ] Use Drizzle set reads with bounded lists. Preserve chronological ordering after merging chunks. Group earliest/latest dates by provider and symbol, including legacy reload flags. Incremental inserts use the composite conflict target and update close, currency and adjustment flag. Deduplicate repeated input dates as today.
- [ ] For full replacement, submit the scoped delete and every bounded insert together in a single D1 batch. Use native `DB.batch` inside the data layer if Drizzle cannot express the batch. No manual BEGIN/COMMIT. No delete for an empty series. Never split replacement into independently committed delete and insert requests.
- [ ] Insert PTAX with targeted `ON CONFLICT(date,currency,source) DO NOTHING`. Verify actual insert counts, missing rates, both buy and sell rates, and repeat sync returning zero additions.
- [ ] Run the failure test and a replacement at twice the largest measured source series on remote synthetic staging. If a single batch exceeds limits, block release until a versioned staging series and atomic active-version switch pass the same failure test. Commit the passing history repositories.

### Task 6 — Switch repositories and make imports retry-safe

**Files** — Finish `src/data/d1/transactions.ts`. Switch `src/data/{accounts,symbols,transactions,prices,fx-rates}.ts` to re-export the new implementation. Modify `src/services/import.ts`, `src/services/sync/dividends.ts`, `src/data/schema.ts` and `migrations/`. Add `tests/d1/writes.test.ts`. Adapt `src/data/__tests__/transactions.test.ts`, `src/services/__tests__/{agent,tax-report}.test.ts` and `src/services/sync/__tests__/ptax.test.ts`.

**Interface** — Preserve `NewTransaction`, `createTransactions`, `updateTransaction`, `deleteTransaction` and `setFxSnapshot`. Add `saveDividendEvent(eventKey: string, rows: readonly NewTransaction[]): Promise<boolean>` for one account's payout and optional DRIP purchase.

- [ ] Write `two concurrent imports commit exactly one payout and one DRIP`, `failed second insert leaves neither row` and `manual identical trades remain valid`. Run `npm run test:d1 -- tests/d1/writes.test.ts` and confirm failures.
- [ ] Port transaction CRUD and snapshot updates. Test omission versus clearing, affected-row counts, original timestamps and scopes. Preserve per-row import validation and bulk success counts. Resolve account IDs before composing the batch, including newly created accounts in the same atomic write when needed. Keep remote metadata lookups outside it.
- [ ] Add an internal unique import event key scoped by provider, account, instrument and stable payout identity. Use the provider's event ID where available. Otherwise validate a canonical identity against real same-day payouts and reject ambiguous matches for review. Keep the existing historical dividend check for pre-migration rows. Never deduplicate ordinary trades by date and price.
- [ ] Batch a unique event claim and its related transactions together. On conflict verify the exact existing claim before reporting a replay. Any other failure propagates. Define correction/deletion behavior with tests so removing an imported payout cannot leave a silent permanent block. Exercise concurrent manual and scheduled calls, partial failures, a replay after timeout and two accounts holding one symbol.
- [ ] Switch all five facades together. Keep `src/data/user.ts` returning `default`. Move the Prisma mock settlement assertion to the D1 harness and remove obsolete Prisma mocks in service tests. Leave legacy code isolated from the runtime graph. Run the three repository checks, `npm run test:d1` and the full OpenNext build. Verify pages, actions, export and agent routes with local D1. Commit the switch.

### Task 7 — Replace the NAS Tesouro service

**Files** — Create `workers/tesouro/{index,ingest}.ts`, `workers/tesouro/wrangler.jsonc`, `src/integrations/tesouro/storage.ts` and `tests/tesouro/ingest.test.ts`. Modify `src/integrations/tesouro/client.ts`, app bindings and test config.

**Interface** — `refreshTesouro(env: Env, now: Date): Promise<RefreshReport>` publishes a version. Preserve `fetchTesouroBonds(params?)` and the client response types used by `provider.ts` and `src/app/api/tesouro/bonds/route.ts`.

- [ ] Capture public-data fixtures from the sibling service for `/quotes` and `/quotes/history`. Include title, compra/venda, maturity, date/fromDate, order, pagination, accented names, decimal commas and symbols containing `+`. Add the suite to Vitest. Run `npx vitest run tests/tesouro` and confirm missing reader failure.
- [ ] Inspect the sibling downloader, parser, validation and refresh configuration. Match publication timezone, retry cadence, encoding, holiday behavior and quote selection. Stream CSV input with a delimiter-aware parser. Bound working memory by partitioning or spilling to private R2 objects. Keep raw and derived data under `versions/<id>/`, including a current list and per-bond history.
- [ ] Validate row coverage, schema, latest source date and every referenced object before conditionally replacing `active.json`. Read one manifest per lookup. Prevent older concurrent jobs overwriting newer data. Retain the previous valid version and schedule cleanup only after the rollback window.
- [ ] Use the R2 binding in the app client. Preserve errors for unavailable data, explicit stale status for outdated releases and genuine empty search results. Surface stale status on the bonds/sync UI. Verify broken CSV, failed uploads, older releases, holidays, missing objects and pagination against fixtures.
- [ ] Run the full source file in staging, record peak resource use, elapsed time and R2 calls. If it exceeds one invocation, partition ingestion into resumable jobs before enabling the schedule. Verify the app works with the NAS API offline. Commit reader and publisher.

### Task 8 — Protect the app and schedule synchronization

**Files** — Create `workers/sync/index.ts`, `workers/sync/wrangler.jsonc` and `tests/smoke/access.ts`. Modify `src/app/api/cron/sync/route.ts` and its tests, `skills/simplefolio/SKILL.md`, `.env.example` and Wrangler configs.

**Interface** — `runScheduledSync(app: Fetcher, secret: string): Promise<SyncReport>` posts to `/api/cron/sync` via the app service binding. Preserve the existing Bearer check for internal callers. The scheduler has no public HTTP endpoint.

- [ ] Test missing/wrong secrets, an HTTP failure and HTTP 200 with individual step errors or nonempty error lists. Run `npx vitest run src/app/api/cron/sync src/services/sync`. Confirm partial failure detection fails before implementation.
- [ ] Add a temporary maintenance rule that denies mutating HTTP methods, including Server Action POSTs, while allowing authenticated reads. Test it with a rejected edit and unchanged row counts. Protect the custom hostname with an owner-only Access policy. Restrict service authentication to `/api/agent/*`, include the owner there, and deny public ingress to the cron path. Disable alternate domains and version URLs. Configure no shared caching for personalized responses. Prove Access is enforced before attaching personal data.
- [ ] Put `CRON_SECRET` in both Workers' secret stores. Keep Access token credentials only with the agent. Update the skill's curl calls to send Access headers only to the trusted configured HTTPS hostname, never forward credentials to redirects or localhost. Preserve `SIMPLEFOLIO_URL` resolution and local development.
- [ ] Configure `NRA_TAX` and `CURRENCIES` with existing semantics. Invoke the service binding on `0 0 * * *` UTC only after cutover. Preserve prices → dividends → PTAX → snapshot backfill, continuing later steps after errors. Record counts, duration and sanitized failures. Alert on partial failure or a missed run. Keep task 6 replay protection active for manual sync too.
- [ ] Run `npm run smoke:access` with anonymous, owner and agent identities. Expect no anonymous portfolio payload, no agent access to actions/export, denied public cron even with its bearer, and a successful internal call. Verify manual revalidation and fresh views after scheduled writes. Exercise a full staging sync twice and inspect query, CPU and subrequest budgets. Commit security and scheduling.

### Task 9 — Build and rehearse the one-way data transfer

**Files** — Create `scripts/migration/{export-pg,transform,import-d1,verify}.ts`, `tests/parity/migration.test.ts` and `tests/d1/owner-setup.ts`. Modify `vitest.integration.config.ts` and package scripts. Keep the PostgreSQL reader in isolated migration tooling, outside Worker imports.

**Interface** — `npm run migration:export -- --out <dir>`, `npm run migration:import -- --target local --from <dir>` and `npm run migration:verify -- --target local --from <dir>`. Remote mode requires an explicit environment, matching database UUID and an empty inactive destination. Exit nonzero on mismatch.

- [ ] Write round-trip tests for apostrophes, multiline notes, Unicode, null JSON, nested PTAX values, false booleans, fractional prices, same-day order, unknown columns, orphaned records and interrupted import. Verify a populated or wrong target is refused before any write.
- [ ] Export all six tables in a single read-only repeatable-read PostgreSQL snapshot. Use explicit column lists, deterministic ordering, per-table counts and checksums. Preserve source precision and detect timestamps that cannot round-trip to milliseconds. Do not use the transaction CSV export as a database backup.
- [ ] Transform to the reviewed SQLite schema and import users, accounts, symbols, transactions, price history and FX rates into an unseeded migrated target. Use bound inserts or safely serialized SQLite data-only files with Wrangler. Preserve source IDs and nullable values. Reject nonfinite numbers, invalid dates and unsupported JSON shapes. On partial failure use a new empty target. Never truncate a live database.
- [ ] Read back canonical rows in bounded pages. Check all keys, counts, ordered IDs, content hashes, uniqueness, `PRAGMA foreign_key_check` and `PRAGMA integrity_check`. Require no foreign-key rows and integrity result `ok`. Include zero-row tables in the manifest.
- [ ] Run task 1 capture from the old release and the new release on the same frozen data and provider inputs. Compare every output. Bind the original `src/services/__tests__/tax-report.integration.test.ts` to the migrated private local copy via test setup. Run `npm run test:integration` without changing expected figures. Keep this suite out of synthetic CI.
- [ ] Repeat from scratch, record duration and measured DB size including indexes. Check capacity and write quotas including index maintenance. Keep only redacted summaries in the repository. Commit the tested tooling.

### Task 10 — Rehearse deployment and disaster recovery

**Files** — Create `.github/workflows/cloudflare.yml`, `docs/cloudflare-operations.md` and `scripts/backup-d1.ts`. Modify `package.json` and environment-specific Wrangler configs.

**Interface** — `npm run deploy:staging` and `npm run deploy:production` select explicit named environments. `npm run backup:d1 -- --env <name>` exports a private, dated SQL snapshot with a manifest. Document the equivalent local commands if CI is unavailable.

- [ ] Create separate app, scheduler, publisher, bucket, database, Access applications and credentials per environment. Explicitly repeat environment-specific bindings and verify target names and IDs before applying migrations. Use scoped deploy tokens and a protected production job. Keep production schedules disabled.
- [ ] Configure clean-install checks, type generation, lint, typecheck, unit tests, local D1 tests, clean migration replay and OpenNext build. Verify a deliberately mismatched environment fails before deployment. Never run owner-specific tests in public CI.
- [ ] Apply reviewed migrations with `npx wrangler d1 migrations apply DB --env staging --remote`. Publish R2 data, deploy the app, then deploy private Workers with matching bindings. Exercise Access, CRUD, imports, search, charts, all agent endpoints, export, tax, manual sync and scheduled replay. Check a page read writes zero rows. Confirm no calls to Docker hostnames or NAS URLs.
- [ ] Measure dashboard and sync rows read/written, largest batch time, CPU, memory and bundle size against current plan limits. Record the chosen plan and observed headroom. Use query plans to fix scans before adding any cache. Retest on a synthetic dataset twice the observed portfolio size.
- [ ] Schedule encrypted daily D1 exports to private storage with a separate off-site copy. Start with 30 daily and 12 monthly copies, subject to owner retention preferences. Test a restore into a fresh DB, including migration ledger handling. Verify task 9 checks and R2 manifest rollback. Rehearse Time Travel on disposable staging only. Rehearse both rollback paths in task 11, including a new trade, an edited trade and a deletion after the simulated write boundary. Record recovery time and last recoverable timestamp. Commit the runbook and workflow.

### Task 11 — Cut over in a maintenance window

**Files** — Record the private execution log using the checklist in `docs/cloudflare-operations.md`. Reference the NAS `../simplefolio_docker/compose.yaml`. Never commit credentials, financial rows or backup locations that grant access.

**Interface** — The release record identifies the old image digest, new Worker versions, database UUID, R2 version, last completed cron, snapshot timestamp, verification results and the point at which D1 accepted writes.

- [ ] Confirm gates 1–10 passed. Record maintenance duration from rehearsal, notify the owner through the agreed channel and prepare the previous routing configuration. Verify a fresh PostgreSQL backup can be restored. Keep the production hostname closed to regular traffic.
- [ ] Stop the NAS cron, drain in-flight sync and block all old application writes including server actions. Confirm no active writers. Leave the source database intact and take the final snapshot. Keep the Cloudflare cron disabled.
- [ ] Apply the same reviewed migrations to a fresh inactive production D1 database. Verify the production R2 manifest independently of staging. Run task 9 import and verification with the explicit production target. Require zero unexplained differences and repeat tax parity. If checks fail, follow rollback A.
- [ ] Bind the verified database and manifest to the tested Worker release. Check owner and agent reads through Access under a temporary write freeze. Confirm cold starts, charts, tax, export and fresh reads. Update the trusted `SIMPLEFOLIO_URL` and service credentials. Keep the old app read-only or stopped.
- [ ] Record the write boundary before permitting any mutations. Open the protected app, enable the Tesouro refresh and the single midnight UTC trigger, and check the first run for missing or duplicated events. Monitor two daily cycles, backup success, D1 errors, stale quotes and Access denials before retirement.

**Rollback A — before D1 takes writes.** Disable new triggers and remove new traffic. Restore old routing and agent configuration, reopen the intact PostgreSQL app, and restart exactly one NAS cron. Reconcile any missed scheduled run. Preserve failed targets for private diagnosis.

**Rollback B — once D1 may have taken writes.** Freeze all entrypoints and triggers. Export D1 and record its recovery bookmark. Prefer rolling back to a tested schema-compatible Worker on the same D1 database. For a database incident, restore to an isolated target and reconcile every intervening creation, edit, deletion and automatic event against the cutover snapshot. If returning to PostgreSQL, apply the verified delta to a restored PostgreSQL copy, repeat task 9 comparisons and switch only after parity. Keep maintenance mode if reconciliation is incomplete. Never redirect to a stale writable NAS or blindly rewind production.

### Task 12 — Retire obsolete dependencies

**Files** — Update `README.md`, `AGENTS.md`, `.env.example`, `package.json`, lockfile, `vitest.integration.config.ts` and `skills/simplefolio/SKILL.md`. Retire `src/data/prisma.ts`, `prisma.config.ts`, `prisma/`, `Dockerfile` and `docker-compose.yml` from the active release after archiving the working legacy release. Keep migration tooling reproducible with its own locked dependencies.

**Interface** — A clean checkout supports `npm ci`, `npm run cf:typegen`, local migration and seed, `npm run dev`, `npm run preview` and all non-owner checks without Docker, generated Prisma files or production credentials.

- [ ] Verify observation and restore gates. Confirm no other consumer needs the sibling Tesouro service. Retain the source backup and legacy image per retention policy. Decommissioning must not delete NAS volumes or the sibling source checkout.
- [ ] Move remaining PostgreSQL-only packages to migration tooling. Remove old runtime imports, mocks, scripts and build assumptions. Update documentation for schema generation, binding types, local seeding, owner-only tests, deployment, secrets and recovery. Retain all calculation rules.
- [ ] Test from a fresh install with no local PostgreSQL, no generated client and no NAS access. Run `npm run typecheck && npm run lint && npm test && npm run test:d1 && npm run cf:build`. Confirm local and protected staging smoke tests pass. Commit cleanup and record release evidence.

## Completion record

| Evidence | Pass condition |
| --- | --- |
| Clean CI and staging build | All checks green, no dependency on the legacy runtime |
| Private migration report | All six tables match, no integrity violations or unexplained financial differences |
| Access matrix | Anonymous denied, agent read-only on its routes, owner operations work, internal cron succeeds |
| Failure drills | Atomic write rollback, duplicate sync replay, stale R2 fallback and backup restore demonstrated |
| Production observation | Two clean scheduled cycles, one active scheduler, verified backup and recovery path |

