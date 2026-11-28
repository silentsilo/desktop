// A silo made with only a password replaces its encryption key with the
// password typed, then still takes its first key: the change used to leave
// an empty key list that refused every key after it.

import { after, before, test } from "node:test";
import { By, until } from "selenium-webdriver";

import { button, click, launch, sees, snapshot, type } from "./app.mjs";

const PASSWORD = "lantern-gravel-oxidize-tuba";
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

async function unlockWithPassword() {
  await sees(driver, "Type your unlock password");
  const field = await driver.findElement(By.css('input[aria-label="Unlock password"]'));
  await field.clear();
  await field.sendKeys(PASSWORD);
  await (await button(driver, "Unlock")).click();
  await sees(driver, "Settings");
}

test("a password-only silo replaces its key and then takes its first key", async () => {
  await sees(driver, "New silo");
  await click(driver, "Create silo");
  await click(driver, "Use a password");
  await type(driver, 'input[aria-label="New unlock password"]', PASSWORD);
  await type(driver, 'input[aria-label="Type it again"]', PASSWORD);
  await sees(driver, "Strong by the estimate.");
  await click(driver, "Use this password");
  await click(driver, "Create a recovery code");
  await driver.wait(until.elementLocated(By.css(".recovery-groups")), 60_000);
  await click(driver, "I've written it down");
  await click(driver, "Set up later");

  // The encryption key replaced, the password kept by typing it.
  await click(driver, "Settings");
  await click(driver, "Advanced");
  await type(driver, '.rotate-password-item input[aria-label="Unlock password"]', PASSWORD);
  const start = await driver.wait(
    until.elementLocated(
      By.xpath("//button[contains(@class,'btn-danger') and normalize-space(.)='Replace the encryption key']"),
    ),
    20_000,
  );
  await start.click();
  const sure = await driver.wait(until.elementLocated(By.css(".modal-card .btn-danger-solid")), 20_000);
  await sure.click();
  await driver.wait(until.elementLocated(By.css(".modal-card .recovery-groups")), 120_000);
  await click(driver, "I've written it down");

  // Still opens with the password, and still has no key file.
  await unlockWithPassword();
  await click(driver, "Settings");
  await click(driver, "Unlocking");
  await sees(driver, "No key yet: this silo opens with its unlock password.");
  await click(driver, "Add security key");
  // A lasting change on a computer no key opens: the password typed again.
  // Only a silo being made skips it, and this one was unlocked a moment ago.
  await sees(driver, "Confirm with your unlock password");
  await type(driver, '.modal-card input[aria-label="Unlock password"]', PASSWORD);
  await click(driver, "Confirm");
  await sees(driver, "Security key added.");

  // The key is the way in now; the password is one link away.
  await click(driver, "Lock silo");
  await sees(driver, "Use the unlock password");
  await click(driver, "Unlock");
  await sees(driver, "Settings");
});
