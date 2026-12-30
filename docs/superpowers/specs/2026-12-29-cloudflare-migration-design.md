# Simplefolio on Cloudflare

## Scope and decisions

Replace the NAS deployment in `../simplefolio_docker/compose.yaml` with a private, single-user deployment. Keep Next.js 16, React 19, server actions, route contracts and domain logic. Use OpenNext and Wrangler, Drizzle with one D1 database per environment, and R2 for Tesouro source data. No PostgreSQL or NAS dependency in the final runtime. Keep the last working Docker release available for recovery.

| Existing responsibility | Destination | Boundary |
| --- | --- | --- |
| Next server on port 3000 | OpenNext app Worker | Access-protected custom hostname, private service binding for cron |
| PostgreSQL 17 | D1 via Drizzle | App alone owns portfolio reads and writes. Wrangler applies reviewed SQLite migrations |
| Midnight UTC curl container | Scheduled Worker | Calls the existing authenticated sync route over a service binding. No D1 credentials required |
| Tesouro Node service and CSV volume | Scheduled ingestion Worker and private R2 bucket | Publish immutable versions and an active manifest. App reads through the existing Tesouro client interface |

Use separate staging and production resources. Staging starts with synthetic data. Keep sensitive snapshots on an encrypted local volume. Use an isolated local D1 copy for owner-specific testing. Production import targets a new, private, inactive D1 instance. Each environment gets its own secrets, binding IDs and schedules. Production starts with triggers off.

## Acceptance criteria

- Preserve all six models, default user, original IDs, timestamps, transaction ordering, nullable values, relationships, metadata, price flags and FX snapshots. Preserve the numeric representation and public JSON/CSV shapes. No new rounding, default rates or tax rules.
- Existing pages, mutations, exports, manual sync and agent queries work. Automatic sync runs once at 00:00 UTC and reports partial failures. Retrying a job cannot duplicate a payout or leave half a reinvestment.
- Gate access before loading personal data. Only the owner can use the UI. Agent credentials allow read-only agent routes. No public alternate hostname, cache leak or unauthenticated cron path.
- Verify the same snapshot against both implementations. Rehearse restore and rollback, retain a recoverable source backup and prove the first scheduled run before retiring the NAS.
- Exclude multi-user support, financial math changes, a general-purpose replacement for the public Tesouro API, and continuous dual writes. Confirm no other clients depend on the NAS service before retirement.

## Platform references

Check pinned package compatibility when implementing. [OpenNext setup](https://opennext.js.org/cloudflare/get-started), [Drizzle D1](https://orm.drizzle.team/docs/connect-cloudflare-d1), [D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/), [limits](https://developers.cloudflare.com/d1/platform/limits/), [migrations](https://developers.cloudflare.com/d1/reference/migrations/), [import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/), [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), [service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/), [Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).
