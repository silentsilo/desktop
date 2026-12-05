import { describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async () => "data:image/png;base64,AA==");
vi.mock("@tauri-apps/api/core", () => ({ invoke: () => invoke() }));

import { ask, forgetFavicons, heldIcons } from "./useFavicons";

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the icons of a silo's sites", () => {
  it("are forgotten when the silo goes, and asked for again after", async () => {
    ask("bank.example");
    await settled();
    expect(heldIcons().get("bank.example")).toBe("data:image/png;base64,AA==");
    ask("bank.example");
    expect(invoke).toHaveBeenCalledTimes(1);

    forgetFavicons();
    expect(heldIcons().size).toBe(0);

    ask("bank.example");
    await settled();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
