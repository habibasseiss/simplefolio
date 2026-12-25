import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserId } from "@/data/user";
import { getCronSecret } from "@/lib/env";
import { syncAll } from "@/services/sync";

export async function POST(request: NextRequest) {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const report = await syncAll(getCurrentUserId());
  console.log("Cron job result:", report);
  return NextResponse.json(report);
}

/** Without a configured secret, nobody is authorized. */
function isAuthorized(header: string | null): boolean {
  const secret = getCronSecret();
  if (!secret || !header) return false;
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

/** `timingSafeEqual` needs inputs of equal length. */
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}
