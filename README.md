# Simplefolio

A self-hosted personal wealth management app built with Next.js, Prisma, and PostgreSQL. Track investment accounts, transactions, dividends, and portfolio value over time.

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
2. **Tesouro Direto (`TESOURO`)**: Brazilian government bonds. Names such as `Tesouro Selic 2029` are stored as `TESOURO_SELIC_2029`.

### Adding a provider

1. Add its ID to `PROVIDER_IDS` in `src/domain/instrument.ts`.
2. Implement `PriceProvider` (`src/integrations/types.ts`) in `src/integrations/`. It must throw on failure and must not touch the database.
3. Register it in `src/integrations/price-providers.ts`. Price syncing, charts and currency conversion then work without further changes.
4. Add the UI needed to record its transactions.

## Tech stack

- [Next.js 16](https://nextjs.org) (App Router, React Server Components)
- [Prisma 7](https://www.prisma.io) with PostgreSQL
- [Tailwind CSS v4](https://tailwindcss.com) + [shadcn/ui](https://ui.shadcn.com)
- [Recharts](https://recharts.org) for charts
- [Docker Compose](https://docs.docker.com/compose) for local Postgres and production deployment

---

## Prerequisites

- [Node.js 22+](https://nodejs.org)
- [Docker](https://www.docker.com) (required for the PostgreSQL database)

---

## Local development

### 1. Install dependencies

```bash
npm install
```

### 2. Start the database

```bash
docker compose up db -d
```

This starts a PostgreSQL 17 container with data persisted in a named Docker volume. It also exposes port `5432` on your host so Prisma can reach it directly.

### 3. Configure environment

```bash
cp .env.example .env
```

The default `.env.example` already contains the correct connection string for the local Docker database:

```
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/simplefolio
```

### 4. Run migrations and generate the Prisma client

```bash
npx prisma migrate dev
```

On first run this applies the `init` migration and generates the Prisma client.

### 5. Start the dev server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Docker (production-style)

Runs the full stack — Next.js app + PostgreSQL — in containers.

```bash
docker compose up --build
```

- The app is available at [http://localhost:3005](http://localhost:3005).
- On startup the container automatically runs `prisma migrate deploy` to apply any pending migrations before serving traffic.
- Database data is persisted in a Docker volume (`postgres_data`).

To stop and remove containers (volume is preserved):

```bash
docker compose down
```

To also wipe all data:

```bash
docker compose down -v
```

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

This project uses PostgreSQL in all environments, so the same migrations apply everywhere.

### Making a schema change

1. Edit `prisma/schema.prisma`.
2. Generate and apply the migration locally:

```bash
npx prisma migrate dev --name describe_your_change
```

3. Commit the new migration file created inside `prisma/migrations/`.
4. The next `docker compose up --build` will apply it automatically via `prisma migrate deploy`.

### Useful Prisma commands

```bash
npx prisma migrate dev              # apply pending migrations + generate client
npx prisma migrate dev --name <x>  # create a new named migration
npx prisma migrate reset            # drop and recreate the DB (dev only, loses data)
npx prisma studio                   # open the Prisma data browser GUI
npx prisma generate                 # regenerate the client without touching the DB
```

---

## Project structure

```
prisma/
  schema.prisma        # Database schema (PostgreSQL)
  migrations/          # Migration history (committed to git)
  seed.ts              # Seeds a default user on first run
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
  data/                # Database queries (the only code using Prisma)
  integrations/        # Yahoo Finance, Tesouro Direto and PTAX clients
  domain/              # Pure calculations and validation schemas
  lib/                 # Formatting, environment and small helpers
```

---

## Environment variables

Variable: `DATABASE_URL`
Description: PostgreSQL connection string
Example: `postgresql://postgres:postgres@localhost:5432/simplefolio`
