import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentTransactions } from "@/services/agent";
import { GET as getTransactions } from "../transactions/route";

vi.mock("@/services/agent");

const request = (path: string) =>
  new Request(`http://localhost/api/agent/${path}`);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GET /api/agent/transactions", () => {
  it("returns the filtered transactions", async () => {
    const body = { transactions: [] };
    vi.mocked(getAgentTransactions).mockResolvedValue(body);

    const response = await getTransactions(request("transactions?symbol=vt"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(getAgentTransactions).toHaveBeenCalledWith("default", {
      symbol: "VT",
    });
  });

  it("rejects an unknown filter", async () => {
    const response = await getTransactions(request("transactions?types=BUY"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(getAgentTransactions).not.toHaveBeenCalled();
  });

  it("rejects an unknown account", async () => {
    vi.mocked(getAgentTransactions).mockResolvedValue(null);

    const response = await getTransactions(
      request("transactions?account=nope"),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown account: nope" });
  });
});
