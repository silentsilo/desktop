// A silo made with only a password gets a key later, opens with either,
// then loses the password: the key is what opens it from then on.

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

async function absent(text) {
  const found = await driver.findElements(
    By.xpath(`//*[contains(normalize-space(.), '${text}') and not(*)]`),
  );
  if (found.length > 0) throw new Error(`still shows "${text}"`);
}

test("a password-only silo takes a key, opens with both, and keeps the key", async () => {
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

  // No key file yet: the list says so, and adding the first key works.
  await click(driver, "Settings");
  await click(driver, "Unlocking");
  await sees(driver, "No key yet: this silo opens with its unlock password.");
  await click(driver, "Add security key");
  await sees(driver, "Security key added.");

  // The key is the way in now; the password is one link away.
  await click(driver, "Lock silo");
  await sees(driver, "Use the unlock password");
  await click(driver, "Unlock");
  await sees(driver, "Settings");
  await click(driver, "Lock silo");
  await click(driver, "Use the unlock password");
  await unlockWithPassword();

  // With a key, the password can go; the key confirms it.
  await click(driver, "Settings");
  await click(driver, "Unlocking");
  await click(driver, "Remove password");
  const confirm = await driver.wait(
    until.elementLocated(By.css(".consequence .btn-danger")),
    20_000,
  );
  await confirm.click();
  await sees(driver, "Unlock password removed.");

  await click(driver, "Lock silo");
  await sees(driver, "Unlock");
  await absent("Use the unlock password");
  await click(driver, "Unlock");
  await sees(driver, "Settings");
});
