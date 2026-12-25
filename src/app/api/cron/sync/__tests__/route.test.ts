import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncAll, type SyncReport } from "@/services/sync";
import { POST } from "../route";

vi.mock("@/services/sync", () => ({ syncAll: vi.fn() }));

const report: SyncReport = {
  dividends: { inserted: 0, skipped: 0, errors: [] },
  prices: { synced: 0, errors: [] },
  ptaxSync: { synced: 0, skipped: 0, errors: [] },
  ptaxBackfill: { error: "Error: boom" },
};

function post(authorization?: string) {
  return POST(
    new NextRequest("http://localhost/api/cron/sync", {
      method: "POST",
      headers: authorization ? { authorization } : {},
    }),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.mocked(syncAll).mockResolvedValue(report);
});

describe("POST /api/cron/sync", () => {
  it("returns the report for the right secret", async () => {
    const response = await post("Bearer s3cret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(report);
  });

  it.each([undefined, "Bearer wrong", "s3cret", "Bearer s3cret2"])(
    "rejects %s",
    async (header) => {
      expect((await post(header)).status).toBe(401);
      expect(syncAll).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, ""])(
    "rejects every request when CRON_SECRET is %j",
    async (secret) => {
      vi.stubEnv("CRON_SECRET", secret);
      for (const header of ["Bearer undefined", "Bearer null", "Bearer "]) {
        expect((await post(header)).status).toBe(401);
      }
      expect(syncAll).not.toHaveBeenCalled();
    },
  );
});
