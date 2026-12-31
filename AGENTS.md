# Simplefolio

Self-hosted, single-user portfolio tracker: Next.js 16 (App Router), React 19,
Drizzle ORM with Cloudflare D1, Tailwind 4, Recharts. Deployed on Cloudflare
Workers through OpenNext.

## Portfolio queries

For live portfolio questions, follow `skills/simplefolio/SKILL.md`. Use the
exported `SIMPLEFOLIO_URL` or read that key from the project root's `.env`
before trying localhost. Never print or source the whole file.

## Exploring the code

Use **codegraph** first when it is available (a `codegraph_explore` tool, plus
a `.codegraph/` index in the repo root):

- Ask one question that names the symbols or files you care about, for example
  `loadPortfolio computeChart CurrencyConverter`. The answer contains current
  source, call paths and dependents, so don't re-read or grep those files.
- Query the symbols you are about to change before editing, to see what
  depends on them.
- Use normal search and file reads for what it does not index (Markdown,
  configuration, SQL migrations), or when codegraph is missing.

## Documentation tools

Use these when they are available; otherwise read the installed types and docs
in `node_modules`. Don't rely on memory for Next.js 16, Drizzle or Wrangler.

- `next-devtools-mcp`: call `init` before working on Next.js code.

## Architecture

| Folder in `src/` | Holds | May import |
| --- | --- | --- |
| `app/`, `components/` | Rendering and routes | `services`, `actions`, `data` reads, live lookups from `integrations` (quotes, search), `domain`, `lib` |
| `actions/` | Thin `"use server"` wrappers: validate, call a service, revalidate | `services`, `data`, `domain`, `lib` |
| `services/` | Use cases: portfolio, FX, sync, import, tax report | `data`, `integrations`, `domain`, `lib` |
| `data/` | The only code that uses Drizzle | `domain`, `lib` |
| `integrations/` | Yahoo, Tesouro and PTAX clients; no database | `domain`, `lib` |
| `domain/` | Pure calculations and Zod schemas; no I/O | `domain` |
| `lib/` | Formatting, environment, small helpers | `domain`, `lib` |

- Every export of a `"use server"` file is a public endpoint. Put only actions
  there, never helpers.
- Pages that show portfolio totals use `loadPortfolio`. Don't recompute
  positions, prices or rates in a page.
- `skills/simplefolio/SKILL.md` documents `/api/agent/*`. Update it whenever a
  filter or field changes.

## Rules that keep the numbers right

- **Never invent a value.** A missing price or rate is `null`, an error or a
  visible warning, never `1` or `0`. Integrations throw on failure, because an
  empty result means "nothing there".
- **Cost basis** is average cost, computed only in
  `domain/portfolio/position.ts`. Same-day trades keep the order in which they
  were recorded, unless a sale needs that day's purchases to cover it.
- **Currency:** a transaction is in its account's currency and a price is in
  its own. Convert with `rateOf` from a `CurrencyConverter`, and display
  `portfolio.currency`, which can differ from the currency requested.
- **Prices** are adjusted for splits but not for dividends. Dividends are
  separate transactions, so adjusted closes would count them twice.
- **Dates** are midnight UTC. Use `domain/dates.ts` and the `getUTC*` methods.
- **PTAX** (tax report): purchases, sales and dividends use the sell rate, and
  tax withheld abroad the buy rate. A sale uses the rate and the year of its
  estimated settlement date. See `TAX_INSTRUCTIONS.md` before changing
  `domain/tax/`.
- **Update schemas carry no defaults**, because Zod's `partial()` keeps them
  and an edit would overwrite stored values.

## Performance

- Page views don't write to the database.
- Query in sets, not once per symbol or row. Batch writes.
- Limit parallel calls to external APIs with `mapWithConcurrency`.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server |
| `npm run typecheck`, `npm run lint`, `npm run knip`, `npm test` | Run all four before finishing |
| `npx vitest run src/domain` | One group of tests |
| `npm run test:d1`, `npm run test:workerd` | Database and Worker runtime tests |
| `npx drizzle-kit generate --name <name>` | Create a migration after a schema change |
| `npx wrangler d1 migrations apply DB --local` | Apply migrations to the local database |

- `npm run test:integration` asserts figures from the owner's own database. It
  fails on any other database; don't change its expected values to make it pass.
- Never write to a remote D1 (`--remote`) unless the user asks for it.

## Tests

- `*.test.ts` runs in Node and `*.test.tsx` in jsdom.
- Test calculations in `domain/` directly, without mocks. In service tests,
  mock `@/data/*` and `@/integrations/*`.
- Every fix to a calculation needs a test that failed before it.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
