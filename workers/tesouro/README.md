# Tesouro Direto Ingestion Worker (`simplefolio-tesouro-ingest`)

Private scheduled Cloudflare Worker that streams the official Tesouro Transparente CSV (`precotaxatesourodireto.csv`), validates schema and historical integrity with bounded working memory, writes immutable versioned objects under `versions/<versionId>/` in the private R2 bucket (`TESOURO_BUCKET`), and conditionally promotes `active.json`.

## Security & Scheduling Posture

- **No public HTTP routes**: `workers_dev: false`, `preview_urls: false`, and no `fetch` handler in `workers/tesouro/index.ts`.
- **Triggers disabled pre-staging**: `workers/tesouro/wrangler.jsonc` keeps `"triggers": { "crons": [] }` until full-file staging scale verification passes.
- **No persistent bypasses**: There is no environment variable or persistent flag that disables integrity validation.

## Integrity Rules & Bond Lifecycle Handling

1. **Exact prior bond and date-set coverage**:
   - Every previously published bond and every previously published `(bondId, baseDate)` pair in `active.json` must remain present in each new release (verified in bounded memory during finalization and re-verified on R2 if a concurrent promotion updates `active.json`).
   - Duplicate `(bondId, baseDate)` rows are unconditionally rejected so repeated rows can never inflate row counts or mask missing dates.
2. **Near-maturity, semi-annual coupon blackout, and suspended bonds**:
   - Bonds that are matured, within `TESOURO_NEAR_MATURITY_DAYS` (default `7` calendar days) of `maturityDate`, or semi-annual coupon bonds (`com Juros Semestrais`) within `TESOURO_NEAR_MATURITY_DAYS` of a semi-annual coupon date are exempt from blocking publication on `latestBaseDate`.
   - For remaining expected non-exempt unmatured bonds, at least `TESOURO_MIN_CURRENT_COVERAGE_RATIO` (default `0.9`, rounded up via `Math.ceil`) must have quotes on `latestBaseDate`. This tolerates rare single-bond suspensions in a full catalog while rejecting truncated quote days (and rejecting any missing non-exempt bond in small catalogs).
   - **Persistent missing-quote tracking & same-day repair**: Every unmatured expected bond without a quote on `latestBaseDate` (including coupon-window and near-maturity bonds until they return, mature, or are acknowledged by the operator) is recorded in `active.json` (`missingCurrentBonds`) and `RefreshReport`, surfaced as `status: "partial"` with a visible warning in the app and sync flows, and carried forward into subsequent releases' expected sets so losses cannot compound across days and coupon bonds must return after their coupon window ends. While `missingCurrentBonds` is non-empty, ingestion does not return `skipped_fresh` so later same-day runs can repair the release immediately.
   - **History is always retained**: bonds that stop receiving new quotes keep their full prior history in `versions/<id>/bonds/<bondId>.json` and are never silently dropped or backfilled with invented values.
3. **Ambiguous promotion safety**:
   - If conditional `put("active.json")` throws and an immediate re-read does not confirm this `versionId`, candidate objects under `versions/<versionId>/` are retained rather than deleted so a delayed server-side commit can never point at missing files. Unreferenced orphans are cleaned up automatically by `sweepExpiredOrphanVersions` after `TESOURO_ORPHAN_GRACE_PERIOD_HOURS` (default `6` hours).

## Deliberate One-Time Operator Override (Verified Upstream Corrections)

If Tesouro Transparente publishes a **verified** historical correction (for example, retracting or editing a past quote date) or a mass trading suspension that intentionally violates normal regression guards, an operator with private R2 write permissions can authorize **that exact release once** without changing code or exposing a public route.

### Scope & Safety Guarantees

The override lives privately at `overrides/history-correction.json` in `TESOURO_BUCKET` and is enforced by `tesouroHistoryCorrectionOverrideSchema`:

| Field | Requirement | Purpose |
| --- | --- | --- |
| `schemaVersion` | `1` | Schema version |
| `expectedActiveVersionId` | Current `active.json` `versionId` (or `null` for initial publish) | Structurally prevents reuse after promotion or across concurrent promotions |
| `expectedRawSha256` | Exact 64-char lowercase hex SHA-256 of the verified CSV | Binds approval to one exact source file byte-for-byte |
| `expectedLatestBaseDate` | Exact `YYYY-MM-DD` latest `Data Base` in the CSV | Prevents accidental date mismatch |
| `expectedSourceUrl` | Exact `TESOURO_SOURCE_URL` value | Scopes approval to a single source URL/environment |
| `expiresAt` | ISO-8601 UTC timestamp with offset, **at most 72 hours** ahead | Prevents long-lived or persistent bypasses |
| `operator` | Non-empty operator identifier / ticket ID | Logged in `RefreshReport.overrideApplied` |
| `reason` | 10–500 char explanation of the verified correction | Logged in `RefreshReport.overrideApplied` |
| `allowHistoryReduction` | Optional boolean (default `true`) | Set `false` to forbid any history/bond loss (e.g. suspension-only override) |
| `allowMissingCurrentQuotes` | Optional boolean (default `true`) | Set `false` to keep normal latest-day quote coverage enforced |
| `acknowledgeMissingBondIds` | Optional string[] | Bond IDs permanently acknowledged as unquoted (clears them from `missingCurrentBonds` while keeping full history) |

**What an override NEVER bypasses**: CSV syntax/header validation, strict `DD/MM/YYYY` calendar dates, rejection of blank financial cells, rejection of duplicate `(bondId, baseDate)` rows, rejection of future `America/Sao_Paulo` dates, `Content-Length`/trailing-newline truncation guards, Zod schema validation, or pre-promotion R2 `head()` object verification.

### Step-by-Step Usage

1. **Inspect the rejection log and verify the upstream CSV**:
   Failed regression checks log `[candidate latestBaseDate=..., rawSha256=..., activeVersionId=...]`. Independently download and inspect `precotaxatesourodireto.csv` to confirm the upstream change is legitimate, and verify its SHA-256 matches:
   ```bash
   sha256sum precotaxatesourodireto.csv
   ```

2. **Create a short-lived one-time override JSON** (for example `/tmp/tesouro-override.json` with a 2–6 hour `expiresAt`, never > 72 hours):
   ```json
   {
     "schemaVersion": 1,
     "expectedActiveVersionId": "20251201T160000Z-a1b2c3d4",
     "expectedRawSha256": "<64-char-lowercase-sha256-of-verified-csv>",
     "expectedLatestBaseDate": "2025-12-02",
     "expectedSourceUrl": "https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/precotaxatesourodireto.csv",
     "expiresAt": "2025-12-02T22:00:00.000Z",
     "operator": "ops-ticket-123",
     "reason": "Verified Tesouro Transparente historical correction removing duplicate holiday row on 2025-11-20",
     "allowHistoryReduction": true,
     "allowMissingCurrentQuotes": false
   }
   ```

3. **Upload the override to the private R2 bucket** of the affected environment (`<env>` is `staging` or `production`):
   ```bash
   npx wrangler r2 object put simplefolio-tesouro-<env>/overrides/history-correction.json \
     --file /tmp/tesouro-override.json \
     --content-type application/json \
     --remote
   rm -f /tmp/tesouro-override.json
   ```

4. **Run the next scheduled ingestion**, or the manual trigger of `docs/cloudflare-operations.md` section 2 (`wrangler.publish.jsonc --env <env>`):
   - On the next scheduled invocation, `refreshTesouro` validates the override, bypasses `skipped_fresh` if targeting the active version for a same-day correction, checks all four scope fields both before finalization and again inside the conditional promotion loop, publishes the new version (retaining the prior version for rollback), logs `overrideApplied` in `[tesouro-ingest]`, and **automatically deletes** `overrides/history-correction.json`.
   - Even if deletion fails, the new `active.json` `versionId` no longer matches `expectedActiveVersionId`, so the override cannot apply again and is cleaned up on the next run.

5. **To abort an unused override early**:
   ```bash
   npx wrangler r2 object delete simplefolio-tesouro-<env>/overrides/history-correction.json --remote
   ```
