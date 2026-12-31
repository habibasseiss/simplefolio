import { relations, sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { InstrumentType, ProviderId } from "@/domain/instrument";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type { TransactionType } from "@/domain/transaction/transaction.types";

/**
 * Generates consistent opaque text IDs for new records in both Node.js and
 * Cloudflare Workers (`workerd`). Existing imported IDs (e.g. CUIDs)
 * are preserved verbatim whenever explicitly supplied.
 */
export function createId(): string {
  return crypto.randomUUID();
}

export const users = sqliteTable("users", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull().default("Default User"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    name: text("name").notNull(),
    currency: text("currency").notNull(),
    website: text("website"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade", onUpdate: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index("accounts_user_created_idx").on(table.userId, table.createdAt),
  ],
);

export const transactions = sqliteTable(
  "transactions",
  {
    /**
     * Internal monotonic sequence assigned by SQLite (`AUTOINCREMENT`) to break
     * identical `(date, created_at)` ties stably. Backfilled on migration and
     * never exposed in public API responses.
     */
    sequence: integer("sequence").primaryKey({ autoIncrement: true }),
    /** Public unique opaque text ID. */
    id: text("id").notNull().$defaultFn(createId),
    type: text("type").$type<TransactionType>().notNull(),
    symbol: text("symbol").notNull(),
    instrumentType: text("instrument_type")
      .$type<InstrumentType>()
      .notNull()
      .default("EQUITY"),
    instrumentProvider: text("instrument_provider")
      .$type<ProviderId>()
      .notNull()
      .default("YAHOO"),
    date: integer("date", { mode: "timestamp_ms" }).notNull(),
    quantity: real("quantity").notNull(),
    unitPrice: real("unit_price").notNull(),
    fee: real("fee").notNull().default(0),
    purchaseRate: real("purchase_rate"),
    nraTax: real("nra_tax"),
    notes: text("notes"),
    fxSnapshots: text("fx_snapshots", { mode: "json" }).$type<FxSnapshots | null>(),
    reinvestDividends: integer("reinvest_dividends", { mode: "boolean" })
      .notNull()
      .default(false),
    isDrip: integer("is_drip", { mode: "boolean" }).notNull().default(false),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("transactions_id_unique").on(table.id),
    index("transactions_account_date_created_seq_idx").on(
      table.accountId,
      table.date,
      table.createdAt,
      table.sequence,
    ),
    index("transactions_symbol_idx").on(table.symbol),
    check(
      "transactions_reinvest_dividends_bool",
      sql`${table.reinvestDividends} IN (0, 1)`,
    ),
    check("transactions_is_drip_bool", sql`${table.isDrip} IN (0, 1)`),
    check(
      "transactions_fx_snapshots_json",
      sql`${table.fxSnapshots} IS NULL OR (json_valid(${table.fxSnapshots}) AND json_type(${table.fxSnapshots}) = 'object')`,
    ),
  ],
);

export const priceHistory = sqliteTable(
  "price_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    symbol: text("symbol").notNull(),
    instrumentProvider: text("instrument_provider")
      .$type<ProviderId>()
      .notNull()
      .default("YAHOO"),
    date: integer("date", { mode: "timestamp_ms" }).notNull(),
    close: real("close").notNull(),
    currency: text("currency").notNull(),
    dividendAdjusted: integer("dividend_adjusted", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (table) => [
    uniqueIndex("price_history_symbol_provider_date_uidx").on(
      table.symbol,
      table.instrumentProvider,
      table.date,
    ),
    check(
      "price_history_dividend_adjusted_bool",
      sql`${table.dividendAdjusted} IN (0, 1)`,
    ),
  ],
);

export const fxRateHistory = sqliteTable(
  "fx_rate_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    date: integer("date", { mode: "timestamp_ms" }).notNull(),
    currency: text("currency").notNull(),
    source: text("source").notNull().default("PTAX"),
    buyRate: real("buy_rate").notNull(),
    sellRate: real("sell_rate").notNull(),
  },
  (table) => [
    uniqueIndex("fx_rate_history_date_currency_source_uidx").on(
      table.date,
      table.currency,
      table.source,
    ),
    index("fx_rate_history_currency_source_idx").on(
      table.currency,
      table.source,
    ),
  ],
);

export const symbols = sqliteTable(
  "symbols",
  {
    ticker: text("ticker").primaryKey(),
    name: text("name"),
    exchange: text("exchange"),
    instrumentType: text("instrument_type")
      .$type<InstrumentType>()
      .notNull()
      .default("EQUITY"),
    instrumentProvider: text("instrument_provider")
      .$type<ProviderId>()
      .notNull()
      .default("YAHOO"),
    withholdingRefundable: integer("withholding_refundable", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
  },
  (table) => [
    check(
      "symbols_withholding_refundable_bool",
      sql`${table.withholdingRefundable} IN (0, 1)`,
    ),
  ],
);

/** The latest Tesouro Direto quote of each bond, replaced by every sync. */
export const tesouroBonds = sqliteTable(
  "tesouro_bonds",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    maturityDate: text("maturity_date").notNull(),
    baseDate: text("base_date").notNull(),
    taxaCompra: real("taxa_compra").notNull(),
    puCompra: real("pu_compra").notNull(),
    puBase: real("pu_base").notNull(),
    taxaVenda: real("taxa_venda"),
    puVenda: real("pu_venda"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("tesouro_bonds_title_idx").on(table.title),
    index("tesouro_bonds_base_date_idx").on(table.baseDate),
  ],
);

/**
 * Internal idempotency claims for auto-imported dividend payouts (and their
 * optional DRIP purchase). Cascading deletion from `transactions(id)` ensures
 * removing an imported payout releases its claim automatically so a user is
 * never silently blocked from re-importing a corrected dividend.
 */
export const dividendImportEvents = sqliteTable(
  "dividend_import_events",
  {
    eventKey: text("event_key").primaryKey(),
    provider: text("provider").$type<ProviderId>().notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    symbol: text("symbol").notNull(),
    exDate: integer("ex_date", { mode: "timestamp_ms" }).notNull(),
    dividendTransactionId: text("dividend_transaction_id")
      .notNull()
      .references(() => transactions.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("dividend_import_events_tx_uidx").on(
      table.dividendTransactionId,
    ),
    index("dividend_import_events_account_symbol_idx").on(
      table.accountId,
      table.symbol,
    ),
  ],
);

export const usersRelations = relations(users, ({ many }) => ({
  accounts: many(accounts),
}));

export const accountsRelations = relations(accounts, ({ one, many }) => ({
  user: one(users, {
    fields: [accounts.userId],
    references: [users.id],
  }),
  transactions: many(transactions),
  dividendImportEvents: many(dividendImportEvents),
}));

export const transactionsRelations = relations(transactions, ({ one }) => ({
  account: one(accounts, {
    fields: [transactions.accountId],
    references: [accounts.id],
  }),
  dividendImportEvent: one(dividendImportEvents, {
    fields: [transactions.id],
    references: [dividendImportEvents.dividendTransactionId],
  }),
}));

export const dividendImportEventsRelations = relations(
  dividendImportEvents,
  ({ one }) => ({
    account: one(accounts, {
      fields: [dividendImportEvents.accountId],
      references: [accounts.id],
    }),
    dividendTransaction: one(transactions, {
      fields: [dividendImportEvents.dividendTransactionId],
      references: [transactions.id],
    }),
  }),
);

export type UserRecord = typeof users.$inferSelect;
export type NewUserRecord = typeof users.$inferInsert;
export type AccountRecord = typeof accounts.$inferSelect;
export type NewAccountRecord = typeof accounts.$inferInsert;
export type TransactionRecord = typeof transactions.$inferSelect;
export type PublicTransactionRecord = Omit<TransactionRecord, "sequence">;
export type NewTransactionRecord = typeof transactions.$inferInsert;
export type PriceHistoryRecord = typeof priceHistory.$inferSelect;
export type NewPriceHistoryRecord = typeof priceHistory.$inferInsert;
export type FxRateHistoryRecord = typeof fxRateHistory.$inferSelect;
export type NewFxRateHistoryRecord = typeof fxRateHistory.$inferInsert;
export type SymbolRecord = typeof symbols.$inferSelect;
export type NewSymbolRecord = typeof symbols.$inferInsert;
export type DividendImportEventRecord =
  typeof dividendImportEvents.$inferSelect;
export type NewDividendImportEventRecord =
  typeof dividendImportEvents.$inferInsert;
