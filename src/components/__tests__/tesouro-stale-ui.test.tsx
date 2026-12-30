import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { syncBondPricesAction } from "@/actions/sync.actions";
import { SyncTesouroButton } from "../sync-tesouro-button";
import { TesouroBondCombobox } from "../tesouro-bond-combobox";

vi.mock("sonner", () => ({
  toast: {
    loading: vi.fn(() => "toast-1"),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/actions/sync.actions", () => ({
  syncBondPricesAction: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TesouroBondCombobox freshness status", () => {
  it("shows a visible stale warning while keeping prior bonds selectable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify([
            {
              id: "abc",
              title: "Tesouro IPCA+ 2035",
              maturityDate: "2035-05-15",
              baseDate: "2025-11-28",
              puCompra: 2410.35,
              taxaCompra: 6.45,
            },
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Tesouro-Status": "stale",
              "X-Tesouro-Latest-Date": "2025-11-28",
              "X-Tesouro-Stale-Reason":
                "Tesouro Direto data is stale (latest quote date: 2025-11-28; expected at least 2025-12-02).",
            },
          },
        ),
      ),
    );

    render(<TesouroBondCombobox />);

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("stale");
    expect(status.textContent).toContain("2025-11-28");
    expect(await screen.findByText("Tesouro IPCA+ 2035")).toBeInTheDocument();
  });

  it("shows an unavailable alert when /api/tesouro/bonds fails with 502", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "Failed to fetch bond quotes" }), {
          status: 502,
          headers: { "X-Tesouro-Status": "unavailable" },
        }),
      ),
    );

    render(<TesouroBondCombobox />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("unavailable");
  });

  it("does not show stale or error alerts on a genuine empty current response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Tesouro-Status": "current",
            "X-Tesouro-Latest-Date": "2025-12-02",
          },
        }),
      ),
    );

    render(<TesouroBondCombobox />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a visible warning when /api/tesouro/bonds reports partial latest-day coverage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify([
            {
              id: "abc",
              title: "Tesouro Selic 2029",
              maturityDate: "2029-03-01",
              baseDate: "2025-12-02",
              puCompra: 15000.5,
              taxaCompra: 0.1,
            },
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Tesouro-Status": "partial",
              "X-Tesouro-Latest-Date": "2025-12-02",
              "X-Tesouro-Missing-Count": "2",
              "X-Tesouro-Warning":
                "Tesouro Direto release for 2025-12-02 is missing latest quotes for 2 unmatured bonds (Tesouro T18 2029, Tesouro T19 2029).",
            },
          },
        ),
      ),
    );

    render(<TesouroBondCombobox />);

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("missing latest quotes");
    expect(status.textContent).toContain("Tesouro T18 2029");
    expect(await screen.findByText("Tesouro Selic 2029")).toBeInTheDocument();
  });
});

describe("SyncTesouroButton stale visibility", () => {
  it("shows a warning toast instead of a fresh success toast when Tesouro data is stale", async () => {
    vi.mocked(syncBondPricesAction).mockResolvedValue({
      synced: 2,
      errors: [],
      warnings: [
        "Tesouro Direto data is stale (latest quote date: 2025-11-28; expected at least 2025-12-02).",
      ],
    });

    const user = userEvent.setup();
    render(<SyncTesouroButton />);

    await user.click(screen.getByRole("button", { name: "Sync Bond Prices" }));

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(
        "Bond prices synced from stale data",
        expect.objectContaining({
          description: expect.stringContaining("2025-11-28"),
        }),
      );
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows a warning toast when Tesouro release has missing latest-day quotes", async () => {
    vi.mocked(syncBondPricesAction).mockResolvedValue({
      synced: 1,
      errors: [],
      warnings: [
        "Tesouro Direto release for 2025-12-02 is missing latest quotes for 2 unmatured bonds (Tesouro T18 2029, Tesouro T19 2029).",
      ],
    });

    const user = userEvent.setup();
    render(<SyncTesouroButton />);

    await user.click(screen.getByRole("button", { name: "Sync Bond Prices" }));

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(
        "Bond prices synced with warnings",
        expect.objectContaining({
          description: expect.stringContaining("missing latest quotes"),
        }),
      );
    });
    expect(toast.success).not.toHaveBeenCalled();
  });
});
