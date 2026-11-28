// A silo made with a key gets a password, opens with it, changes it, and
// keeps it through a change of the encryption key.

import { after, before, test } from "node:test";
import { By, until } from "selenium-webdriver";

import { button, click, launch, sees, snapshot, type } from "./app.mjs";

const FIRST = "lantern-gravel-oxidize-tuba";
const SECOND = "copper-walrus-imply-garnish";
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

async function fill(css, text) {
  const field = await driver.wait(until.elementLocated(By.css(css)), 20_000);
  await field.clear();
  await field.sendKeys(text);
}

async function setPassword(password) {
  await fill('input[aria-label="New unlock password"]', password);
  await fill('input[aria-label="Type it again"]', password);
  await sees(driver, "Strong by the estimate.");
  await click(driver, "Use this password");
  await sees(driver, "Unlock password set.");
}

async function unlockWithPassword(password) {
  await click(driver, "Use the unlock password");
  await fill('input[aria-label="Unlock password"]', password);
  await (await button(driver, "Unlock")).click();
  await sees(driver, "Settings");
}

test("a key silo takes a password, changes it and keeps it through a key change", async () => {
  await sees(driver, "New silo");
  await click(driver, "Create silo");
  await click(driver, "Use a security key");
  await sees(driver, "Security key enrolled. It opens this silo from now on.");
  await click(driver, "Create a recovery code");
  await driver.wait(until.elementLocated(By.css(".recovery-groups")), 60_000);
  await click(driver, "I've written it down");
  await click(driver, "Set up later");

  // Added with the key's touch, not the password.
  await click(driver, "Settings");
  await click(driver, "Unlocking");
  await click(driver, "Add a password");
  await setPassword(FIRST);

  await click(driver, "Lock silo");
  await unlockWithPassword(FIRST);

  // A change asks for the key on a computer that has one.
  await click(driver, "Settings");
  await click(driver, "Unlocking");
  await click(driver, "Change password");
  await setPassword(SECOND);

  await click(driver, "Lock silo");
  await click(driver, "Use the unlock password");
  await fill('input[aria-label="Unlock password"]', FIRST);
  await (await button(driver, "Unlock")).click();
  await sees(driver, "That password does not open this silo.");
  await fill('input[aria-label="Unlock password"]', SECOND);
  await (await button(driver, "Unlock")).click();
  await sees(driver, "Settings");

  // A new encryption key, the password typed to keep it.
  await click(driver, "Settings");
  await click(driver, "Advanced");
  await type(driver, '.rotate-password-item input[aria-label="Unlock password"]', SECOND);
  const start = await driver.wait(
    until.elementLocated(By.xpath("//button[contains(@class,'btn-danger') and normalize-space(.)='Replace the encryption key']")),
    20_000,
  );
  await start.click();
  const sure = await driver.wait(until.elementLocated(By.css(".modal-card .btn-danger-solid")), 20_000);
  await sure.click();
  await driver.wait(until.elementLocated(By.css(".modal-card .recovery-groups")), 120_000);
  await click(driver, "I've written it down");

  // Locked by the change; the password still opens, and so does the key.
  await unlockWithPassword(SECOND);
  await click(driver, "Lock silo");
  await click(driver, "Unlock");
  await sees(driver, "Settings");
});
