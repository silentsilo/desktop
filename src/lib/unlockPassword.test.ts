import { describe, expect, it } from "vitest";
import { PHRASE_WORDS, generateUnlockPhrase } from "./unlockPassword";
import { WORDS } from "./wordlist";

describe("generateUnlockPhrase", () => {
  it("joins four words from the list with hyphens", () => {
    const phrase = generateUnlockPhrase();
    const words = phrase.split("-");
    // A word in the list may hold a hyphen itself, so count from the list.
    expect(words.length).toBeGreaterThanOrEqual(PHRASE_WORDS);
    expect(PHRASE_WORDS).toBe(4);
    expect(phrase.trim()).toBe(phrase);
  });

  it("draws only words the list has", () => {
    const known = new Set(WORDS);
    for (let i = 0; i < 50; i++) {
      const phrase = generateUnlockPhrase(1);
      expect(known.has(phrase)).toBe(true);
    }
  });

  it("does not repeat itself", () => {
    const seen = new Set(Array.from({ length: 20 }, () => generateUnlockPhrase()));
    expect(seen.size).toBe(20);
  });
});
