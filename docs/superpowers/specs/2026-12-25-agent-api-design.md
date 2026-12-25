# Agent API

**Status:** approved 2026-12-25. Extended the same day with the tax report, at
the owner's request.

## Intent

Let a coding agent that can reach the app understand the portfolio and its
transactions, so it can answer the owner's questions and give guidance without
querying the database. Its figures must match the dashboard.

- **Goals:** three read-only JSON endpoints and one short skill.
- **Non-goals:** writing data, chat apps or MCP, price history.
- **Failure would be:** a second version of the calculations, or a missing
  value or ignored filter that the agent mistakes for a fact.

## Approaches considered

1. **Overview and transactions endpoints** (chosen): most questions need one
   small call; details are filtered on request.
2. One endpoint with everything: least code, but every question loads the full
   history.
3. One endpoint per topic: small responses, but more calls and maintenance.

An MCP server is unnecessary for an agent that can make HTTP requests. A
standalone CLI would need a workaround for the exchange-rate cache, which
depends on the Next.js server.

## `GET /api/agent/portfolio`

Filters: `currency` (one of the configured display currencies) and `account`
(an account id; limits every figure to that account).

- `asOf`, `currency` (the effective one) and `warnings`
- `totals`: `value`, `cost`, `unrealizedProfit`, `netDividends`,
  `annualizedReturnPct`, `timeWeightedReturnPct`
- `accounts`: `id`, `name`, `currency`
- `holdings`: `symbol`, `name`, `instrumentType`, `shares`, `averageCost`,
  `cost`, `price`, `priceDate`, `value`, `unrealizedProfit`,
  `unrealizedProfitPct`, `allocationPct`
- `dividendsByYear`: `year`, `amount` (net)

## `GET /api/agent/transactions`

Filters, all optional and combined: `symbol`, `account`, `type`
(comma-separated), `from`, `to` (inclusive ISO dates). Newest first.

Each transaction has `date`, `type`, `symbol`, `instrumentType`, `account`
(`id`, `name`), `currency`, `quantity`, `unitPrice`, `fee`, `total` (net),
`withholdingTaxPct`, `purchaseRate`, `isDrip` and `notes`. Amounts stay in the
account's currency.

## `GET /api/agent/tax-report`

Filter: `year` (default: the last full year). There is no account filter,
because average cost spans every account outside BRL.

- `asOf`, `baseYear`, `currency` (always `BRL`), `isComplete` and `warnings`
- `totals`: the yearly totals, shared with the Reports page
- `assets`, `sales`, `dividends`, `assetResults` (the tax base of each asset)
  and `conversions` (the PTAX rate behind each figure)
- `missingRates` and `uncoveredSales`: what is left out of the totals
- `yearEndTransactions`: December dividends that may belong to the next year

Amounts in reais end in `Brl`. Tax is `null` for years before 2024.

## Rules

- All endpoints use the existing services and calculations. The dashboard's
  totals move into one shared function in `domain/portfolio/`, used by the page
  and the endpoint. The dashboard's output does not change.
- Unknown values are `null`. Unpriced holdings stay listed, but are left out of
  value, cost and profit totals, as on the dashboard.
- Every `Pct` field uses the same scale: `12.5` means 12.5%.
- Dates are `YYYY-MM-DD`. Numbers are unformatted.
- An invalid filter value or unknown account returns 400 with a JSON `error`.
  Silently ignoring it would give the agent a wrong answer.
- There is no secret: the pages and CSV export are already open to anyone who
  can reach the app. Network access is the protection.

## Skill

`skills/simplefolio/SKILL.md` is the only guide for agents; there is no separate
API document. One file, no scripts. It contains:

- **When to use it:** questions about the owner's holdings, trades, dividends,
  allocation or returns.
- **How to call it:** `curl` examples and filters. The address comes from
  `SIMPLEFOLIO_URL`, or `http://localhost:3005` (the Docker Compose port).
- **How to work:** start with the overview; request transactions only when
  needed, with filters.
- **What the figures mean:** average cost, dividends counted separately from
  price gains, weekly prices, `null` as unknown, and realized gains not being
  included in `unrealizedProfit`.
- **How to answer:** mention warnings and stale prices, separate facts from
  opinion, and never fall back to querying the database.

The README explains how to link the folder into an agent's personal skills
folder, so it works outside this repository.

## Tests

- The shared totals function, directly and without mocks, including an unpriced
  holding and an empty portfolio.
- Every endpoint: response shape, filters, warnings, `null` values and 400s.

## Left to the builder

File names inside each layer, helper structure and test layout, within the
layering rules in `AGENTS.md`.
