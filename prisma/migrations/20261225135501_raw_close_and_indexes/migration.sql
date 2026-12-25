-- DropIndex
DROP INDEX "FxRateHistory_date_currency_idx";

-- DropIndex
DROP INDEX "PriceHistory_symbol_instrumentProvider_idx";

-- AlterTable
ALTER TABLE "PriceHistory" ADD COLUMN     "dividendAdjusted" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "FxRateHistory_currency_source_idx" ON "FxRateHistory"("currency", "source");

-- CreateIndex
CREATE INDEX "Transaction_accountId_date_idx" ON "Transaction"("accountId", "date");

-- CreateIndex
CREATE INDEX "Transaction_symbol_idx" ON "Transaction"("symbol");

-- Yahoo prices were stored adjusted for dividends. Flag them so the next sync
-- reloads each symbol; they stay visible until the reload succeeds.
UPDATE "PriceHistory" SET "dividendAdjusted" = true WHERE "instrumentProvider" = 'YAHOO';

-- Bonds imported from CSV were registered as Yahoo equities.
UPDATE "Symbol" SET "instrumentType" = 'BOND', "instrumentProvider" = 'TESOURO'
WHERE "ticker" IN (SELECT "symbol" FROM "Transaction" WHERE "instrumentProvider" = 'TESOURO');
