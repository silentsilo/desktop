// A third computer joins the first silo with the recovery code alone,
// downloads what it holds only in backup storage, and saves the file out
// with the bytes the first computer added. Then the silo list: a silo's
// report, a second silo made, taken off the list and added back from its
// folder, and opened.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  answerNextDialog,
  buttonXpath,
  cardXpath,
  click,
  clickAt,
  dialogXpath,
  eventually,
  find,
  fromMenu,
  gone,
  launch,
  newSilo,
  sees,
  snapshot,
  toast,
  type,
} from "./app.mjs";

const dir = process.env.SILENTSILO_E2E_DIR;
const shared = process.env.SILENTSILO_E2E_SHARED;
const savedAs = process.env.SILENTSILO_E2E_SAVE_AS;
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

const silos = join(dir, "Documents", "SilentSilo");
const clipboard = () =>
  spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], {
    encoding: "utf8",
  }).stdout;
const siloRow = (name) =>
  `//*[(self::button or @role='button') and starts-with(normalize-space(.), '${name}') and not(starts-with(@aria-label, 'About')) and not(starts-with(@aria-label, 'Remove'))]`;

test("a computer joins with the recovery code and downloads everything", async () => {
  const code = readFileSync(join(shared, "code.txt"), "utf8");
  await sees(driver, "New silo");
  await click(driver, "Set up from backup storage");
  await click(driver, "Drive or NAS folder");
  await answerNextDialog(driver, join(shared, "storage"));
  await click(driver, "Browse");
  await click(driver, "See what is there");
  await sees(driver, "Found a silo");
  await click(driver, "No key left? Use your recovery code instead");
  await type(driver, 'input[aria-label="Group 1 of 8"]', code);
  await click(driver, "Set up on this computer");
  await find(driver, cardXpath("tax return 2025.pdf"));

  await click(driver, "Settings");
  await click(driver, "Backup");
  await click(driver, "Download everything");
  await sees(driver, "1 file downloaded.");

  await click(driver, "Files");
  await fromMenu(driver, "tax return 2025.pdf", "Save a copy…");
  await toast(driver, "Saved a copy.");
  assert.equal(readFileSync(savedAs, "utf8"), "not really a pdf");
});

test("silos are listed, reported on, removed from the list and added back", async () => {
  const joined = (await (await find(driver, "//*[contains(@class,'sidebar-silo')]")).getText())
    .trim()
    .split("\n")[0];
  await clickAt(driver, "//*[contains(@class,'sidebar-silo')]");
  await sees(driver, "Your silos");
  await click(driver, `About ${joined}`);
  const about = dialogXpath(`About ${joined}`);
  await sees(driver, "What this silo looks like on disk, read without opening it.");
  await sees(driver, join("Documents", "SilentSilo", joined));
  // Copied for a message asking for help: the clipboard holds the report.
  await clickAt(driver, buttonXpath("Copy", about));
  await eventually(() => /Silo id/i.test(clipboard()), "the report on the clipboard");
  await clickAt(driver, buttonXpath("Close", about));

  // A second silo, made from the list.
  const before = readdirSync(silos);
  await click(driver, "New silo");
  await newSilo(driver);
  const made = readdirSync(silos).find((name) => !before.includes(name));
  assert.ok(made, "a folder for the new silo");
  const name = (await (await find(driver, "//*[contains(@class,'sidebar-silo')]")).getText())
    .trim()
    .split("\n")[0];

  await click(driver, "Settings");
  await click(driver, "Advanced");
  await click(driver, "Remove this silo");
  await clickAt(driver, buttonXpath("Remove", dialogXpath("Remove this silo?")));
  await sees(driver, "Silo removed from the list.");
  await sees(driver, "Your silos");
  await gone(driver, siloRow(name));
  assert.ok(readdirSync(silos).includes(made), "the folder stays on disk");

  await answerNextDialog(driver, join(silos, made));
  await click(driver, "Add a folder from this computer");
  await find(driver, siloRow(name));

  // The joined silo is still unlocked, so it opens straight away.
  await clickAt(driver, siloRow(joined));
  await find(driver, cardXpath("tax return 2025.pdf"));
});
