import { findTransactions } from "@/data/transactions";
import { getCurrentUserId } from "@/data/user";
import { serializeTransactions } from "@/domain/transaction/csv";

export async function GET() {
  const transactions = await findTransactions(getCurrentUserId());

  return new Response(serializeTransactions(transactions), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="transactions.csv"',
    },
  });
}
