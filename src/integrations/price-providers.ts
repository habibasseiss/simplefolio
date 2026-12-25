import type { ProviderId } from "@/domain/instrument";
import { tesouroPrices } from "./tesouro/provider";
import type { PriceProvider } from "./types";
import { yahooPrices } from "./yahoo";

/** To add a source, extend `PROVIDER_IDS` and register its provider here. */
export const PRICE_PROVIDERS: Record<ProviderId, PriceProvider> = {
  YAHOO: yahooPrices,
  TESOURO: tesouroPrices,
};
