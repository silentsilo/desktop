import { test as base, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";

/**
 * Every spec imports `test` from here, not from @playwright/test: it records
 * each command the mock backend answers during the test into the test's
 * output folder, for `scripts/coverage-map.mjs`.
 */
export const test = base.extend<{ recordCalls: void }>({
  recordCalls: [
    async ({ page }, use, testInfo) => {
      const calls: string[] = [];
      await page.addInitScript(() => {
        (window as { __SILENTSILO_RECORD_CALLS__?: boolean }).__SILENTSILO_RECORD_CALLS__ = true;
      });
      page.on("console", (message) => {
        const text = message.text();
        if (text.startsWith("[mock-call] ")) calls.push(text.slice(12));
      });
      await use();
      writeFileSync(testInfo.outputPath("calls.txt"), calls.join("\n"));
    },
    { auto: true },
  ],
});

export { expect };
