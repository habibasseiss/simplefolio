import { saveWithholdingRefundable } from "@/data/symbols";
import { revalidatePath } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setWithholdingRefundableAction } from "../tax.actions";

vi.mock("@/data/symbols");
vi.mock("next/cache");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("setWithholdingRefundableAction", () => {
  it("stores the choice and refreshes the report", async () => {
    await setWithholdingRefundableAction("SGOV", true);

    expect(saveWithholdingRefundable).toHaveBeenCalledWith("SGOV", true);
    expect(revalidatePath).toHaveBeenCalledWith("/reports");
  });

  it.each([
    ["", true],
    ["SGOV", "yes"],
  ])("rejects %j, %j", async (symbol, isRefundable) => {
    await expect(
      setWithholdingRefundableAction(symbol, isRefundable as boolean),
    ).rejects.toThrow();
    expect(saveWithholdingRefundable).not.toHaveBeenCalled();
  });
});
