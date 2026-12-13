// This computer's copy of the silo damaged while locked: both encrypted
// snapshots of its index overwritten. The key no longer opens it, the app
// offers a rebuild from backup storage with the recovery code, and the file
// comes back with its bytes.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  answerNextDialog,
  buttonXpath,
  cardXpath,
  click,
  clickAt,
  dialogXpath,
  find,
  fromMenu,
  launch,
  newSilo,
  sees,
  snapshot,
  toast,
  type,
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

test("a damaged local copy is rebuilt from backup storage with the recovery code", async () => {
  const code = await newSilo(driver, join(dir, "storage"));
  await click(driver, "Files");
  const will = join(dir, "will.txt");
  writeFileSync(will, "last will, signed");
  await answerNextDialog(driver, [will]);
  await click(driver, "Add");
  await click(driver, "Add files");
  await toast(driver, "Added 1 file.");
  await click(driver, "Settings");
  await click(driver, "Backup");
  await click(driver, "Sync now");
  await sees(driver, "Everything is synced.");
  await click(driver, "Lock silo");
  await find(driver, buttonXpath("Unlock"));

  const [silo] = readdirSync(join(dir, "Documents", "SilentSilo"));
  const folder = join(dir, "Documents", "SilentSilo", silo);
  let damaged = 0;
  for (const name of ["vault.db.enc", "vault.db.enc.bak"]) {
    const path = join(folder, name);
    if (!existsSync(path)) continue;
    writeFileSync(path, randomBytes(statSync(path).size));
    damaged++;
  }
  assert.ok(damaged > 0, "an index snapshot to damage");

  await click(driver, "Unlock");
  const ask = dialogXpath("Rebuild this computer's copy?");
  await sees(driver, "Changes that never reached backup storage are lost.");
  await clickAt(driver, buttonXpath("Enter the recovery code", ask));
  await type(driver, 'input[aria-label="Group 1 of 8"]', code);
  await click(driver, "Rebuild and unlock");
  await sees(driver, "This silo was rebuilt from backup storage.");

  await click(driver, "Files");
  await find(driver, cardXpath("will.txt"));
  await fromMenu(driver, "will.txt", "Save a copy…");
  await toast(driver, "Saved a copy.");
  assert.equal(readFileSync(savedAs, "utf8"), "last will, signed");
});
