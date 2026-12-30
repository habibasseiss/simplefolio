import { NextResponse } from "next/server";
import { fetchTesouroBonds } from "@/integrations/tesouro/client";

/**
 * GET /api/tesouro/bonds
 *
 * Returns a list of currently available Tesouro Direto bond quotes.
 * Used by the TesouroBondCombobox for autocomplete / pre-population of the
 * unit price field.
 *
 * Query parameters:
 *   q      — optional title filter (case-insensitive partial match)
 *   type   — "compra" | "venda" (default: "compra")
 *
 * Freshness headers:
 *   X-Tesouro-Status       — "current" | "stale" | "unavailable"
 *   X-Tesouro-Latest-Date  — latest source quote date (YYYY-MM-DD)
 *   X-Tesouro-Stale-Reason — explanation when X-Tesouro-Status is "stale"
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const q = searchParams.get("q")?.trim();
  const type = searchParams.get("type") === "venda" ? "venda" : "compra";

  try {
    const { data: bonds, meta } = await fetchTesouroBonds({
      title: q || undefined,
      type,
      limit: 50,
    });

    // Preserve simplified array shape for the UI
    const result = bonds.map((b) => ({
      id: b.id,
      title: b.type,
      maturityDate: b.maturityDate,
      baseDate: b.baseDate,
      puCompra: b.puCompra,
      taxaCompra: b.taxaCompra,
    }));

    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "X-Tesouro-Status": meta.status ?? (meta.stale ? "stale" : "current"),
      "X-Tesouro-Latest-Date": meta.fileDate,
    };
    if (meta.stale && meta.staleReason) {
      headers["X-Tesouro-Stale-Reason"] = meta.staleReason;
    }

    return NextResponse.json(result, { headers });
  } catch (err) {
    console.error("[GET /api/tesouro/bonds] Error:", err);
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
}
