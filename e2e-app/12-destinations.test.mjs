// Backup destinations: a second folder added next to the first, filled
// from it (and found on disk holding the silo), renamed, checked both ways
// and removed with what it holds left in place. Then a full copy kept on
// this computer.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  answerNextDialog,
  buttonXpath,
  click,
  clickAt,
  dialogXpath,
  eventually,
  fieldXpath,
  fill,
  find,
  gone,
  launch,
  newSilo,
  sees,
  snapshot,
  toast,
} from "./app.mjs";

const dir = process.env.SILENTSILO_E2E_DIR;
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

/** Every file under `root`, as paths from it. */
function filesUnder(root, from = "") {
  const out = [];
  for (const name of readdirSync(join(root, from))) {
    const path = join(from, name);
    if (statSync(join(root, path)).isDirectory()) out.push(...filesUnder(root, path));
    else out.push(path);
  }
  return out;
}

const row = (name) => `//*[contains(@class,'copies-item') and contains(., '${name}')]`;

test("a second folder destination is added, filled, renamed and removed", async () => {
  const first = join(dir, "storage-a");
  await newSilo(driver, first);
  await click(driver, "Files");
  const source = join(dir, "insurance.pdf");
  writeFileSync(source, "policy number 1234");
  await answerNextDialog(driver, [source]);
  await click(driver, "Add");
  await click(driver, "Add files");
  await toast(driver, "Added 1 file.");

  await click(driver, "Settings");
  await click(driver, "Backup");
  await click(driver, "Sync now");
  await sees(driver, "Backup destinations");

  const second = join(dir, "storage-b");
  mkdirSync(second);
  await click(driver, "Add a backup destination");
  await fill(driver, fieldXpath("What to call it"), "Second disk");
  await click(driver, "Drive or NAS folder");
  await answerNextDialog(driver, second);
  await click(driver, "Browse");
  await click(driver, "Add this destination");
  await find(driver, row("Second disk"));

  // Filled from the first: the folder holds what the first one holds.
  await clickAt(driver, buttonXpath("Fill", row("Second disk")));
  await sees(driver, "Copied");
  await eventually(
    () => filesUnder(second).length >= filesUnder(first).length,
    "the second folder holds as many files as the first",
    60_000,
  );
  for (const path of filesUnder(first)) {
    assert.ok(filesUnder(second).includes(path), `${path} reached the second folder`);
  }

  await clickAt(driver, buttonXpath("Edit", row("Second disk")));
  await fill(
    driver,
    fieldXpath("What to call it", "//*[contains(@class,'copies-item')]"),
    "Office safe",
  );
  await click(driver, "Save changes");
  await sees(driver, "Saved.");
  await find(driver, row("Office safe"));

  // Both destinations checked, quickly and by reading every file back.
  await click(driver, "Quick check");
  await sees(driver, "No problems found. Changes checked:");
  await click(driver, "Read every file back");
  await sees(driver, "Read back:");

  const before = filesUnder(second).length;
  await clickAt(driver, buttonXpath("Remove", row("Office safe")));
  const ask = dialogXpath("Remove this destination?");
  await sees(driver, "Nothing there is deleted");
  await clickAt(driver, buttonXpath("Remove", ask));
  await gone(driver, ask);
  await gone(driver, row("Office safe"));
  assert.equal(filesUnder(second).length, before, "nothing deleted from the folder");
});

test("a full copy kept on this computer says what happens next", async () => {
  await clickAt(driver, "//label[contains(., 'Keep a full copy on this computer')]");
  await toast(driver, "This computer will download anything it is missing in the background.");
  assert.ok(
    await (
      await find(driver, "//label[contains(., 'Keep a full copy on this computer')]//input")
    ).isSelected(),
  );
});
