import { describe, expect, it } from "vitest";
import { mergePaths, withoutPaths } from "./shellQueue";

describe("the Explorer upload queue", () => {
  it("keeps every file of a multi-select, which Explorer hands over one process at a time", () => {
    let held: string[] | null = null;
    for (const one of [["C:/a.txt"], ["C:/b.txt"], ["C:/c.txt"], ["C:/a.txt"]]) {
      held = mergePaths(held, one);
    }
    expect(held).toEqual(["C:/a.txt", "C:/b.txt", "C:/c.txt"]);
  });

  it("keeps a file that arrived while an upload ran", () => {
    const batch = ["C:/a.txt"];
    const held = mergePaths(batch, ["C:/late.txt"]);
    expect(withoutPaths(held, batch)).toEqual(["C:/late.txt"]);
    expect(withoutPaths(batch, batch)).toBeNull();
  });
});
