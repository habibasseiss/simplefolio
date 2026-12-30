import { createHash } from "node:crypto";

/**
 * Computes the exact 12-character hex bond ID produced by the sibling
 * `api-tesouro-direto/src/services/parser.ts` (`md5("${type}|${maturityDate}").slice(0, 12)`).
 */
export function siblingBondId(type: string, maturityDate: string): string {
  return createHash("md5")
    .update(`${type}|${maturityDate}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * Official Tesouro Transparente CSV header (8 semicolon-delimited columns).
 */
export const TESOURO_CSV_HEADER =
  "Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha";

/**
 * Public-data CSV fixture mirroring the exact format produced by Tesouro Transparente
 * and parsed by `../simplefolio_docker/api-tesouro-direto`.
 *
 * Covers:
 * - Multiple base dates (2025-11-27, 2025-12-01, 2025-12-02)
 * - compra + venda active bonds and a venda-only retired bond (PU Compra = 0,00)
 * - Decimal commas and Brazilian thousands dots (e.g. "17.847,41", "15.000,50", "0,10")
 * - Symbols containing "+" (IPCA+, RendA+, Educa+, IGPM+)
 * - Accented titles ("Tesouro Pré-fixado", "Tesouro IPCA+ com Juros Semestrais", "Aposentadoria Pública")
 * - Quoted fields containing semicolons/spaces
 */
const DAY1_ROWS = [
  TESOURO_CSV_HEADER,
  // 2025-11-27
  "Tesouro Selic;01/03/2029;27/11/2025;0,10;0,12;15.000,50;14.900,00;14.950,00",
  "Tesouro IPCA+;15/05/2035;27/11/2025;6,45;6,57;2.410,35;2.385,20;2.398,10",
  "Tesouro IPCA+ com Juros Semestrais;15/05/2045;27/11/2025;6,62;6,74;4.120,80;4.080,15;4.100,00",
  "Tesouro RendA+ Aposentadoria Extra;15/12/2064;27/11/2025;6,70;6,82;215,40;212,10;213,75",
  "Tesouro Educa+;15/12/2030;27/11/2025;6,55;6,67;3.112,90;3.095,00;3.103,45",
  "Tesouro Pré-fixado;01/01/2029;27/11/2025;13,25;13,37;690,12;685,40;687,80",
  // Venda-only retired bond (not offered for purchase -> puCompra = 0,00)
  "Tesouro IGPM+ com Juros Semestrais;01/04/2031;27/11/2025;0,00;6,20;0,00;5.430,25;5.425,00",
  // 2025-12-01
  "Tesouro Selic;01/03/2029;01/12/2025;0,11;0,13;15.025,75;14.925,10;14.975,40",
  "Tesouro IPCA+;15/05/2035;01/12/2025;6,50;6,62;2.405,10;2.380,00;2.392,55",
  "Tesouro IPCA+ com Juros Semestrais;15/05/2045;01/12/2025;6,65;6,77;4.115,20;4.075,00;4.095,10",
  "Tesouro RendA+ Aposentadoria Extra;15/12/2064;01/12/2025;6,72;6,84;214,80;211,50;213,15",
  "Tesouro Educa+;15/12/2030;01/12/2025;6,58;6,70;3.110,15;3.092,25;3.101,20",
  "Tesouro Pré-fixado;01/01/2029;01/12/2025;13,30;13,42;689,50;684,80;687,15",
  "Tesouro IGPM+ com Juros Semestrais;01/04/2031;01/12/2025;0,00;6,22;0,00;5.435,90;5.430,00",
] as const;

const DAY2_EXTRA_ROWS = [
  // 2025-12-02 (latest base date)
  "Tesouro Selic;01/03/2029;02/12/2025;0,12;0,14;17.847,41;17.820,33;17.823,12",
  "Tesouro IPCA+;15/05/2035;02/12/2025;6,40;6,52;2.425,90;2.400,50;2.413,20",
  "Tesouro IPCA+ com Juros Semestrais;15/05/2045;02/12/2025;6,58;6,70;4.140,60;4.100,25;4.120,40",
  "Tesouro RendA+ Aposentadoria Extra;15/12/2064;02/12/2025;6,68;6,80;216,75;213,40;215,05",
  "Tesouro Educa+;15/12/2030;02/12/2025;6,52;6,64;3.125,40;3.107,10;3.116,25",
  "Tesouro Pré-fixado;01/01/2029;02/12/2025;13,15;13,27;694,85;690,10;692,45",
  "Tesouro IGPM+ com Juros Semestrais;01/04/2031;02/12/2025;0,00;6,18;0,00;5.448,60;5.442,10",
] as const;

const DAY3_EXTRA_ROWS = [
  "Tesouro Selic;01/03/2029;03/12/2025;0,12;0,14;17.855,10;17.828,00;17.831,00",
  "Tesouro IPCA+;15/05/2035;03/12/2025;6,38;6,50;2.430,00;2.404,60;2.417,30",
  "Tesouro IPCA+ com Juros Semestrais;15/05/2045;03/12/2025;6,56;6,68;4.145,00;4.104,50;4.124,75",
  "Tesouro RendA+ Aposentadoria Extra;15/12/2064;03/12/2025;6,66;6,78;217,10;213,75;215,40",
  "Tesouro Educa+;15/12/2030;03/12/2025;6,50;6,62;3.129,00;3.110,70;3.119,85",
  "Tesouro Pré-fixado;01/01/2029;03/12/2025;13,12;13,24;696,00;691,25;693,60",
  "Tesouro IGPM+ com Juros Semestrais;01/04/2031;03/12/2025;0,00;6,15;0,00;5.455,00;5.449,00",
] as const;

export const SAMPLE_TESOURO_CSV_DAY1 = `${DAY1_ROWS.join("\n")}\n`;

/**
 * Day 2 CSV appends 2025-12-02 quotes onto Day 1 history (matching append-only
 * daily publication of Tesouro Transparente's PrecoTaxaTesouroDireto.csv).
 */
export const SAMPLE_TESOURO_CSV_DAY2 = `${[...DAY1_ROWS, ...DAY2_EXTRA_ROWS].join("\n")}\n`;

/**
 * Day 3 CSV appends 2025-12-03 quotes onto Day 2 history (used for rollback retention
 * and cleanup testing across 3 releases).
 */
export const SAMPLE_TESOURO_CSV_DAY3 = `${[...DAY1_ROWS, ...DAY2_EXTRA_ROWS, ...DAY3_EXTRA_ROWS].join("\n")}\n`;

/**
 * Expected sibling `/quotes?type=compra&limit=50&page=1` response shape for DAY2.
 * Matches `api-tesouro-direto/src/services/quotes.service.ts` + `parser.ts` exactly:
 * - Only latest baseDate (2025-12-02)
 * - Only bonds with puCompra > 0 (excludes venda-only IGPM+ 2031)
 * - Omits taxaVenda and puVenda
 */
export const EXPECTED_SIBLING_QUOTES_COMPRA_DAY2 = {
  meta: {
    page: 1,
    limit: 50,
    total: 6,
    totalPages: 1,
    source: "compra",
    fileDate: "2025-12-02",
  },
  data: [
    {
      id: siblingBondId("Tesouro Selic 2029", "2029-03-01"),
      type: "Tesouro Selic 2029",
      maturityDate: "2029-03-01",
      baseDate: "2025-12-02",
      taxaCompra: 0.12,
      puCompra: 17847.41,
      puBase: 17823.12,
    },
    {
      id: siblingBondId("Tesouro IPCA+ 2035", "2035-05-15"),
      type: "Tesouro IPCA+ 2035",
      maturityDate: "2035-05-15",
      baseDate: "2025-12-02",
      taxaCompra: 6.4,
      puCompra: 2425.9,
      puBase: 2413.2,
    },
    {
      id: siblingBondId(
        "Tesouro IPCA+ com Juros Semestrais 2045",
        "2045-05-15",
      ),
      type: "Tesouro IPCA+ com Juros Semestrais 2045",
      maturityDate: "2045-05-15",
      baseDate: "2025-12-02",
      taxaCompra: 6.58,
      puCompra: 4140.6,
      puBase: 4120.4,
    },
    {
      id: siblingBondId(
        "Tesouro RendA+ Aposentadoria Extra 2064",
        "2064-12-15",
      ),
      type: "Tesouro RendA+ Aposentadoria Extra 2064",
      maturityDate: "2064-12-15",
      baseDate: "2025-12-02",
      taxaCompra: 6.68,
      puCompra: 216.75,
      puBase: 215.05,
    },
    {
      id: siblingBondId("Tesouro Educa+ 2030", "2030-12-15"),
      type: "Tesouro Educa+ 2030",
      maturityDate: "2030-12-15",
      baseDate: "2025-12-02",
      taxaCompra: 6.52,
      puCompra: 3125.4,
      puBase: 3116.25,
    },
    {
      id: siblingBondId("Tesouro Pré-fixado 2029", "2029-01-01"),
      type: "Tesouro Pré-fixado 2029",
      maturityDate: "2029-01-01",
      baseDate: "2025-12-02",
      taxaCompra: 13.15,
      puCompra: 694.85,
      puBase: 692.45,
    },
  ],
} as const;

/**
 * Expected sibling `/quotes?type=venda&title=IGPM+&limit=50&page=1` response for DAY2.
 * Includes venda-only bond, omits taxaCompra and puCompra.
 */
export const EXPECTED_SIBLING_QUOTES_VENDA_IGPM_DAY2 = {
  meta: {
    page: 1,
    limit: 50,
    total: 1,
    totalPages: 1,
    source: "venda",
    fileDate: "2025-12-02",
  },
  data: [
    {
      id: siblingBondId(
        "Tesouro IGPM+ com Juros Semestrais 2031",
        "2031-04-01",
      ),
      type: "Tesouro IGPM+ com Juros Semestrais 2031",
      maturityDate: "2031-04-01",
      baseDate: "2025-12-02",
      taxaVenda: 6.18,
      puVenda: 5448.6,
      puBase: 5442.1,
    },
  ],
} as const;

/**
 * Expected sibling `/quotes/history?title=Tesouro+IPCA%2B+2035&type=compra&fromDate=2025-12-01&limit=100&page=1`
 * response for DAY2 (sorted by `baseDate:asc` by default).
 */
export const EXPECTED_SIBLING_HISTORY_IPCA_PLUS_DAY2 = {
  meta: {
    page: 1,
    limit: 100,
    total: 2,
    totalPages: 1,
    source: "compra",
    fileDate: "2025-12-02",
  },
  data: [
    {
      id: siblingBondId("Tesouro IPCA+ 2035", "2035-05-15"),
      type: "Tesouro IPCA+ 2035",
      maturityDate: "2035-05-15",
      baseDate: "2025-12-01",
      taxaCompra: 6.5,
      puCompra: 2405.1,
      puBase: 2392.55,
    },
    {
      id: siblingBondId("Tesouro IPCA+ 2035", "2035-05-15"),
      type: "Tesouro IPCA+ 2035",
      maturityDate: "2035-05-15",
      baseDate: "2025-12-02",
      taxaCompra: 6.4,
      puCompra: 2425.9,
      puBase: 2413.2,
    },
  ],
} as const;
