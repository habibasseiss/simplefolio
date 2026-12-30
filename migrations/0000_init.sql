CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`currency` text NOT NULL,
	`website` text,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `accounts_user_created_idx` ON `accounts` (`user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `fx_rate_history` (
	`id` text PRIMARY KEY NOT NULL,
	`date` integer NOT NULL,
	`currency` text NOT NULL,
	`source` text DEFAULT 'PTAX' NOT NULL,
	`buy_rate` real NOT NULL,
	`sell_rate` real NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fx_rate_history_date_currency_source_uidx` ON `fx_rate_history` (`date`,`currency`,`source`);--> statement-breakpoint
CREATE INDEX `fx_rate_history_currency_source_idx` ON `fx_rate_history` (`currency`,`source`);--> statement-breakpoint
CREATE TABLE `price_history` (
	`id` text PRIMARY KEY NOT NULL,
	`symbol` text NOT NULL,
	`instrument_provider` text DEFAULT 'YAHOO' NOT NULL,
	`date` integer NOT NULL,
	`close` real NOT NULL,
	`currency` text NOT NULL,
	`dividend_adjusted` integer DEFAULT false NOT NULL,
	CONSTRAINT "price_history_dividend_adjusted_bool" CHECK("price_history"."dividend_adjusted" IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `price_history_symbol_provider_date_uidx` ON `price_history` (`symbol`,`instrument_provider`,`date`);--> statement-breakpoint
CREATE TABLE `symbols` (
	`ticker` text PRIMARY KEY NOT NULL,
	`name` text,
	`exchange` text,
	`instrument_type` text DEFAULT 'EQUITY' NOT NULL,
	`instrument_provider` text DEFAULT 'YAHOO' NOT NULL,
	`withholding_refundable` integer DEFAULT false NOT NULL,
	CONSTRAINT "symbols_withholding_refundable_bool" CHECK("symbols"."withholding_refundable" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE `transactions` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`symbol` text NOT NULL,
	`instrument_type` text DEFAULT 'EQUITY' NOT NULL,
	`instrument_provider` text DEFAULT 'YAHOO' NOT NULL,
	`date` integer NOT NULL,
	`quantity` real NOT NULL,
	`unit_price` real NOT NULL,
	`fee` real DEFAULT 0 NOT NULL,
	`purchase_rate` real,
	`nra_tax` real,
	`notes` text,
	`fx_snapshots` text,
	`reinvest_dividends` integer DEFAULT false NOT NULL,
	`is_drip` integer DEFAULT false NOT NULL,
	`account_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE cascade ON DELETE cascade,
	CONSTRAINT "transactions_reinvest_dividends_bool" CHECK("transactions"."reinvest_dividends" IN (0, 1)),
	CONSTRAINT "transactions_is_drip_bool" CHECK("transactions"."is_drip" IN (0, 1)),
	CONSTRAINT "transactions_fx_snapshots_json" CHECK("transactions"."fx_snapshots" IS NULL OR (json_valid("transactions"."fx_snapshots") AND json_type("transactions"."fx_snapshots") = 'object'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `transactions_id_unique` ON `transactions` (`id`);--> statement-breakpoint
CREATE INDEX `transactions_account_date_created_seq_idx` ON `transactions` (`account_id`,`date`,`created_at`,`sequence`);--> statement-breakpoint
CREATE INDEX `transactions_symbol_idx` ON `transactions` (`symbol`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text DEFAULT 'Default User' NOT NULL,
	`created_at` integer NOT NULL
);
