// The second computer for the password silo: nothing on it, no key. It
// finds the silo, sets it up with the password the first one chose, shows
// the file, and opens with the password after a lock.

import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { answerNextDialog, click, launch, sees, snapshot, type } from "./app.mjs";

const shared = process.env.SILENTSILO_E2E_SHARED;
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

test("a second computer joins with the unlock password and opens with it", async () => {
  const password = readFileSync(join(shared, "password.txt"), "utf8");
  await sees(driver, "New silo");
  await click(driver, "Set up from backup storage");
  await click(driver, "Drive or NAS folder");
  await answerNextDialog(driver, join(shared, "password-storage"));
  await click(driver, "Browse");
  await click(driver, "See what is there");
  // No key on it: the screen opens on the password straight away.
  await sees(driver, "Found a silo that opens with its unlock password.");
  await type(driver, 'input[aria-label="Unlock password"]', password);
  await click(driver, "Set up on this computer");
  await sees(driver, "passport scan.pdf");

  await click(driver, "Lock silo");
  await sees(driver, "Type your unlock password");
  await type(driver, 'input[aria-label="Unlock password"]', password);
  await click(driver, "Unlock");
  await click(driver, "Files");
  await sees(driver, "passport scan.pdf");
});
