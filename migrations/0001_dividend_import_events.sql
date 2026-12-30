CREATE TABLE `dividend_import_events` (
	`event_key` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`account_id` text NOT NULL,
	`symbol` text NOT NULL,
	`ex_date` integer NOT NULL,
	`dividend_transaction_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`dividend_transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dividend_import_events_tx_uidx` ON `dividend_import_events` (`dividend_transaction_id`);--> statement-breakpoint
CREATE INDEX `dividend_import_events_account_symbol_idx` ON `dividend_import_events` (`account_id`,`symbol`);