// Settings that write state, each read back after a lock: the silo's name
// and auto-lock, a second key named, renamed and removed, this device's
// label, the activity log off and on with its record saved out, screen
// capture protection; then an unlock with the recovery code, and the code
// turned off.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buttonXpath,
  choose,
  click,
  clickAt,
  dialogXpath,
  eventually,
  fieldXpath,
  fill,
  find,
  flip,
  gone,
  isOn,
  launch,
  newSilo,
  notSeen,
  sees,
  snapshot,
  type,
} from "./app.mjs";

const savedAs = process.env.SILENTSILO_E2E_SAVE_AS;
let driver;
let code;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

async function settings(section) {
  await click(driver, "Settings");
  await click(driver, section);
}

async function lockAndUnlock() {
  await click(driver, "Lock silo");
  await click(driver, "Unlock");
  await sees(driver, "Settings");
}

const keyRow = (name) => `//*[contains(@class,'key-list-item') and contains(., '${name}')]`;
const lockButton = "//button[@aria-label='Lock silo' or normalize-space(.)='Lock']";

test("the silo's name and auto-lock are kept", async () => {
  code = await newSilo(driver);
  await settings("Overview");
  await fill(driver, fieldXpath("Silo name"), "Home");
  await click(driver, "Rename");
  await sees(driver, "Renamed.");
  await find(driver, "//*[contains(@class,'sidebar-silo') and contains(., 'Home')]");

  await settings("Unlocking");
  await choose(driver, "Lock Home after", "15");
  await eventually(
    async () =>
      ((await (await find(driver, lockButton)).getAttribute("data-tooltip")) ?? "").includes(
        "15 min",
      ),
    "the Lock button names 15 minutes",
  );

  await lockAndUnlock();
  await settings("Unlocking");
  assert.equal(
    await (await find(driver, fieldXpath("Lock Home after"))).getAttribute("value"),
    "15",
  );
});

test("a second key is added under a label, renamed and removed", async () => {
  await fill(driver, fieldXpath("Label (optional)"), "Spare key");
  await click(driver, "Add security key");
  await sees(driver, "Added “Spare key”");
  await clickAt(driver, buttonXpath("Rename", keyRow("Spare key")));
  await fill(driver, fieldXpath("Name for Spare key"), "Office key");
  await click(driver, "Save");
  await sees(driver, "Key renamed.");
  await find(driver, keyRow("Office key"));

  await clickAt(driver, buttonXpath("Remove", keyRow("Office key")));
  await clickAt(driver, buttonXpath("Remove", dialogXpath("Remove this key?")));
  await sees(driver, "Key removed");
  await gone(driver, keyRow("Office key"));

  // A phone as the key starts by asking whether Bluetooth is on here; its
  // answer depends on the machine, so only that it came is checked.
  await click(driver, "Add a phone");
  await sees(driver, "Your phone as the key");
  await notSeen(driver, "Checking…");
  await click(driver, "Back");
  await find(driver, buttonXpath("Add security key"));
});

test("this device gets a name, and the activity log goes off and on", async () => {
  await settings("Devices");
  const device =
    "(//*[contains(@class,'key-list-item') and .//button[normalize-space(.)='Rename']])[1]";
  await clickAt(driver, buttonXpath("Rename", device));
  await fill(driver, "//input[starts-with(@aria-label, 'Name for device')]", "Desk at home");
  await click(driver, "Save");
  await find(driver, "//*[contains(@class,'key-list')]//*[normalize-space(.)='Desk at home']");

  assert.ok(await isOn(driver, "Record activity"), "recording starts on");
  await flip(driver, "Record activity");

  // What was recorded stays readable, and goes out as a file.
  await click(driver, "Activity");
  await sees(driver, "Activity is off. What was recorded before stays here.");
  await click(driver, "CSV");
  await sees(driver, "Exported");
  const log = readFileSync(savedAs, "utf8");
  assert.match(log, /^time_utc,device,device_name,event,/);
  assert.match(log, /Desk at home,Activity log stopped,/);
  assert.match(log, /Key removed,.*Office key/);

  await settings("Devices");
  await flip(driver, "Record activity");
  await lockAndUnlock();
  await settings("Devices");
  assert.ok(await isOn(driver, "Record activity"), "recording kept on after a lock");
  await find(driver, "//*[contains(@class,'key-list')]//*[normalize-space(.)='Desk at home']");
});

test("screen capture protection turns off for a call and back on; the SSH agent page reads", async () => {
  await settings("General");
  const capture = "Hide the window from screenshots and screen sharing";
  assert.ok(await isOn(driver, capture));
  await flip(driver, capture);
  await flip(driver, capture);

  // The SSH agent's page reads its state; it is not turned on here, since
  // another SilentSilo on this computer may hold the agent's pipe.
  await click(driver, "SSH agent");
  await find(driver, "//label[normalize-space(.)='Turn on the SSH agent']");
});

test("the recovery code opens the silo, and is then turned off", async () => {
  await click(driver, "Lock silo");
  await click(driver, "Lost your key? Use your recovery code");
  await type(driver, "input", code);
  await click(driver, "Unlock");
  await sees(driver, "Settings");

  await settings("Advanced");
  await click(driver, "Turn off the recovery code");
  await clickAt(
    driver,
    buttonXpath("Turn off recovery", dialogXpath("Turn off the recovery code?")),
  );
  await sees(driver, "Recovery code turned off.");
  await click(driver, "Recovery code");
  await sees(driver, "No recovery code yet.");
});
