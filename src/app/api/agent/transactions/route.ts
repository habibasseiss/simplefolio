import { NextResponse } from "next/server";
import { getCurrentUserId } from "@/data/user";
import { parseAgentQuery, transactionsQuerySchema } from "@/lib/agent-query";
import { getAgentTransactions } from "@/services/agent";

export async function GET(request: Request) {
  const query = parseAgentQuery(
    transactionsQuerySchema,
    new URL(request.url).searchParams,
  );
  if ("error" in query) return NextResponse.json(query, { status: 400 });

  const result = await getAgentTransactions(getCurrentUserId(), query.data);
  if (!result) {
    const error = `Unknown account: ${query.data.account}`;
    return NextResponse.json({ error }, { status: 400 });
  }
  return NextResponse.json(result);
}
