import { searchSymbols } from "@/integrations/yahoo";
import { NextResponse } from "next/server";

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("q")?.trim();
  if (!query) return NextResponse.json([]);

  try {
    return NextResponse.json(await searchSymbols(query));
  } catch (error) {
    console.error("[GET /api/symbols/search] Error:", error);
    return NextResponse.json([], { status: 502 });
  }
}
