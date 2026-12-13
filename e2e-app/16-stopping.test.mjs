// Long work stopped half way, on a silo with a few hundred files: a folder
// import, a fill of a second destination, reading every file back and a
// trial recovery. Each stops when asked, says so, and leaves what it did.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  answerNextDialog,
  buttonXpath,
  cardXpath,
  click,
  clickAt,
  fieldXpath,
  fill,
  find,
  launch,
  newSilo,
  sees,
  snapshot,
  toast,
  type,
} from "./app.mjs";

const dir = process.env.SILENTSILO_E2E_DIR;
const FILES = 400;
let driver;
let code;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

/** A folder of `count` small files on this computer. */
function folderOf(name, count) {
  const path = join(dir, "in", name);
  mkdirSync(path, { recursive: true });
  for (let i = 0; i < count; i++) {
    writeFileSync(join(path, `${String(i).padStart(4, "0")}.txt`), `${name} ${i}\n`.repeat(64));
  }
  return path;
}

async function importFolder(path) {
  await answerNextDialog(driver, path);
  await click(driver, "Add");
  await click(driver, "Add folder");
}

test("a folder import stops part way and keeps what arrived", async () => {
  code = await newSilo(driver, join(dir, "storage-a"));
  await click(driver, "Files");
  const started = Date.now();
  await importFolder(folderOf("Bulk", FILES));
  // Slow on a busy machine: 18 s here when idle.
  await toast(driver, "Folder imported.", 180_000);
  console.log(`${FILES} files imported in ${Date.now() - started} ms`);

  await importFolder(folderOf("More", FILES));
  await clickAt(driver, buttonXpath("Stop", "//*[contains(@class,'upload-progress')]"));
  await toast(driver, "Stopped. Part of the folder was added.");
  await find(driver, cardXpath("More"));
});

test("a fill of a second destination stops, and what was copied stays", async () => {
  await click(driver, "Settings");
  await click(driver, "Backup");
  const started = Date.now();
  await click(driver, "Sync now");
  await sees(driver, "Everything is synced.", 180_000);
  console.log(`synced in ${Date.now() - started} ms`);

  const second = join(dir, "storage-b");
  mkdirSync(second);
  await click(driver, "Add a backup destination");
  await fill(driver, fieldXpath("What to call it"), "Second disk");
  await click(driver, "Drive or NAS folder");
  await answerNextDialog(driver, second);
  await click(driver, "Browse");
  await click(driver, "Add this destination");
  const row = "//*[contains(@class,'copies-item') and contains(., 'Second disk')]";
  await clickAt(driver, buttonXpath("Fill", row));
  await sees(driver, "Copying:");
  await clickAt(driver, buttonXpath("Stop", row));
  await sees(driver, "Stopped. What was copied stays there. Run it again to carry on.");
  assert.ok(readdirSync(second).length > 0, "something was copied");
});

test("reading every file back stops when asked", async () => {
  await click(driver, "Read every file back");
  await clickAt(driver, buttonXpath("Stop", "//*[@id='backup-check']"));
  await sees(driver, "Stopped. Any repair already made stays.");
});

test("a trial recovery stops while it downloads", async () => {
  await click(driver, "Recovery code");
  await type(driver, 'input[aria-label="Group 1 of 8"]', code);
  await click(driver, "Try a recovery now");
  const section = "//*[contains(@class,'panel-section') and contains(., 'Test a recovery')]";
  await clickAt(driver, buttonXpath("Stop", section));
  await find(driver, buttonXpath("Try a recovery now"));
});
