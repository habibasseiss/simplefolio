CREATE TABLE `tesouro_bonds` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`maturity_date` text NOT NULL,
	`base_date` text NOT NULL,
	`taxa_compra` real NOT NULL,
	`pu_compra` real NOT NULL,
	`pu_base` real NOT NULL,
	`taxa_venda` real,
	`pu_venda` real,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tesouro_bonds_title_idx` ON `tesouro_bonds` (`title`);--> statement-breakpoint
CREATE INDEX `tesouro_bonds_base_date_idx` ON `tesouro_bonds` (`base_date`);