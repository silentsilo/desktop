import { describe, expect, it } from "vitest";
import { baseName, pathsToImport, skippedNames } from "./importClash";

describe("the import name question", () => {
  it("reads the name off either separator", () => {
    expect(baseName("C:\\Users\\a\\report.pdf")).toBe("report.pdf");
    expect(baseName("/home/a/report.pdf")).toBe("report.pdf");
    expect(baseName("report.pdf")).toBe("report.pdf");
  });

  it("leaves out only the skipped files", () => {
    const paths = ["C:\\in\\a.txt", "C:\\in\\b.txt", "C:\\in\\photos", "/x/c.txt"];
    expect(pathsToImport(paths, [])).toEqual(paths);
    expect(pathsToImport(paths, ["b.txt", "c.txt"])).toEqual(["C:\\in\\a.txt", "C:\\in\\photos"]);
  });

  it("skips what is left unticked", () => {
    expect(skippedNames(["a", "b", "c"], new Set(["a", "c"]))).toEqual(["b"]);
    expect(skippedNames(["a", "b"], new Set(["a", "b"]))).toEqual([]);
  });
});
