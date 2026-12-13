// Earlier versions of a file: a file added again under the same name keeps
// what it held as an earlier version, which is listed under its details and
// put back; the file saved out then holds the first bytes again. Then how
// many versions are kept, and for how long.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  answerNextDialog,
  buttonXpath,
  choose,
  click,
  clickAt,
  dialogXpath,
  eventually,
  fieldXpath,
  find,
  fromMenu,
  launch,
  newSilo,
  sees,
  snapshot,
  toast,
} from "./app.mjs";

const dir = process.env.SILENTSILO_E2E_DIR;
const savedAs = process.env.SILENTSILO_E2E_SAVE_AS;
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

const versions = "//section[@aria-label='Earlier versions']";

/** Waits until the field labelled `label` holds `value`. */
const holds = (label, value) =>
  eventually(
    async () => (await (await find(driver, fieldXpath(label))).getAttribute("value")) === value,
    `${label} holds ${value}`,
  );

test("a replaced file keeps its earlier version, which is put back", async () => {
  await newSilo(driver, join(dir, "storage"));
  await click(driver, "Files");

  mkdirSync(join(dir, "in"));
  const lease = join(dir, "in", "lease.txt");
  writeFileSync(lease, "lease, first draft");
  await answerNextDialog(driver, [lease]);
  await click(driver, "Add");
  await click(driver, "Add files");
  await toast(driver, "Added 1 file.");

  await fromMenu(driver, "lease.txt", "Info");
  await sees(driver, "None yet. When this file's content changes");

  // The same name again: replaced, and the old content kept.
  writeFileSync(lease, "lease, second draft, longer");
  await answerNextDialog(driver, [lease]);
  await click(driver, "Add");
  await click(driver, "Add files");
  const clash = dialogXpath("This name is already in the folder");
  await sees(driver, "What it holds now is kept as an earlier version.");
  await clickAt(driver, buttonXpath("Replace", clash));
  await toast(driver, "Added 1 file.");

  await fromMenu(driver, "lease.txt", "Save a copy…");
  await toast(driver, "Saved a copy.");
  assert.equal(readFileSync(savedAs, "utf8"), "lease, second draft, longer");
  rmSync(savedAs);

  await fromMenu(driver, "lease.txt", "Info");
  await find(
    driver,
    `${versions}//*[contains(@class,'details-version-meta') and contains(., '18 B')]`,
  );
  await clickAt(driver, buttonXpath("Restore", versions));
  await clickAt(driver, buttonXpath("Restore", dialogXpath("Restore this version?")));
  await toast(driver, "Version restored");
  // What it held before the restore is an earlier version now.
  await find(
    driver,
    `${versions}//*[contains(@class,'details-version-meta') and contains(., '27 B')]`,
  );

  await fromMenu(driver, "lease.txt", "Save a copy…");
  await toast(driver, "Saved a copy.");
  assert.equal(readFileSync(savedAs, "utf8"), "lease, first draft");
  rmSync(savedAs);
});

// Through lib/dialog, as every other save: the e2e build answers it.
test("an earlier version is saved out as a copy", async () => {
  await clickAt(driver, buttonXpath("Save a copy", versions));
  await toast(driver, "Saved a copy.");
});

test("the versions kept per file and their age limit are chosen", async () => {
  await click(driver, "Settings");
  await click(driver, "Backup");
  await sees(driver, "The last 10 versions of each file are kept");
  await choose(driver, "Versions kept per file", "20");
  await sees(driver, "The last 20 versions of each file are kept");
  await choose(driver, "Delete versions older than", "90");
  await holds("Delete versions older than", "90");

  // Kept after a lock: read back from the silo, not from the window.
  await click(driver, "Lock silo");
  await click(driver, "Unlock");
  await click(driver, "Settings");
  await click(driver, "Backup");
  await sees(driver, "The last 20 versions of each file are kept");
  await holds("Delete versions older than", "90");
});
