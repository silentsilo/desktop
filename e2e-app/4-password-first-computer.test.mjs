// A silo that opens with an unlock password and no key: made with the
// password, its recovery code written down (there is no skipping it), backed
// up to a folder of its own, locked, refused a wrong password and opened with
// the right one. Leaves the storage and the password for the next computer.

import { after, before, test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { By, until } from "selenium-webdriver";

import { answerNextDialog, button, click, launch, sees, snapshot, type } from "./app.mjs";

const shared = process.env.SILENTSILO_E2E_SHARED;
const PASSWORD = "lantern-gravel-oxidize-tuba";
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

test("a silo made with a password opens with it, and not with a wrong one", async () => {
  await sees(driver, "New silo");
  await click(driver, "Create silo");
  await sees(driver, "Set up unlocking");
  await click(driver, "Use a password");
  await sees(driver, "Choose an unlock password");

  // Too easy: refused before anything is sent.
  await type(driver, 'input[aria-label="New unlock password"]', "123456");
  await sees(driver, "Too easy to guess.");
  const field = await driver.findElement(By.css('input[aria-label="New unlock password"]'));
  await field.clear();
  await field.sendKeys(PASSWORD);
  await type(driver, 'input[aria-label="Type it again"]', PASSWORD);
  await sees(driver, "Strong by the estimate.");
  await click(driver, "Use this password");

  // The code cannot be skipped on a silo that opens with a password.
  await sees(driver, "the recovery code is not optional");
  // The password was typed a moment ago, so the code is not asked for it.
  await click(driver, "Create a recovery code");
  const shown = await driver.wait(until.elementLocated(By.css(".recovery-groups")), 60_000);
  const code = (await shown.getText()).trim().split(/\s+/).join("-");
  writeFileSync(join(shared, "password-code.txt"), code);
  writeFileSync(join(shared, "password.txt"), PASSWORD);
  await click(driver, "I've written it down");

  await sees(driver, "Backup storage");
  await click(driver, "Set up backup storage");
  await click(driver, "Drive or NAS folder");
  const storage = join(shared, "password-storage");
  mkdirSync(storage);
  await answerNextDialog(driver, storage);
  await click(driver, "Browse");
  await click(driver, "Add this destination");
  await sees(driver, "Sync now");

  await click(driver, "Files");
  const source = join(process.env.SILENTSILO_E2E_DIR, "passport scan.pdf");
  writeFileSync(source, "not really a pdf either");
  await answerNextDialog(driver, [source]);
  await click(driver, "Add");
  await click(driver, "Add files");
  await sees(driver, "passport scan.pdf");

  await click(driver, "Settings");
  await click(driver, "Backup");
  await click(driver, "Sync now");
  await click(driver, "Unlocking");
  await sees(driver, "It opens this silo on every device.");

  await click(driver, "Lock silo");
  await sees(driver, "Type your unlock password");
  await type(driver, 'input[aria-label="Unlock password"]', "wrong-horse-battery-staple");
  await click(driver, "Unlock");
  await sees(driver, "That password does not open this silo.");
  const unlock = await driver.findElement(By.css('input[aria-label="Unlock password"]'));
  await unlock.clear();
  await unlock.sendKeys(PASSWORD);
  await (await button(driver, "Unlock")).click();
  await click(driver, "Files");
  await sees(driver, "passport scan.pdf");
});
