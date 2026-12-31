# Simplefolio

A self-hosted personal wealth management app built with Next.js and deployed on Cloudflare Workers. Track investment accounts, transactions, dividends, and portfolio value over time.

## Features

### 📊 Portfolio Management & Analytics
- **Multi-Account & Multi-Currency** — Create and manage several investment accounts spanning different fiat currencies. Includes on-the-fly, automated FX rate conversions to view your aggregated portfolio accurately in a base currency.
- **Advanced Return Metrics (XIRR)** — Deep, money-weighted annualized return calculations that accurately reflect the timings of buys, sells, and dividends, seamlessly backing out DRIP events for pristine performance numbers.
- **Overview** — Compare portfolio value with net purchases, review allocation by holding and account currency, and expand the five largest positions to see the full list.
- **Performance** — Explore Returns, Risk and Income for all accounts, one account or an account currency. Display currency is independent of this filter.
- **Aggregate Holdings** — See your consolidated position for each asset across all accounts in your portfolio.

### FIRE Predictor

Open `/fire` to compare the age you first reach financial independence with the age you plan to stop contributing. The spending target is annual after-tax spending divided by both the net fraction of withdrawals and the withdrawal rate. Pension income only enters the retirement simulation. The reverse calculator solves for constant month-end savings in today's purchasing power.

- Choose a spending currency separately from the dashboard currency. The expected return is **nominal USD**. Check this assumption when migrating an older saved plan. For BRL spending, set local inflation and the assumed annual change in BRL per USD. Higher BRL per USD increases projected purchasing power.
- Savings can follow the last 3, 6 or 12 completed UTC months of net purchases. These averages exclude automatic reinvestments and use current exchange rates. Negative averages require a custom contribution.
- Each of 1,000 seeded simulations draws independent annual returns, compounds them evenly within each year, then switches to start-of-year withdrawals at the chosen retirement age. Essential and full-budget coverage count paths that met the corresponding goal every year. The optional crash happens once at retirement. Review the allocation assumptions before using the illustrative volatility estimate.
- Backtest replays overlapping sequences of annual returns at the base-case retirement balance. Portfolio history uses current FX and complete December-to-December intervals. To use a longer series, select a CSV with consecutive years and nominal USD total returns in percentage points, such as `2001,-11.9`. The file stays in memory. Named plans are saved in the current browser and recalculate with the latest portfolio.

### 💼 Transactions & Cash Flows
- **Granular Transaction Types** — Record BUYS, SELLS, and DIVIDEND payments manually or via bulk imports.
- **DRIP & Tax Support** — First-class support for Dividend Reinvestment Plans (DRIP) and the ability to apply non-resident alien (NRA) withholding taxes on dividend income.
- **Automated Dividend Imports** — Stay on top of your passive income with an automated daily background task that syncs new dividends to your accounts.
  When you record a dividend by hand on a reinvesting position, also record its reinvestment buy. A dividend without any buy is treated as cash, with a warning. If only part of a reinvestment is recorded, or a nearby buy has another value, later dividends are held back until you complete it or add `[no-drip]` ("nothing more to record") to the dividend's notes.

### 🌎 Global Asset Coverage
- **Equities & ETFs** — Seamless symbol search, metadata resolution, and historical price syncing powered by Yahoo Finance.
- **Sovereign Bonds (Tesouro Direto)** — Fully integrated support for Brazilian government bonds (Tesouro Direto). Accurately fetch daily unit prices (PU) and chart bond performance out of the box.

### 🛠 Data Portability & Health
- **Bulk Import / Export** — Easily migrate or back up your transaction history via CSV. Automatically identifies accounts, asset classes, and parses foreign currencies.
- **Robust Integration Testing** — Covered extensively by unit tests (Vitest) for mission-critical domain logic to ensure reliable, unbreakable releases.

## Reading the dashboards

Overview stays at `/dashboard`. The selected view, account filters and period on `/performance` can be bookmarked. For example, `/performance?tab=income&accountCurrency=USD&currency=BRL&period=YTD` shows USD accounts in BRL when BRL is configured.

- Returns use weekly portfolio valuations. TWR removes the effect of cash flows, while annualized XIRR reflects their timing. Net contributions are purchases less sales, including fees and excluding automatic dividend reinvestments. Simplefolio does not track cash deposits or withdrawals.
- Risk uses the time-weighted return series. Weekly observations can miss declines between prices. The optional Sharpe calculation takes an effective annual risk-free rate.
- Income uses recorded dividends after withholding. Imported dividends use ex-dates. Trailing 12-month figures always cover the latest year regardless of the selected period. Accumulated returns within a fund do not appear as cash distributions.
- Historical values use current exchange rates. Returns exclude currency movements. Use cumulative benchmark and inflation rates for the dates and currency shown in the comparison panel. These inputs are temporary.

## Architecture

Pages and actions call use cases in `services/`, which combine pure calculations from `domain/` with database access in `data/` and external APIs in `integrations/`. See [AGENTS.md](AGENTS.md) for the full layer rules.

### Price providers

1. **Yahoo Finance (`YAHOO`)**: equities and ETFs, using standard tickers such as `VT`. Also supplies dividends, quotes and exchange rates.
2. **Tesouro Direto (`TESOURO`)**: Brazilian government bonds. Names such as `Tesouro Selic 2029` are stored as `TESOURO_SELIC_2029`. A sync downloads Tesouro Transparente's price CSV into D1; bond lookup is empty until the first one.

### Adding a provider

1. Add its ID to `PROVIDER_IDS` in `src/domain/instrument.ts`.
2. Implement `PriceProvider` (`src/integrations/types.ts`) in `src/integrations/`. It must throw on failure and must not touch the database.
3. Register it in `src/integrations/price-providers.ts`. Price syncing, charts and currency conversion then work without further changes.
4. Add the UI needed to record its transactions.

## Tech stack

- [Next.js 16](https://nextjs.org) (App Router, React Server Components)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/) through [OpenNext](https://opennext.js.org/cloudflare)
- [Cloudflare D1](https://developers.cloudflare.com/d1/) with [Drizzle ORM](https://orm.drizzle.team)
- [Tailwind CSS v4](https://tailwindcss.com) + [shadcn/ui](https://ui.shadcn.com)
- [Recharts](https://recharts.org) for charts

---

## Prerequisites

- [Node.js 22.19+](https://nodejs.org)

---

## Local development

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

### 3. Create the local database

```bash
npx wrangler d1 migrations apply DB --local
```

This applies `migrations/` to a local D1 under `.wrangler/state`. No Cloudflare
account is needed.

### 4. Start the dev server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Deployment

See [Cloudflare operations](docs/cloudflare-operations.md) for deployment,
backup, restore and rollback.

---

## Use with an AI agent

A coding agent can answer questions about your portfolio through three read-only JSON endpoints:

- `GET /api/agent/portfolio`: totals, returns, accounts, holdings and dividends per year
- `GET /api/agent/transactions`: transactions, filtered by symbol, account, type and date
- `GET /api/agent/tax-report`: yearly Brazilian income tax report in BRL, with the same figures as the Reports page

The skill in [`skills/simplefolio`](skills/simplefolio/SKILL.md) teaches an agent to use them. To install it for Claude Code, run this from the repository root:

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/simplefolio" ~/.claude/skills/simplefolio
```

Other agents have their own skills folder. Set `SIMPLEFOLIO_URL` in the project root's `.env` to point agents at your deployed app. An exported value takes precedence. The fallback is `http://localhost:3005`.

Like the app's pages, these endpoints have no login. Anyone who can reach the app can read them.

---

## Database migrations

The schema is `src/data/schema.ts`; its migrations are in `migrations/`.

1. Edit the schema.
2. Generate the migration and review the SQL:

```bash
npx drizzle-kit generate --name describe_your_change
```

3. Apply it locally with `npx wrangler d1 migrations apply DB --local`.
4. Commit the schema and the new files in `migrations/`. A deploy applies
   pending migrations to the remote database.

---

## Project structure

```
migrations/            # D1 migrations (committed to git)
scripts/               # Build guard, deploy, backup and restore
worker.ts              # The deployed Worker: HTTP and the Cron Triggers
src/
  app/                 # Next.js App Router pages
    (app)/
      accounts/        # Account list, detail, create, edit
      dashboard/       # Portfolio overview
      holdings/        # Aggregate holdings view
      settings/        # Import tools
      symbol/          # Symbol detail and price history
  actions/             # Server Actions: validate, call a service, revalidate
  components/          # UI components
  services/            # Use cases: portfolio, sync, import, tax report
  data/                # Database queries (the only code using Drizzle)
  integrations/        # Yahoo Finance, Tesouro Direto and PTAX clients
  domain/              # Pure calculations and validation schemas
  lib/                 # Formatting, environment and small helpers
```

---

## Environment variables

`.env.example` describes each variable. The database is a
Cloudflare binding in `wrangler.jsonc`, not an environment variable.
