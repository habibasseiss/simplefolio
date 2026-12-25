# Brazilian Income Tax: Foreign Stock Investments
## A Compliance Guide for Brazilian Residents — Updated for Lei nº 14.754/2023

---

## Overview

This document provides implementation-ready instructions for Brazilian individual taxpayers (*pessoas físicas*) to report income tax on direct foreign stock and ETF investments. All rules reflect **Lei nº 14.754/2023** (effective January 1, 2024), which fundamentally changed the taxation of foreign investments, and the **Instrução Normativa RFB nº 2.180/2024**, which regulated its application.

> ⚠️ **Important:** The pre-2024 regime required monthly capital gains calculation via GCAP/DARF. Under Lei 14.754/2023, foreign investment income is now subject to **annual taxation** declared in the *Declaração de Ajuste Anual* (DAA). The GCAP tool and monthly DARF flow are **no longer applicable** to foreign stocks and ETFs classified as *aplicações financeiras no exterior*.

---

## 1. Asset Summary — "Bens e Direitos"

Maintain a year-end position per asset to populate the **Bens e Direitos** section of the DAA.

### Data Per Asset

- `quantity_current`
- `total_cost_brl` (cost basis of remaining units)

### Rules

1. **Convert each purchase to BRL**
   - Use the **PTAX selling rate** (*cotação de venda*) published by the Banco Central do Brasil on the transaction date
   - If no rate exists for that date (weekend/holiday), use the last prior business day's rate

2. **Keep the historical cost of assets bought before 2024**
   - This applies to money originally earned in Brazil, without the 2024 revaluation option (Abex)

3. **Store cost at transaction time (immutable)**
   - Do not recompute later using updated exchange rates

4. **Accumulate cost basis**

   ```
   total_cost_brl = sum(all purchase BRL amounts)
   total_quantity = sum(all purchased quantities)
   ```

5. **Handle partial sales (average cost method)**

   ```
   avg_cost       = total_cost_brl / total_quantity
   cost_sold      = quantity_sold × avg_cost
   remaining_cost = total_cost_brl - cost_sold
   remaining_qty  = total_quantity - quantity_sold
   ```

6. **Do NOT mark to market**
   - Ignore current market value
   - Use historical cost only

### Output Per Asset (for December 31)

- Quantity held
- Total cost in BRL (remaining position)
- Prior year value (for comparison)

---

## 2. Capital Gains on Sales

All gains and losses from sales of foreign stocks are classified as **rendimentos de aplicações financeiras no exterior** under Lei 14.754/2023 and are taxed annually at a flat **15%** rate, declared in the DAA.

### Step 1: Convert Sale Proceeds to BRL

```
sale_value_brl = sale_amount_usd × PTAX_selling_rate (settlement date)
```

> Use the **PTAX selling rate** (*cotação de venda*) for both the sale and the original acquisition cost (Lei 14.754/2023, art. 15; IN RFB 2.180/2024, art. 57) [1, 2, 3, 4]. Up to 2023, sales used the buying rate [7]. A Finance Ministry Q&A says buying rate for the cost [5], but the law and the later guidance prevail.
>
> **Settlement date:** a sale is converted at the rate of the day it **settles** and is income of that year, because income is taxed when received (IN RFB 2.180/2024, art. 10) [2]. Purchases use the transaction date.
>
> An accountant confirmed this reading for US ETFs in cash accounts, with high confidence for the rate. Some ambiguity remains, since Receita has not addressed foreign ETFs: the Finance Ministry mentions the settlement date for proceeds [5, Q21], while for Brazilian exchanges Receita uses the trade date and defers the tax to settlement [3, Q745].
>
> The app estimates the settlement date. US trades settle one business day later (two before 28 May 2024), skipping exchange and bank holidays, since trades do not settle on Columbus Day and Veterans Day [15]. Other markets are counted as two days with only their most common holidays, so the rate can be off by a day. Review this when European markets move to one day, planned for October 2027.

For a sale of December 31 that settles on January 4:

| Item | Treatment |
|------|-----------|
| Shares on December 31 | Include the sold shares, at historical cost in BRL |
| Cash on December 31 | Exclude the proceeds (the app does not track cash) |
| Shares after January 4 | Remove the sold shares |
| Gain | Income of the new year, at the PTAX rate of January 4 |

The accountant's confidence in keeping the shares in *Bens e Direitos* is moderate.

### Step 2: Determine Cost Basis

Use the proportional cost from historical BRL cost basis via the **average cost method** (as described in Section 1).

### Step 3: Calculate Gain or Loss

```
gain_brl = sale_value_brl - cost_basis_brl
```

### Step 4: Annual Aggregation

- Aggregate all sales across the full calendar year (January–December)
- Offset losses against any income from foreign investments of the same year: gains, dividends and interest (Lei 14.754/2023, arts. 3 and 9) [1, 3 Q476]
- **Unused losses carry forward** to later years, without a time limit or inflation adjustment, and can be used only once (Lei 14.754/2023, art. 9; IN RFB 2.180/2024, art. 11) [1, 2, 3 Q476]
- Carry forward losses from 2024 on. The law does not mention older losses of direct holders, so they are not used [14]

### Step 5: Tax Rate

- Apply a **flat 15% rate** on the net annual income of all foreign investments, after the credit in section 3 and earlier losses
- There is **no exemption threshold** for foreign assets (the R$35,000/month exemption applies only to Brazilian domestic stock sales) [8]

### Step 6: Declaration and Payment

- Declare gains in the **annual DAA** (Declaração de Ajuste Anual)
- Tax is paid **once per year** alongside the annual income tax return
- No monthly DARF or GCAP filing is required for foreign stocks under the current regime

### Notes

- Tax is triggered only upon **realization** (sale); simply holding an asset while the exchange rate fluctuates is not a taxable event
- The gain calculation in BRL automatically incorporates exchange rate variation — no separate FX gain calculation is needed
- All values must be expressed in BRL

---

## 3. Dividends Received

### Step 1: Store Full Event Data

For each dividend payment, record:

- `gross_dividend_usd` — amount before any withholding
- `withheld_tax_usd` — tax retained at source (e.g., 30% US withholding for non-residents without a tax treaty)
- `net_dividend_usd` — amount actually received

### Step 2: Convert to BRL

Use the **PTAX selling rate** (*cotação de venda*) for the dividend and the **PTAX buying rate** (*cotação de compra*) for the tax withheld, both on the **payment date** (Lei 14.754/2023, arts. 4 § 2 and 15) [1, 2].

> Imported dividends carry the ex-date, not the payment date. The report counts them on the recorded date and points out those of December.

```
gross_dividend_brl = gross_dividend_usd × PTAX_selling_rate
withheld_tax_brl   = withheld_tax_usd   × PTAX_buying_rate
net_dividend_brl   = gross_dividend_brl - withheld_tax_brl
```

### Step 3: Aggregate Totals (Recommended by Country)

- `total_gross_dividends_brl`
- `total_foreign_tax_paid_brl`
- `total_net_received_brl`

### Step 4: Tax Treatment in Brazil

- Dividends from foreign stocks are classified as **rendimentos de aplicações financeiras no exterior**
- Tax is calculated on the **gross dividend** (before foreign withholding)
- The applicable Brazilian rate is a **flat 15%**
- Declaration is made annually in the DAA, in the *Aplicação Financeira* section of each asset in *Bens e Direitos*, together with its gains or losses
- Foreign withholding tax is declared there as *Imposto pago no exterior* and used as a **foreign tax credit**

### Step 5: Foreign Tax Credit and Limitation

```
# For each asset and year
income  = gross_dividends_brl + gains_brl - losses_brl
if income <= 0:
    result = income                        # the foreign tax is lost
else:
    credit = min(creditable_foreign_tax_brl, income × 15%)
    result = income - credit / 15%

# For the year
balance        = sum(result of every asset) - unused_losses_of_earlier_years
tax_owed       = max(balance, 0) × 15%
unused_losses  = max(-balance, 0)          # carried to the next year
```

This is how Receita's IRPF 2026 program calculates it [6]; Nomad's guide shows a worked example of the program's statement [13, p. 20]. The law does not set the order of credits and losses.

- The credit of one asset cannot be used for another (IN RFB 2.180/2024, art. 12 § 2) [2]
- Tax withheld by the US is creditable by reciprocity, except state and municipal taxes [3, Q142]
- A dividend's excess credit may cover a gain on the **same asset in the same year**. The law does not say so expressly, but an accountant confirmed this reading, based on IN RFB 2.180/2024, art. 12, and on how the program works [2, 6]
- **Tax that can be refunded abroad gives no credit** (Lei 14.754/2023, art. 4 § 3) [1]. US interest-related dividends, such as those of Treasury bill ETFs, are exempt from the 30% withholding [10, 11, 12], so tax withheld from them is probably refundable. Mark these assets on the Reports page

- Excess foreign tax is **not refundable** and **cannot be carried forward**
- If the foreign withholding rate equals or exceeds 15% (e.g., the standard 30% US withholding for non-residents without a tax treaty), the Brazilian tax liability on that dividend income is **fully offset** — no additional tax is owed to Brazil, unless the tax is refundable abroad
- Even when no additional tax is owed, the dividend **must still be declared** in the DAA

#### Practical Example (US Stocks, No Tax Treaty)

| Item | Per $100 Gross Dividend |
|------|------------------------|
| Gross dividend | $100.00 |
| US withholding (30%) | − $30.00 |
| Net received | $70.00 |
| Brazilian tax due (15% of $100) | $15.00 |
| Foreign tax credit (capped at $15) | − $15.00 |
| **Extra tax owed to Brazil** | **$0.00** |
| **Total effective tax rate** | **30% (all to the US)** |

### Output

- Total gross dividends (BRL)
- Total foreign tax paid (BRL)
- Total net tax owed to Brazil (BRL)

---

## 4. General Rules

### Exchange Rate

| Transaction Type | PTAX Rate to Use |
|-----------------|-----------------|
| Purchase of asset (cost basis) | **PTAX selling rate** (*cotação de venda*) |
| Sale of asset (proceeds) | **PTAX selling rate** (*cotação de venda*) of the settlement date |
| Dividend received (gross) | **PTAX selling rate** (*cotação de venda*) |
| Tax withheld abroad | **PTAX buying rate** (*cotação de compra*) |

- Source: Banco Central do Brasil — [https://www.bcb.gov.br](https://www.bcb.gov.br)
- If the rate for a given date is unavailable (weekend/holiday), use the last prior business day's rate
- Store the exchange rate per transaction at the time of recording — **do not recalculate later**
- All final values must be expressed in **BRL**

### Audit Trail

Maintain a full transaction log including:
- Date
- Asset identifier
- Quantity
- USD (or foreign currency) value
- PTAX rate used
- BRL equivalent

---

## 5. System Design Requirements

- Store transactions with **immutable FX rates** recorded at time of execution
- Maintain a separate PTAX history table (optional but strongly recommended)
- Support:
  - Average cost calculation per asset
  - Annual gain/loss aggregation
  - Dividend gross/net/tax tracking
  - Foreign tax credit calculation per asset and year
  - Losses carried forward from earlier years

- Provide outputs directly mappable to DAA sections:
  - **Bens e Direitos** — asset positions at cost
  - **Bens e Direitos, *Aplicação Financeira*** — yearly income or loss and foreign tax of each asset

---

## 6. Legal References

| Rule | Instrument |
|------|-----------|
| Annual taxation of foreign investments | Lei nº 14.754/2023 |
| Regulatory guidance on foreign assets | Instrução Normativa RFB nº 2.180/2024 |
| Foreign tax credit rules | Lei nº 14.754/2023, Art. 4º; IN RFB nº 2.180/2024, Art. 12 |
| Loss offsetting | Lei nº 14.754/2023, Art. 9º; IN RFB nº 2.180/2024, Art. 11 |
| Exchange rate | Lei nº 14.754/2023, Art. 15; IN RFB nº 2.180/2024, Art. 57 |
| PTAX rate source | Banco Central do Brasil |

---

## 7. Sources

Numbers in brackets in this document refer to this list. Q is a question number. Collected on 2026-12-25.

### Law and official guidance

1. [Lei nº 14.754/2023](https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2023/lei/l14754.htm), Planalto. Arts. 2 to 4 (income, 15% rate, foreign tax credit), 9 (losses) and 15 (exchange rate).
2. [IN RFB nº 2.180/2024](https://www.normaslegais.com.br/legislacao/instrucao-normativa-rfb-2180-2024.htm), unofficial copy. Arts. 10 (cash basis), 11 (losses), 12 (credit) and 57 (exchange rate). The official page could not be read, so later amendments cannot be ruled out.
3. [Perguntas e Respostas IRPF 2026](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/publicacoes/perguntas-e-respostas/dirpf/p-r-irpf-2026-v1-00-2026-04-23.pdf), Receita Federal. Q142 (US tax, p. 84), Q171 (exchange rate, p. 95), Q474 (how to declare, pp. 222-223), Q476 (losses, p. 225) and Q745 (trade date on Brazilian exchanges, p. 339).
4. Help file of the IRPF 2026 program, p. 222, inside the [program download](https://downloadirpf.receita.fazenda.gov.br/irpf/2026/irpf/arquivos/IRPF2026-1.5.zip), Receita Federal. Selling rate for purchases, income and sales.
5. [Perguntas e Respostas on offshore taxation](https://www.gov.br/fazenda/pt-br/acesso-a-informacao/perguntas-frequentes/tributacao-offshore/perguntas-e-respostas-offshores-in-rfb-2-180-22-05-24.pdf), Finance Ministry, 22 May 2024. Q21 disagrees with the law on the rate for the cost.
6. [IRPF 2026 program, version 1.5](https://downloadirpf.receita.fazenda.gov.br/irpf/2026/irpf/arquivos/IRPF2026-1.5.zip), Receita Federal. Order of credits and losses, read from its decompiled code. It shows how the program behaves and is not a legal source.
7. [IN SRF nº 118/2000](https://www.legisweb.com.br/legislacao/?id=74857), unofficial copy, revoked by IN RFB 2.180/2024. Rates used up to 2023.
8. [Solução de Consulta Cosit nº 130/2026](https://rotadajurisprudencia.com.br/wp-content/uploads/2026/08/SC-Cosit-ny-130-2026.pdf), unofficial copy. No R$35,000 monthly exemption for foreign assets from 2024.
9. [Ato Declaratório CN nº 67/2025](http://www.planalto.gov.br/ccivil_03/_ato2023-2026/2025/congresso/adc-67-mpv1.303.htm), Planalto. MP 1.303/2025, with a 17.5% rate and a five-year limit on losses, lapsed on 8 October 2025 and does not apply.

### US withholding tax

10. [Publication 519](https://www.irs.gov/pub/irs-pdf/p519.pdf), IRS. No 30% tax on interest-related dividends from US funds.
11. [Publication 515 (2026)](https://www.irs.gov/pub/irs-prior/p515--2026.pdf), IRS. The same rule, for withholding agents.
12. [2025 qualified interest income](https://www.ishares.com/us/literature/tax-information/2025-ishares-qualified-interest-income-summary-stamped.pdf), iShares. Exempt share of each fund's distributions.

### US settlement

15. [Holiday schedule](https://www.finra.org/rules-guidance/key-topics/margin-accounts/margin-extension-holiday-schedule), FINRA. No settlement on Columbus Day and Veterans Day, although exchanges open.

### Secondary sources

13. [Income tax guide 2026](https://resources.benomad.us/taxes/2026/nomad-guia-ir-exterior.pdf), Nomad. Uses the buying rate for the cost, unlike this document.
14. [Losses on investments abroad](https://exame.com/invest/minhas-financas/prejuizos-com-investimentos-no-exterior-podem-fazer-o-contribuinte-pagar-menos-ir/), Exame. Only losses from 2024 on.

### Not covered by the report

- **Assets bought before 2024 with income earned abroad:** whether the exchange gain up to 2023 is taxed is disputed. [Barbieri](https://www.barbieriadvogados.com/variacao-cambial-lei-14754/) says yes, [Levy & Salomão](https://www.levysalomao.com.br/publicacoes/boletim/a-polemica-tributacao-da-variacao-cambial-sobre-investimentos-no-exterior) says no.
- **Minimum tax on yearly income above R$600,000**, from 2026: [Lei nº 15.270/2025](https://www.planalto.gov.br/ccivil_03/_ato2023-2026/2025/lei/L15270.htm). [Migalhas](https://www.migalhas.com.br/depeso/464966/com-irpfm-alta-renda-pode-pagar-duas-vezes-por-rendimento-no-exterior) discusses its effect on foreign income.

---

*This document reflects the rules in force as of 2024–2026. Brazilian tax law is subject to change; consult a qualified tax advisor for individual guidance.*
