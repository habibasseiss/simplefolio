export type HoldingSymbol = {
  symbol: string;
  instrumentType: string;
  instrumentProvider: string;
};

export type HoldingTransaction = {
  symbol: string;
  type: string;
  quantity: number;
};

export const ZERO_POSITION_EPSILON = 0.000001;

export function normalizeZero(value: number, epsilon = ZERO_POSITION_EPSILON) {
  return Math.abs(value) < epsilon ? 0 : value;
}

export function splitSymbolsByPosition<TSymbol extends HoldingSymbol>(
  symbols: TSymbol[],
  transactions: HoldingTransaction[],
) {
  const quantities = new Map<string, number>();

  for (const tx of transactions) {
    if (tx.type === "BUY") {
      quantities.set(tx.symbol, (quantities.get(tx.symbol) ?? 0) + tx.quantity);
    } else if (tx.type === "SELL") {
      quantities.set(tx.symbol, (quantities.get(tx.symbol) ?? 0) - tx.quantity);
    }
  }

  const active: TSymbol[] = [];
  const zeroed: TSymbol[] = [];

  for (const symbol of symbols) {
    const quantity = normalizeZero(quantities.get(symbol.symbol) ?? 0);
    if (quantity === 0) {
      zeroed.push(symbol);
    } else {
      active.push(symbol);
    }
  }

  return { active, zeroed };
}
