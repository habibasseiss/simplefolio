/** One Tesouro Direto bond's quote on one business day. Dates are YYYY-MM-DD. */
export interface TesouroBondQuote {
  id: string;
  /** Such as "Tesouro Selic 2029" */
  title: string;
  maturityDate: string;
  baseDate: string;
  /** Purchase yield, % a year */
  taxaCompra: number;
  /** Purchase unit price in BRL; 0 while the bond is not on sale */
  puCompra: number;
  puBase: number;
  taxaVenda: number | null;
  puVenda: number | null;
}
