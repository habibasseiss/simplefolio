import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { setWithholdingRefundableAction } from "@/actions/tax.actions";
import { RefundableCheckbox } from "../refundable-checkbox";

vi.mock("@/actions/tax.actions", () => ({
  setWithholdingRefundableAction: vi.fn(),
}));
vi.mock("sonner");

beforeEach(() => {
  vi.resetAllMocks();
});

it("saves the opposite of the current choice", async () => {
  render(<RefundableCheckbox symbol="SGOV" isRefundable />);
  fireEvent.click(screen.getByRole("checkbox", { name: /SGOV/ }));

  await waitFor(() =>
    expect(setWithholdingRefundableAction).toHaveBeenCalledWith("SGOV", false),
  );
});

it("reports a failure and keeps the stored choice", async () => {
  vi.mocked(setWithholdingRefundableAction).mockRejectedValue(new Error("x"));
  render(<RefundableCheckbox symbol="SGOV" isRefundable={false} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /SGOV/ }));

  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  await waitFor(() =>
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe(
      "false",
    ),
  );
});
