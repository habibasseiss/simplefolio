# Core redesign

**Status:** approved 2026-12-25 (approach 1, with number corrections).

## Intent

Make the app fast, readable and numerically correct while keeping its URLs,
look and stored transactions. Non-goals: new features, authentication, visual
redesign, a framework change.

## Approaches considered

1. **Rebuild the core in place** (chosen): replace the layers under the
   existing pages in small, tested steps.
2. Tidy up only: lower risk, but the duplicated logic stays.
3. Rewrite from scratch: risks losing behaviour that tests do not cover.

## Layers

Imports only point downwards.

| Folder | Responsibility | May import |
| --- | --- | --- |
| `app/`, `components/` | Rendering and routes | `services`, `actions`, `data` reads, live lookups from `integrations`, `domain`, `lib` |
| `actions/` | Thin `"use server"` wrappers: parse, call a service, revalidate | `services`, `data`, `domain` |
| `services/` | Use cases: portfolio loading, sync, import, tax report | `data`, `integrations`, `domain`, `lib` |
| `data/` | The only code that touches Prisma | `domain`, `lib` |
| `integrations/` | External APIs (Yahoo, Tesouro, PTAX); no database | `domain`, `lib` |
| `domain/` | Pure calculations and schemas; no I/O | nothing above |
| `lib/` | Formatting, environment, small helpers | nothing above |

## Corrections

| Problem | New behaviour |
| --- | --- |
| Failed FX lookup became 1 and was cached for 24 h | Lookup throws, so it is never cached. Affected amounts are left out of totals and the page says so |
| Missing PTAX rate became 1 in the tax report | The affected asset is left out and named in a warning |
| PTAX fallback could be months old | The sync stores the rate that applies on weekends and holidays (up to 7 days back); everything else uses exact dates |
| Dividend-adjusted prices plus dividends double-counted income | Store the split-adjusted close. Old rows are flagged and replaced on the next sync; until then they stay visible |
| Selling at a loss could push the time-weighted return to −100% for good | Deposits count at the start of a period, withdrawals at the end |
| Holdings without a price counted as a total loss | Left out of value and profit, with a warning |
| Same-day trades had no defined order | Recorded order, with purchases first only when a sale needs them |
| Symbol page subtracted sale proceeds from cost | One average-cost calculator everywhere |
| Account chart mixed currencies | Converted to the account currency |
| Quoted CSV fields broke on import | One CSV codec for import and export |
| Imported bonds were registered as Yahoo equities | Provider and type are honoured |
| Editing a transaction cleared `isDrip` | Update schemas carry no defaults |
| London prices in pence were treated as pounds | Minor units are normalised |
| Dividends counted shares bought on the ex-date | Only shares held before the ex-date count, for future imports |
| `CRON_SECRET` unset accepted `Bearer undefined` | Unset secret rejects every request |

Existing transactions are never edited by these corrections.

## Performance

- Charts are built in one pass over sorted transactions and prices.
- Page views no longer write to the database.
- Prices load in one query; writes are batched.
- Indexes cover the queries that exist; redundant ones are dropped.

## Work order

1. Move files, remove dead code, keep tests green.
2. Domain core, data layer, integrations, FX and portfolio loading.
3. In parallel: sync pipeline; import, tax report and transaction saving; UI.
4. `AGENTS.md`, README, old-versus-new comparison, Postgres tests, review.
