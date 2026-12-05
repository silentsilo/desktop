import { describe, expect, it, vi } from "vitest";
import { savedWithKey } from "./entrySave";

const held = "Confirm with your key first, then save it again.\u001ferr.entry_save_needs_key";

describe("saving a protected entry after its key check ran out", () => {
  it("asks for the key once and saves again", async () => {
    const write = vi.fn().mockRejectedValueOnce(held).mockResolvedValueOnce("saved");
    const confirm = vi.fn().mockResolvedValue([]);
    await expect(savedWithKey(write, confirm)).resolves.toBe("saved");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("does not save when the key is not given", async () => {
    const write = vi.fn().mockRejectedValue(held);
    const confirm = vi.fn().mockRejectedValue("cancelled");
    await expect(savedWithKey(write, confirm)).rejects.toBe("cancelled");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("leaves any other failure alone", async () => {
    const write = vi.fn().mockRejectedValue("disk full");
    const confirm = vi.fn();
    await expect(savedWithKey(write, confirm)).rejects.toBe("disk full");
    expect(confirm).not.toHaveBeenCalled();
  });
});
