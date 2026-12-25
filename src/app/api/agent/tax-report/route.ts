import { NextResponse } from "next/server";
import { getCurrentUserId } from "@/data/user";
import { parseAgentQuery, taxReportQuerySchema } from "@/lib/agent-query";
import { getAgentTaxReport } from "@/services/agent";

export async function GET(request: Request) {
  const query = parseAgentQuery(
    taxReportQuerySchema,
    new URL(request.url).searchParams,
  );
  if ("error" in query) return NextResponse.json(query, { status: 400 });

  return NextResponse.json(
    await getAgentTaxReport(getCurrentUserId(), query.data),
  );
}
