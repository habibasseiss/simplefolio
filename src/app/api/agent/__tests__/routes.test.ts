import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentPortfolio,
  type AgentTaxReport,
  getAgentPortfolio,
  getAgentTaxReport,
  getAgentTransactions,
} from "@/services/agent";
import { GET as getPortfolio } from "../portfolio/route";
import { GET as getTaxReport } from "../tax-report/route";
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

describe("GET /api/agent/portfolio", () => {
  it("returns the overview", async () => {
    const body = { currency: "USD" } as AgentPortfolio;
    vi.mocked(getAgentPortfolio).mockResolvedValue(body);

    const response = await getPortfolio(request("portfolio?account=a"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(getAgentPortfolio).toHaveBeenCalledWith("default", { account: "a" });
  });

  it("rejects an unknown currency", async () => {
    const response = await getPortfolio(request("portfolio?currency=XYZ"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(getAgentPortfolio).not.toHaveBeenCalled();
  });

  it("rejects an unknown account", async () => {
    vi.mocked(getAgentPortfolio).mockResolvedValue(null);

    const response = await getPortfolio(request("portfolio?account=nope"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown account: nope" });
  });
});

describe("GET /api/agent/tax-report", () => {
  it("returns the report of the requested year", async () => {
    const body = { baseYear: 2024 } as AgentTaxReport;
    vi.mocked(getAgentTaxReport).mockResolvedValue(body);

    const response = await getTaxReport(request("tax-report?year=2024"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
    expect(getAgentTaxReport).toHaveBeenCalledWith("default", { year: 2024 });
  });

  it("rejects an invalid year instead of choosing another", async () => {
    const response = await getTaxReport(request("tax-report?year=last"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(getAgentTaxReport).not.toHaveBeenCalled();
  });
});
