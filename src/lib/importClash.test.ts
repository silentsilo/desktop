import { describe, expect, it } from "vitest";
import { importClashMessage } from "./importClash";

describe("the import name question", () => {
  it("names up to three files and counts the rest", () => {
    expect(importClashMessage([])).toBe("");
    const one = importClashMessage(["report.pdf"]);
    expect(one).toContain("report.pdf");
    const many = importClashMessage(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    expect(many).toContain("a.txt, b.txt, c.txt");
    expect(many).not.toContain("d.txt");
    expect(many).toContain("2");
  });
});
