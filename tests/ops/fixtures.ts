import type { InstrumentType, ProviderId } from "@/domain/instrument";
import type { FxSnapshots } from "@/domain/transaction/fx-snapshots.types";
import type { TransactionType } from "@/domain/transaction/transaction.types";
import type { Database } from "@/data/db";
import {
  accounts,
  fxRateHistory,
  priceHistory,
  symbols,
  transactions,
  users,
} from "@/data/schema";

export const SYNTHETIC_USER_ID = "default";
export const SYNTHETIC_USER_NAME = "Synthetic User";
export const SYNTHETIC_USER_CREATED_AT = new Date("2024-01-01T00:00:00.000Z");
export interface SyntheticAccountSeed {
  id: string;
  name: string;
  currency: string;
  website: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SyntheticSymbolSeed {
  ticker: string;
  name: string | null;
  exchange: string | null;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
  withholdingRefundable: boolean;
}

export interface SyntheticTransactionSeed {
  id: string;
  accountId: string;
  type: TransactionType;
  symbol: string;
  instrumentType: InstrumentType;
  instrumentProvider: ProviderId;
  date: Date;
  quantity: number;
  unitPrice: number;
  fee: number;
  purchaseRate: number | null;
  nraTax: number | null;
  notes: string | null;
  fxSnapshots: FxSnapshots | null;
  reinvestDividends: boolean;
  isDrip: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SyntheticPriceSeed {
  id: string;
  symbol: string;
  instrumentProvider: ProviderId;
  date: Date;
  close: number;
  currency: string;
  dividendAdjusted: boolean;
}

export interface SyntheticFxRateSeed {
  id: string;
  date: Date;
  currency: string;
  source: string;
  buyRate: number;
  sellRate: number;
}

const d = (isoDate: string) => new Date(`${isoDate}T00:00:00.000Z`);
const ts = (isoTimestamp: string) => new Date(isoTimestamp);

export const SYNTHETIC_ACCOUNTS: readonly SyntheticAccountSeed[] = [
  {
    id: "acc-usd-broker",
    name: "Synthetic US Broker",
    currency: "USD",
    website: "https://broker.example.com",
    createdAt: ts("2024-01-01T00:00:00.000Z"),
    updatedAt: ts("2024-01-01T00:00:00.000Z"),
  },
  {
    id: "acc-eur-broker",
    name: "Synthetic EU Broker",
    currency: "EUR",
    website: null,
    createdAt: ts("2024-01-02T00:00:00.000Z"),
    updatedAt: ts("2024-01-02T00:00:00.000Z"),
  },
  {
    id: "acc-brl-tesouro",
    name: "Synthetic BR Tesouro",
    currency: "BRL",
    website: "https://tesouro.example.br",
    createdAt: ts("2024-01-03T00:00:00.000Z"),
    updatedAt: ts("2024-01-03T00:00:00.000Z"),
  },
  {
    id: "acc-chf-missing-fx",
    name: "Synthetic Missing-FX Broker",
    currency: "CHF",
    website: null,
    createdAt: ts("2024-01-04T00:00:00.000Z"),
    updatedAt: ts("2024-01-04T00:00:00.000Z"),
  },
];

export const SYNTHETIC_SYMBOLS: readonly SyntheticSymbolSeed[] = [
  {
    ticker: "ACME",
    name: "Acme Synthetic Corp",
    exchange: "NASDAQ",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: false,
  },
  {
    ticker: "GLOB",
    name: "Global Synthetic ETF",
    exchange: "NYSE",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: false,
  },
  {
    ticker: "TBIL",
    name: "Treasury Bill Synthetic ETF",
    exchange: "NYSE",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: true,
  },
  {
    ticker: "EURO.L",
    name: "Euro Synthetic PLC",
    exchange: "LSE",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: false,
  },
  {
    ticker: "UNPR",
    name: "Unpriced Synthetic Co",
    exchange: "NYSE",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: false,
  },
  {
    ticker: "NOFX",
    name: "Swiss Synthetic AG",
    exchange: "SIX",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    withholdingRefundable: false,
  },
  {
    ticker: "TESOURO-IPCA-2035",
    name: "Tesouro IPCA+ 2035",
    exchange: "Tesouro Direto",
    instrumentType: "BOND",
    instrumentProvider: "TESOURO",
    withholdingRefundable: false,
  },
];

/**
 * Disposable synthetic transactions exercising the ledger's edge cases:
 * - Same-day buy/sell where a sale recorded earlier is covered by a later buy
 * - Timestamp ties (identical date and createdAt, both mixed-type and same-type)
 * - DRIP dividend + auto-reinvested BUY pair
 * - Partial sale
 * - Nullable bond fields (purchaseRate present and null, nraTax null, notes null)
 * - Creditable and refundable foreign dividend withholding
 * - Missing quotes (UNPR has no PriceHistory)
 * - Missing FX and PTAX rate (NOFX in CHF)
 * - December sales settling in January of the following tax year (T+1 US & T+2 non-US)
 * - December dividend flagged in yearEndTransactions
 */
export const SYNTHETIC_TRANSACTIONS: readonly SyntheticTransactionSeed[] = [
  // Initial 2024 position for ACME (2 shares) so 2025-03-10 sell of 5 needs same-day buy of 8
  {
    id: "tx-01-acme-init-2024",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "ACME",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2024-06-14"),
    quantity: 2,
    unitPrice: 100.25,
    fee: 1.5,
    purchaseRate: null,
    nraTax: null,
    notes: "Initial synthetic lot",
    fxSnapshots: {
      "USD/BRL": { source: "PTAX", buy: 5.3512, sell: 5.3518 },
    },
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2024-06-14T12:00:00.000Z"),
    updatedAt: ts("2024-06-14T12:00:00.000Z"),
  },
  // Refundable withholding ETF purchase (TBIL)
  {
    id: "tx-02-tbil-buy",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "TBIL",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-02-10"),
    quantity: 20,
    unitPrice: 50.0,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: null,
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-02-10T10:00:00.000Z"),
    updatedAt: ts("2025-02-10T10:00:00.000Z"),
  },
  // Non-US equity in EUR (T+2 settlement)
  {
    id: "tx-03-euro-buy",
    accountId: "acc-eur-broker",
    type: "BUY",
    symbol: "EURO.L",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-03-03"),
    quantity: 10,
    unitPrice: 40.5,
    fee: 2.0,
    purchaseRate: null,
    nraTax: null,
    notes: "European lot",
    fxSnapshots: {
      "EUR/BRL": { source: "PTAX", buy: 6.1204, sell: 6.1215 },
    },
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-03-03T11:00:00.000Z"),
    updatedAt: ts("2025-03-03T11:00:00.000Z"),
  },
  // Same-day sale recorded BEFORE the covering same-day purchase
  {
    id: "tx-04-acme-sameday-sell",
    accountId: "acc-usd-broker",
    type: "SELL",
    symbol: "ACME",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-03-10"),
    quantity: 5,
    unitPrice: 120.0,
    fee: 1.0,
    purchaseRate: null,
    nraTax: null,
    notes: "Sale covered by later same-day buy",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-03-10T10:00:00.000Z"),
    updatedAt: ts("2025-03-10T10:00:00.000Z"),
  },
  {
    id: "tx-05-acme-sameday-buy",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "ACME",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-03-10"),
    quantity: 8,
    unitPrice: 110.0,
    fee: 2.0,
    purchaseRate: null,
    nraTax: null,
    notes: "Same-day covering buy",
    fxSnapshots: {
      "USD/BRL": { source: "PTAX", buy: 5.781, sell: 5.7816 },
    },
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-03-10T10:05:00.000Z"),
    updatedAt: ts("2025-03-10T10:05:00.000Z"),
  },
  // Missing quotes instrument (UNPR has no PriceHistory rows)
  {
    id: "tx-06-unpriced-buy",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "UNPR",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-04-01"),
    quantity: 10,
    unitPrice: 25.0,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: "Unpriced position",
    fxSnapshots: {
      "USD/BRL": { source: "PTAX", buy: 5.701, sell: 5.7016 },
    },
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-04-01T15:00:00.000Z"),
    updatedAt: ts("2025-04-01T15:00:00.000Z"),
  },
  // Missing FX rate & missing PTAX rate (CHF)
  {
    id: "tx-07-missing-fx-buy",
    accountId: "acc-chf-missing-fx",
    type: "BUY",
    symbol: "NOFX",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-04-15"),
    quantity: 3,
    unitPrice: 80.0,
    fee: 1.25,
    purchaseRate: null,
    nraTax: null,
    notes: "Missing FX and PTAX rate case",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-04-15T09:30:00.000Z"),
    updatedAt: ts("2025-04-15T09:30:00.000Z"),
  },
  // Bond with contracted purchaseRate and bond with null purchaseRate
  {
    id: "tx-08-bond-with-rate",
    accountId: "acc-brl-tesouro",
    type: "BUY",
    symbol: "TESOURO-IPCA-2035",
    instrumentType: "BOND",
    instrumentProvider: "TESOURO",
    date: d("2025-05-02"),
    quantity: 2,
    unitPrice: 3500.25,
    fee: 0,
    purchaseRate: 6.15,
    nraTax: null,
    notes: "IPCA+6.15%",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-05-02T13:00:00.000Z"),
    updatedAt: ts("2025-05-02T13:00:00.000Z"),
  },
  {
    id: "tx-09-bond-null-rate",
    accountId: "acc-brl-tesouro",
    type: "BUY",
    symbol: "TESOURO-IPCA-2035",
    instrumentType: "BOND",
    instrumentProvider: "TESOURO",
    date: d("2025-05-09"),
    quantity: 1,
    unitPrice: 3600.5,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: null,
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-05-09T13:00:00.000Z"),
    updatedAt: ts("2025-05-09T13:00:00.000Z"),
  },
  // Timestamp tie #1 (identical date + createdAt, BUY and DIVIDEND on same symbol)
  {
    id: "tx-10-tie-glob-buy",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-05-15"),
    quantity: 10,
    unitPrice: 50.0,
    fee: 1.0,
    purchaseRate: null,
    nraTax: null,
    notes: "Mixed-type timestamp tie buy",
    fxSnapshots: null,
    reinvestDividends: true,
    isDrip: false,
    createdAt: ts("2025-05-15T14:00:00.000Z"),
    updatedAt: ts("2025-05-15T14:00:00.000Z"),
  },
  {
    id: "tx-11-tie-glob-div",
    accountId: "acc-usd-broker",
    type: "DIVIDEND",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-05-15"),
    quantity: 10,
    unitPrice: 1.5,
    fee: 0,
    purchaseRate: null,
    nraTax: 0.3,
    notes: "Mixed-type timestamp tie dividend",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-05-15T14:00:00.000Z"),
    updatedAt: ts("2025-05-15T14:00:00.000Z"),
  },
  // Timestamp tie #2 (identical date + createdAt + type BUY on same symbol)
  {
    id: "tx-12-tie-same-type-a",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-05-20"),
    quantity: 4,
    unitPrice: 52.0,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: "Same-type timestamp tie lot A",
    fxSnapshots: null,
    reinvestDividends: true,
    isDrip: false,
    createdAt: ts("2025-05-20T09:00:00.000Z"),
    updatedAt: ts("2025-05-20T09:00:00.000Z"),
  },
  {
    id: "tx-13-tie-same-type-b",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-05-20"),
    quantity: 6,
    unitPrice: 54.0,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: "Same-type timestamp tie lot B",
    fxSnapshots: null,
    reinvestDividends: true,
    isDrip: false,
    createdAt: ts("2025-05-20T09:00:00.000Z"),
    updatedAt: ts("2025-05-20T09:00:00.000Z"),
  },
  // DRIP dividend + DRIP reinvestment BUY
  {
    id: "tx-14-glob-drip-div",
    accountId: "acc-usd-broker",
    type: "DIVIDEND",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-06-20"),
    quantity: 20,
    unitPrice: 1.25,
    fee: 0,
    purchaseRate: null,
    nraTax: 0.3,
    notes: "Quarterly dividend before DRIP",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-06-20T16:00:00.000Z"),
    updatedAt: ts("2025-06-20T16:00:00.000Z"),
  },
  {
    id: "tx-15-glob-drip-buy",
    accountId: "acc-usd-broker",
    type: "BUY",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-06-20"),
    quantity: 0.35,
    unitPrice: 50.0,
    fee: 0,
    purchaseRate: null,
    nraTax: null,
    notes: "Auto-reinvested DRIP purchase",
    fxSnapshots: null,
    reinvestDividends: true,
    isDrip: true,
    createdAt: ts("2025-06-20T16:00:01.000Z"),
    updatedAt: ts("2025-06-20T16:00:01.000Z"),
  },
  // Partial sale of GLOB
  {
    id: "tx-16-glob-partial-sale",
    accountId: "acc-usd-broker",
    type: "SELL",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-07-10"),
    quantity: 5,
    unitPrice: 60.0,
    fee: 1.0,
    purchaseRate: null,
    nraTax: null,
    notes: "Partial position trim",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-07-10T14:30:00.000Z"),
    updatedAt: ts("2025-07-10T14:30:00.000Z"),
  },
  // Refundable withholding dividend (TBIL)
  {
    id: "tx-17-tbil-refundable-div",
    accountId: "acc-usd-broker",
    type: "DIVIDEND",
    symbol: "TBIL",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-08-15"),
    quantity: 20,
    unitPrice: 0.42,
    fee: 0,
    purchaseRate: null,
    nraTax: 0.3,
    notes: "Refundable US Treasury withholding",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-08-15T12:00:00.000Z"),
    updatedAt: ts("2025-08-15T12:00:00.000Z"),
  },
  // December dividend (flagged in yearEndTransactions)
  {
    id: "tx-18-glob-dec-div",
    accountId: "acc-usd-broker",
    type: "DIVIDEND",
    symbol: "GLOB",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-12-19"),
    quantity: 15.35,
    unitPrice: 1.1,
    fee: 0,
    purchaseRate: null,
    nraTax: 0.3,
    notes: "Year-end ex-date dividend",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-12-19T12:00:00.000Z"),
    updatedAt: ts("2025-12-19T12:00:00.000Z"),
  },
  // December non-US sale settling in January 2026 (T+2: Dec 30 -> Jan 2)
  {
    id: "tx-19-euro-dec-sale",
    accountId: "acc-eur-broker",
    type: "SELL",
    symbol: "EURO.L",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-12-30"),
    quantity: 4,
    unitPrice: 48.0,
    fee: 1.5,
    purchaseRate: null,
    nraTax: null,
    notes: "December non-US sale settling next year",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-12-30T15:00:00.000Z"),
    updatedAt: ts("2025-12-30T15:00:00.000Z"),
  },
  // December US sale settling in January 2026 (T+1: Dec 31 -> Jan 2, Jan 1 holiday)
  {
    id: "tx-20-acme-dec-sale",
    accountId: "acc-usd-broker",
    type: "SELL",
    symbol: "ACME",
    instrumentType: "EQUITY",
    instrumentProvider: "YAHOO",
    date: d("2025-12-31"),
    quantity: 3,
    unitPrice: 135.0,
    fee: 1.0,
    purchaseRate: null,
    nraTax: null,
    notes: "December US sale settling next year",
    fxSnapshots: null,
    reinvestDividends: false,
    isDrip: false,
    createdAt: ts("2025-12-31T18:00:00.000Z"),
    updatedAt: ts("2025-12-31T18:00:00.000Z"),
  },
];

export const SYNTHETIC_PRICES: readonly SyntheticPriceSeed[] = [
  // ACME (USD)
  {
    id: "ph-acme-1",
    symbol: "ACME",
    instrumentProvider: "YAHOO",
    date: d("2024-06-17"),
    close: 102.5,
    currency: "USD",
    dividendAdjusted: false,
  },
  {
    id: "ph-acme-2",
    symbol: "ACME",
    instrumentProvider: "YAHOO",
    date: d("2025-03-10"),
    close: 118.0,
    currency: "USD",
    dividendAdjusted: false,
  },
  {
    id: "ph-acme-3",
    symbol: "ACME",
    instrumentProvider: "YAHOO",
    date: d("2026-01-12"),
    close: 140.0,
    currency: "USD",
    dividendAdjusted: false,
  },
  // GLOB (USD)
  {
    id: "ph-glob-1",
    symbol: "GLOB",
    instrumentProvider: "YAHOO",
    date: d("2025-05-19"),
    close: 51.25,
    currency: "USD",
    dividendAdjusted: false,
  },
  {
    id: "ph-glob-2",
    symbol: "GLOB",
    instrumentProvider: "YAHOO",
    date: d("2025-07-14"),
    close: 59.5,
    currency: "USD",
    dividendAdjusted: false,
  },
  {
    id: "ph-glob-3",
    symbol: "GLOB",
    instrumentProvider: "YAHOO",
    date: d("2026-01-12"),
    close: 64.0,
    currency: "USD",
    dividendAdjusted: false,
  },
  // TBIL (USD)
  {
    id: "ph-tbil-1",
    symbol: "TBIL",
    instrumentProvider: "YAHOO",
    date: d("2025-02-10"),
    close: 50.02,
    currency: "USD",
    dividendAdjusted: false,
  },
  {
    id: "ph-tbil-2",
    symbol: "TBIL",
    instrumentProvider: "YAHOO",
    date: d("2026-01-12"),
    close: 50.15,
    currency: "USD",
    dividendAdjusted: false,
  },
  // EURO.L (EUR)
  {
    id: "ph-euro-1",
    symbol: "EURO.L",
    instrumentProvider: "YAHOO",
    date: d("2025-03-03"),
    close: 41.0,
    currency: "EUR",
    dividendAdjusted: false,
  },
  {
    id: "ph-euro-2",
    symbol: "EURO.L",
    instrumentProvider: "YAHOO",
    date: d("2026-01-12"),
    close: 49.25,
    currency: "EUR",
    dividendAdjusted: false,
  },
  // NOFX (CHF)
  {
    id: "ph-nofx-1",
    symbol: "NOFX",
    instrumentProvider: "YAHOO",
    date: d("2025-04-21"),
    close: 82.0,
    currency: "CHF",
    dividendAdjusted: false,
  },
  // TESOURO-IPCA-2035 (BRL, TESOURO provider)
  {
    id: "ph-tesouro-1",
    symbol: "TESOURO-IPCA-2035",
    instrumentProvider: "TESOURO",
    date: d("2025-05-05"),
    close: 3520.0,
    currency: "BRL",
    dividendAdjusted: false,
  },
  {
    id: "ph-tesouro-2",
    symbol: "TESOURO-IPCA-2035",
    instrumentProvider: "TESOURO",
    date: d("2026-01-12"),
    close: 3710.4,
    currency: "BRL",
    dividendAdjusted: false,
  },
  // Intentionally NO rows for UNPR (missing quotes scenario)
];

export const SYNTHETIC_PTAX_RATES: readonly SyntheticFxRateSeed[] = [
  { id: "fx-usd-2024-06-14", date: d("2024-06-14"), currency: "USD", source: "PTAX", buyRate: 5.3512, sellRate: 5.3518 },
  { id: "fx-usd-2025-02-10", date: d("2025-02-10"), currency: "USD", source: "PTAX", buyRate: 5.7901, sellRate: 5.7907 },
  { id: "fx-eur-2025-03-03", date: d("2025-03-03"), currency: "EUR", source: "PTAX", buyRate: 6.1204, sellRate: 6.1215 },
  { id: "fx-usd-2025-03-10", date: d("2025-03-10"), currency: "USD", source: "PTAX", buyRate: 5.781, sellRate: 5.7816 },
  { id: "fx-usd-2025-03-11", date: d("2025-03-11"), currency: "USD", source: "PTAX", buyRate: 5.812, sellRate: 5.8126 },
  { id: "fx-usd-2025-04-01", date: d("2025-04-01"), currency: "USD", source: "PTAX", buyRate: 5.701, sellRate: 5.7016 },
  { id: "fx-usd-2025-05-15", date: d("2025-05-15"), currency: "USD", source: "PTAX", buyRate: 5.642, sellRate: 5.6426 },
  { id: "fx-usd-2025-05-20", date: d("2025-05-20"), currency: "USD", source: "PTAX", buyRate: 5.661, sellRate: 5.6616 },
  { id: "fx-usd-2025-06-20", date: d("2025-06-20"), currency: "USD", source: "PTAX", buyRate: 5.512, sellRate: 5.5126 },
  { id: "fx-usd-2025-07-10", date: d("2025-07-10"), currency: "USD", source: "PTAX", buyRate: 5.541, sellRate: 5.5416 },
  { id: "fx-usd-2025-07-11", date: d("2025-07-11"), currency: "USD", source: "PTAX", buyRate: 5.562, sellRate: 5.5626 },
  { id: "fx-usd-2025-08-15", date: d("2025-08-15"), currency: "USD", source: "PTAX", buyRate: 5.481, sellRate: 5.4816 },
  { id: "fx-usd-2025-12-19", date: d("2025-12-19"), currency: "USD", source: "PTAX", buyRate: 5.431, sellRate: 5.4316 },
  { id: "fx-eur-2025-12-30", date: d("2025-12-30"), currency: "EUR", source: "PTAX", buyRate: 6.2901, sellRate: 6.2912 },
  { id: "fx-usd-2025-12-31", date: d("2025-12-31"), currency: "USD", source: "PTAX", buyRate: 5.451, sellRate: 5.4516 },
  // Following-year settlement PTAX rates (Jan 2, 2026) for December 2025 sales
  { id: "fx-usd-2026-01-02", date: d("2026-01-02"), currency: "USD", source: "PTAX", buyRate: 5.4902, sellRate: 5.4908 },
  { id: "fx-eur-2026-01-02", date: d("2026-01-02"), currency: "EUR", source: "PTAX", buyRate: 6.3405, sellRate: 6.3418 },
  // Intentionally NO CHF PTAX rows (missing PTAX rate scenario)
];

/** Inserts the dataset into a migrated D1, keeping the recorded order of trades. */
export async function seedD1(db: Database): Promise<void> {
  await db.insert(users).values({
    id: SYNTHETIC_USER_ID,
    name: SYNTHETIC_USER_NAME,
    createdAt: SYNTHETIC_USER_CREATED_AT,
  });
  for (const account of SYNTHETIC_ACCOUNTS) {
    await db.insert(accounts).values({ ...account, userId: SYNTHETIC_USER_ID });
  }
  for (const symbol of SYNTHETIC_SYMBOLS) await db.insert(symbols).values(symbol);
  for (const tx of SYNTHETIC_TRANSACTIONS) await db.insert(transactions).values(tx);
  for (const price of SYNTHETIC_PRICES) await db.insert(priceHistory).values(price);
  for (const rate of SYNTHETIC_PTAX_RATES) await db.insert(fxRateHistory).values(rate);
}
