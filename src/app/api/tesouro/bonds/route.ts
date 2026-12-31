import { NextResponse } from "next/server";
import { findTesouroBonds, findTesouroLatestDate } from "@/data/tesouro";
import { getTesouroFreshness } from "@/integrations/tesouro/freshness";

function toAsciiHeaderValue(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function unavailable() {
  return NextResponse.json(
    { error: "Failed to fetch bond quotes" },
    {
      status: 502,
      headers: {
        "Cache-Control": "no-store",
        "X-Tesouro-Status": "unavailable",
      },
    },
  );
}

/**
 * GET /api/tesouro/bonds
 *
 * Returns the bonds on sale, from the quotes the last sync stored. Used by the
 * TesouroBondCombobox for autocomplete and to pre-fill the unit price.
 *
 * Query parameters:
 *   q      — optional title filter (case-insensitive partial match)
 *
 * Freshness headers:
 *   X-Tesouro-Status        — "current" | "stale" | "unavailable"
 *   X-Tesouro-Latest-Date   — latest source quote date (YYYY-MM-DD)
 *   X-Tesouro-Stale-Reason  — explanation when X-Tesouro-Status is "stale"
 *   X-Tesouro-Warning       — the same, for stale quotes
 */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get("q")?.trim();

  try {
    const [bonds, latestDate] = await Promise.all([
      findTesouroBonds({ title: q || undefined }),
      findTesouroLatestDate(),
    ]);
    const freshness = getTesouroFreshness(latestDate);
    if (freshness.status === "unavailable") return unavailable();

    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "X-Tesouro-Status": freshness.status,
      "X-Tesouro-Latest-Date": freshness.latestDate,
    };
    if (freshness.status === "stale") {
      const reason = toAsciiHeaderValue(freshness.reason);
      headers["X-Tesouro-Stale-Reason"] = reason;
      headers["X-Tesouro-Warning"] = reason;
    }

    return NextResponse.json(
      bonds.map((b) => ({
        id: b.id,
        title: b.title,
        maturityDate: b.maturityDate,
        baseDate: b.baseDate,
        puCompra: b.puCompra,
        taxaCompra: b.taxaCompra,
      })),
      { headers },
    );
  } catch (err) {
    console.error("[GET /api/tesouro/bonds] Error:", err);
    return unavailable();
  }
}
