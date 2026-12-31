import { describe, it, expect } from 'vitest';
import { computeChart, sliceChart } from '../chart';
import type { LedgerEntry, PricePoint } from '../types';
import { defined } from "@/domain/required";

/** A row as a repository returns it, with its recorded-order rank. */
const withSequence = <T extends object>(entry: T, sequence: number) => ({
  ...entry,
  sequence,
});

describe('Portfolio Utils', () => {
  describe('single symbol', () => {
    it('computes basic chart points for single symbol', () => {
      const transactions: LedgerEntry[] = [
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 5, account: { currency: 'USD' } },
      ];
      const priceHistory = [
        { currency: 'USD', date: new Date('2024-01-05'), close: 110 },
        { currency: 'USD', date: new Date('2024-01-12'), close: 120 },
      ];

      const chart = computeChart(transactions, new Map([['AAPL', priceHistory]]));
      
      expect(chart).toHaveLength(2);
      expect(chart[0]?.date).toBe('2024-01-05');
      // cost: 10 * 100 + 5 = 1005
      // value on week 1: 10 * 110 = 1100
      expect(chart[0]?.cost).toBe(1005);
      expect(chart[0]?.value).toBe(1100);

      // value on week 2: 10 * 120 = 1200
      expect(chart[1]?.value).toBe(1200);
    });

    it('correctly sorts transactions and handles SELL proportional cost deduction', () => {
      // Mock transactions fed in random/descending order
      const transactions: LedgerEntry[] = [
        { symbol: 'AAPL', type: 'SELL', date: new Date('2024-02-01'), quantity: 5, unitPrice: 150, fee: 2, account: { currency: 'USD' } },
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-10'), quantity: 5, unitPrice: 110, fee: 0, account: { currency: 'USD' } },
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 5, unitPrice: 90, fee: 0, account: { currency: 'USD' } },
      ];

      const priceHistory = [
        { currency: 'USD', date: new Date('2024-02-05'), close: 160 },
      ];

      const chart = computeChart(transactions, new Map([['AAPL', priceHistory]]));
      
      // Breakdown of chronology inside the loop:
      // Jan 1: BUY 5 @ 90 = $450 cost (shares: 5)
      // Jan 10: BUY 5 @ 110 = $550 cost (cumulative cost: $1000, shares: 10)
      // Feb 1: SELL 5. Avg Cost = $1000 / 10 = $100.
      // Proportional deduction: 5 * 100 = $500. Remaining cost: $500.
      
      expect(chart).toHaveLength(1);
      expect(chart[0]?.cost).toBe(500); // Cost basis is accurately $500!
      expect(chart[0]?.value).toBe(5 * 160); // Remaining 5 shares * $160
    });

    it('does not include transactions after the price point date', () => {
      const transactions: LedgerEntry[] = [
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-03'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
      ];
      const priceHistory = [
        { currency: 'USD', date: new Date('2024-01-02'), close: 110 },
      ];

      const chart = computeChart(transactions, new Map([['AAPL', priceHistory]]));

      expect(chart).toHaveLength(1);
      expect(chart[0]?.cost).toBe(1000);
      expect(chart[0]?.value).toBe(1100);
    });
  });

  describe('several symbols', () => {
    it('computes portfolio chart points applying FX rates and summing properties', () => {
      const transactions: LedgerEntry[] = [
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
        { symbol: 'SHOP', type: 'BUY', date: new Date('2024-01-01'), quantity: 5, unitPrice: 50, fee: 0, account: { currency: 'CAD' } },
      ];

      const priceHistoryMap = new Map<string, PricePoint[]>();
      priceHistoryMap.set('AAPL', [
        { currency: 'USD', date: new Date('2024-01-08'), close: 150 },
      ]);
      priceHistoryMap.set('SHOP', [
        { currency: 'CAD', date: new Date('2024-01-08'), close: 60 },
      ]);

      const fxRates = new Map([
        ['CAD', 0.75],
        ['USD', 1],
      ]);

      const chart = computeChart(transactions, priceHistoryMap, (c) => defined(fxRates.get(c)));
      
      expect(chart).toHaveLength(1);
      // Cost: 
      // AAPL in USD = (10*100) * 1 = 1000
      // SHOP in CAD = (5*50) * 0.75 = 250*0.75 = 187.5
      // Total cost = 1187.5
      expect(chart[0]?.cost).toBe(1187.5);

      // Value:
      // AAPL value = 10*150 * 1 = 1500
      // SHOP value = 5*60 * 0.75 = 300*0.75 = 225
      // Total value = 1725
      expect(chart[0]?.value).toBe(1725);
    });

    it('does not use future price rows for earlier chart points', () => {
      const transactions: LedgerEntry[] = [
        { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
        { symbol: 'MSFT', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 50, fee: 0, account: { currency: 'USD' } },
      ];

      const priceHistoryMap = new Map<string, PricePoint[]>([
        ['AAPL', [
          { currency: 'USD', date: new Date('2026-04-26'), close: 100 },
          { currency: 'USD', date: new Date('2026-05-01'), close: 110 },
        ]],
        ['MSFT', [
          { currency: 'USD', date: new Date('2026-04-26'), close: 50 },
        ]],
      ]);

      const chart = computeChart(transactions, priceHistoryMap);

      expect(chart).toHaveLength(2);
      expect(chart[0]?.date).toBe('2026-04-26');
      expect(chart[0]?.value).toBe(1500);
      expect(chart[1]?.date).toBe('2026-05-01');
      expect(chart[1]?.value).toBe(1600);
    });

    describe('Time-Weighted Return (TWR)', () => {
      it('calculates compound TWR correctly isolating cash flows', () => {
        // Week 1: Buy 10 @ $100 = $1,000 cash flow
        // End of Week 1: Price = $110 -> Value $1,100
        // Week 1 Return = (1100 - 1000) / 1000 = 10%
        //
        // Week 2: Buy 5 @ $110 = $550 cash flow
        // End of Week 2: Price = $120 -> Value 15 * $120 = $1,800
        // Week 2 Return = (1800 - (1100 + 550)) / (1100 + 550) = (1800 - 1650) / 1650 = 150 / 1650 = ~9.09%
        //
        // Cumulative TWR = (1.10) * (1.0909) - 1 = 1.20 - 1 = 20%

        const transactions: LedgerEntry[] = [
          { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
          { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-15'), quantity: 5, unitPrice: 110, fee: 0, account: { currency: 'USD' } },
        ];

        const priceHistoryMap = new Map<string, PricePoint[]>([
          ['AAPL', [
            { currency: 'USD', date: new Date('2024-01-05'), close: 110 },
            { currency: 'USD', date: new Date('2024-01-19'), close: 120 },
          ]]
        ]);

        const chart = computeChart(transactions, priceHistoryMap);

        expect(chart).toHaveLength(2);

        // Week 1
        expect(chart[0]?.value).toBe(1100);
        expect(chart[0]?.twr).toBeCloseTo(0.10, 4);

        // Week 2
        expect(chart[1]?.value).toBe(1800);
        // (1.10) * (1 + 150/1650) - 1
        expect(chart[1]?.twr).toBeCloseTo(0.20, 4);
      });

      it('includes cash dividends as portfolio returns instead of price losses', () => {
        const transactions: LedgerEntry[] = [
          { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
          { symbol: 'AAPL', type: 'DIVIDEND', date: new Date('2024-01-12'), quantity: 10, unitPrice: 1, fee: 0, nraTax: null, account: { currency: 'USD' } },
        ];

        const priceHistoryMap = new Map<string, PricePoint[]>([
          ['AAPL', [
            { currency: 'USD', date: new Date('2024-01-05'), close: 100 },
            { currency: 'USD', date: new Date('2024-01-12'), close: 99 },
          ]]
        ]);

        const chart = computeChart(transactions, priceHistoryMap);

        expect(chart).toHaveLength(2);
        expect(chart[0]?.twr).toBeCloseTo(0, 4);
        // End value is $990 after a $10 cash dividend, so total return is flat.
        expect(chart[1]?.value).toBe(990);
        expect(chart[1]?.twr).toBeCloseTo(0, 4);
      });

      it('handles DRIP dividends as a dividend withdrawal offset by a reinvestment BUY', () => {
        const transactions: LedgerEntry[] = [
          { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-01'), quantity: 10, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
          { symbol: 'AAPL', type: 'DIVIDEND', date: new Date('2024-01-12'), quantity: 10, unitPrice: 1, fee: 0, nraTax: null, account: { currency: 'USD' } },
          { symbol: 'AAPL', type: 'BUY', date: new Date('2024-01-12'), quantity: 0.1, unitPrice: 100, fee: 0, account: { currency: 'USD' } },
        ];

        const priceHistoryMap = new Map<string, PricePoint[]>([
          ['AAPL', [
            { currency: 'USD', date: new Date('2024-01-05'), close: 100 },
            { currency: 'USD', date: new Date('2024-01-12'), close: 100 },
          ]]
        ]);

        const chart = computeChart(transactions, priceHistoryMap);

        expect(chart).toHaveLength(2);
        expect(chart[1]?.value).toBe(1010);
        expect(chart[1]?.cost).toBe(1010);
        expect(chart[1]?.twr).toBeCloseTo(0.01, 4);
      });
    });
    describe('regressions', () => {
      const buy = (symbol: string, date: string, quantity: number, unitPrice: number): LedgerEntry =>
        ({ symbol, type: 'BUY', date: new Date(date), quantity, unitPrice, fee: 0, account: { currency: 'USD' } });
      const sell = (symbol: string, date: string, quantity: number, unitPrice: number): LedgerEntry =>
        ({ ...buy(symbol, date, quantity, unitPrice), type: 'SELL' });
      const price = (date: string, close: number): PricePoint => ({ date: new Date(date), close, currency: 'USD' });

      it('keeps the return finite after selling everything at a loss', () => {
        const chart = computeChart(
          [buy('A', '2024-01-01', 10, 100), sell('A', '2024-01-10', 10, 99)],
          new Map([['A', [price('2024-01-01', 100), price('2024-01-15', 95)]]]),
        );
        expect(chart.at(-1)).toMatchObject({ value: 0, cost: 0 });
        expect(defined(chart.at(-1)).twr).toBeCloseTo(-0.01, 6);
      });

      it('does not report a loss while a new symbol has no price yet', () => {
        const chart = computeChart(
          [buy('A', '2024-01-01', 1, 100), buy('B', '2024-01-02', 1, 100), buy('C', '2024-01-02', 1, 50)],
          new Map([
            ['A', [price('2024-01-01', 100), price('2024-01-08', 100), price('2024-01-15', 100)]],
            ['B', [price('2024-01-15', 100)]],
          ]),
        );
        expect(chart.map((p) => p.twr)).toEqual([0, 0, 0]);
        expect(chart.map((p) => p.value)).toEqual([100, 100, 200]);
      });

      it('handles a same-day buy and sell in any input order', () => {
        const chart = computeChart(
          [sell('A', '2024-01-01', 4, 100), buy('A', '2024-01-01', 10, 100)],
          new Map([['A', [price('2024-01-01', 100)]]]),
        );
        expect(chart[0]).toMatchObject({ value: 600, cost: 600 });
      });

      it('preserves ascending ledger sequence on timestamp-tied same-day trades arriving newest first', () => {
        const sellTime = new Date('2025-08-01T10:00:00.000Z');
        const buyTime = new Date('2025-08-01T11:00:00.000Z');
        const newestFirst: LedgerEntry[] = [
          withSequence({ ...buy('A', '2025-08-01', 10, 200), createdAt: buyTime }, 3),
          withSequence({ ...buy('A', '2025-08-01', 10, 100), createdAt: buyTime }, 2),
          withSequence({ ...sell('A', '2025-08-01', 5, 150), createdAt: sellTime }, 1),
        ];
        const chart = computeChart(
          newestFirst,
          new Map([['A', [price('2025-08-01', 200)]]]),
        );
        expect(chart[0]).toMatchObject({ value: 3000, cost: 2500 });
      });

      it('returns no points without a purchase or prices', () => {
        expect(computeChart([], new Map([['A', [price('2024-01-01', 1)]]]))).toEqual([]);
        expect(computeChart([buy('A', '2024-01-01', 1, 1)], new Map())).toEqual([]);
      });

      it('slices by inclusive ISO dates', () => {
        const points = ['2024-01-01', '2024-01-08', '2024-01-15'].map((date) => ({ date, value: 0, cost: 0, twr: 0 }));
        expect(sliceChart(points, '2024-01-08', '2024-01-08').map((p) => p.date)).toEqual(['2024-01-08']);
        expect(sliceChart(points)).toBe(points);
      });
    });
  });
});
