// Files on a computer with a silo of its own: files and a folder added from
// disk, a folder made, renamed, moved, found by a search, starred, saved
// back out (checked on disk), pasted from the system clipboard, trashed,
// restored and deleted for good; then a lock and the tree still there.
// Then a folder imported automatically.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Key } from "selenium-webdriver";

import {
  answerNextDialog,
  buttonXpath,
  cardXpath,
  click,
  clickAt,
  dialogXpath,
  eventually,
  fill,
  find,
  fromMenu,
  gone,
  goTo,
  launch,
  newSilo,
  openCard,
  pick,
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

/** Files on this computer to add, under `in/`. */
function onDisk(path, text) {
  const full = join(dir, "in", path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  return full;
}

async function rename(from, to) {
  await fromMenu(driver, from, "Rename");
  await fill(driver, ".rename-input", to);
  await (await find(driver, "//input[contains(@class,'rename-input')]")).sendKeys(Key.ENTER);
  await find(driver, cardXpath(to));
  await gone(driver, cardXpath(from));
}

test("files and folders are added, arranged, saved out, trashed and restored", async () => {
  await newSilo(driver, join(dir, "storage"));
  await click(driver, "Files");

  const report = onDisk("report.txt", "first report");
  const notes = onDisk("notes.md", "# notes");
  onDisk("Receipts/january.txt", "january receipt");
  onDisk("Receipts/february.txt", "february receipt");
  await answerNextDialog(driver, [report, notes]);
  await click(driver, "Add");
  await click(driver, "Add files");
  await find(driver, cardXpath("report.txt"));
  await find(driver, cardXpath("notes.md"));

  await answerNextDialog(driver, join(dir, "in", "Receipts"));
  await click(driver, "Add");
  await click(driver, "Add folder");
  await find(driver, cardXpath("Receipts"));

  await click(driver, "Add");
  await click(driver, "New folder");
  await fill(driver, "[role=dialog] input", "Taxes");
  await clickAt(driver, buttonXpath("Create", dialogXpath("New folder")));
  await toast(driver, "Folder created.");
  await find(driver, cardXpath("Taxes"));

  await rename("report.txt", "report 2026.txt");
  await rename("Receipts", "Receipts 2026");

  // Moved into a folder, and the folder holds it.
  await fromMenu(driver, "notes.md", "Move to…");
  const picker = dialogXpath('Move "notes.md" to…');
  await clickAt(driver, buttonXpath("Taxes", picker));
  await clickAt(driver, buttonXpath("Move here", picker));
  await toast(driver, "Moved 1 item to Taxes.");
  await gone(driver, cardXpath("notes.md"));
  await openCard(driver, "Taxes");
  await find(driver, cardXpath("notes.md"));
  await clickAt(driver, "//*[@aria-label='Address bar']//button[normalize-space(.)='Personal']");
  await find(driver, cardXpath("Receipts 2026"));

  // The search looks into folders.
  await fill(
    driver,
    "input[aria-label='Search this silo…'], input[placeholder='Search this silo…']",
    "janu",
  );
  await find(driver, "//*[normalize-space(.)='january.txt']");
  await sees(driver, "/Receipts 2026");
  await click(driver, "Clear search");
  await find(driver, cardXpath("Taxes"));

  // Favourites.
  await fromMenu(driver, "report 2026.txt", "Add to favourites");
  await goTo(driver, "Favourites");
  await sees(driver, "1 item from Files");
  await click(driver, "Remove report 2026.txt from favourites");
  await sees(driver, "Nothing starred yet");
  await goTo(driver, "Files");

  // A copy saved out holds the bytes that went in.
  await fromMenu(driver, "report 2026.txt", "Save a copy…");
  await toast(driver, "Saved a copy.");
  assert.equal(readFileSync(savedAs, "utf8"), "first report");
  rmSync(savedAs);

  // A folder saved out comes with what is in it, and a second save asks.
  const out = join(dir, "out");
  mkdirSync(out);
  await answerNextDialog(driver, out);
  await fromMenu(driver, "Receipts 2026", "Save a copy…");
  await toast(driver, "Saved 2 files.");
  assert.equal(readFileSync(join(out, "Receipts 2026", "january.txt"), "utf8"), "january receipt");
  writeFileSync(join(out, "Receipts 2026", "january.txt"), "changed here");
  await answerNextDialog(driver, out);
  await fromMenu(driver, "Receipts 2026", "Save a copy…");
  const already = dialogXpath("Some files are already there");
  await clickAt(driver, `${already}//label[contains(normalize-space(.), 'Replace them instead')]`);
  await clickAt(driver, buttonXpath("Save the rest", already));
  await gone(driver, already);
  await eventually(
    () => readFileSync(join(out, "Receipts 2026", "january.txt"), "utf8") === "january receipt",
    "the file on disk replaced",
  );

  // Files copied in Explorer are pasted with Ctrl+V.
  const a = onDisk("clip/a.bin", "aaa");
  const b = onDisk("clip/b.bin", "bbb");
  const copied = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `Set-Clipboard -Path '${a}','${b}'`],
    { stdio: "inherit" },
  );
  assert.equal(copied.status, 0, "Set-Clipboard");
  await pick(driver, "Taxes");
  await driver.actions().keyDown(Key.CONTROL).sendKeys("v").keyUp(Key.CONTROL).perform();
  await toast(driver, "Pasted 2 items.");
  await find(driver, cardXpath("a.bin"));
  await find(driver, cardXpath("b.bin"));

  // Several files saved at once into a folder.
  const many = join(dir, "many");
  mkdirSync(many);
  await pick(driver, "a.bin");
  await pick(driver, "b.bin", true);
  await answerNextDialog(driver, many);
  await click(driver, "Save 2 copies");
  await toast(driver, "Saved 2 files.");
  assert.equal(readFileSync(join(many, "b.bin"), "utf8"), "bbb");

  // Trash: restored, deleted one by one, emptied.
  for (const name of ["report 2026.txt", "Receipts 2026", "a.bin"]) {
    await fromMenu(driver, name, "Move to trash");
    await gone(driver, cardXpath(name));
  }
  await goTo(driver, "Trash");
  await sees(driver, "3 items, restorable until deleted for good");
  const row = (name) =>
    `//*[contains(@class,'trash-row') and .//*[contains(@class,'trash-row-name') and normalize-space(.)='${name}']]`;
  for (const name of ["Receipts 2026", "a.bin"]) {
    await clickAt(driver, buttonXpath("Restore", row(name)));
    await gone(driver, row(name));
  }
  await click(driver, "Delete report 2026.txt for good");
  const forGood = dialogXpath("Delete for good?");
  await clickAt(driver, buttonXpath("Delete for good", forGood));
  await toast(driver, "Deleted 1 item for good.");
  await goTo(driver, "Files");
  await fromMenu(driver, "b.bin", "Move to trash");
  await goTo(driver, "Trash");
  await find(driver, row("b.bin"));
  await click(driver, "Empty trash");
  await clickAt(driver, buttonXpath("Delete for good", dialogXpath("Empty trash?")));
  await sees(driver, "Trash is empty.");

  await goTo(driver, "Files");
  await find(driver, cardXpath("Receipts 2026"));
  await find(driver, cardXpath("a.bin"));
  await gone(driver, cardXpath("report 2026.txt"));
  await gone(driver, cardXpath("b.bin"));

  await click(driver, "Lock silo");
  await click(driver, "Unlock");
  await click(driver, "Files");
  await openCard(driver, "Receipts 2026");
  await find(driver, cardXpath("february.txt"));
  assert.ok(existsSync(join(dir, "storage")));
});

test("an auto-import folder copies its files in, and new ones on Check now", async () => {
  const scans = join(dir, "Scans");
  onDisk("../Scans/passport.jpg", "passport scan");
  await click(driver, "Settings");
  await click(driver, "Auto-import folders");
  await sees(driver, "No folders are imported yet.");
  await answerNextDialog(driver, scans);
  await click(driver, "Add a folder to import");
  const row = `//*[contains(@class,'key-list-item') and contains(., '${scans}')]`;
  await find(driver, row);
  await sees(driver, "Copied into /Scans");
  await sees(driver, "1 file copied in");

  writeFileSync(join(scans, "visa.jpg"), "visa scan");
  await click(driver, "Check now");
  await sees(driver, "1 file copied in");

  // Files opens where it was left, inside Receipts 2026.
  await goTo(driver, "Files");
  await click(driver, "Up (Alt+Up / Backspace)");
  await openCard(driver, "Scans");
  await find(driver, cardXpath("passport.jpg"));
  await find(driver, cardXpath("visa.jpg"));

  await click(driver, "Settings");
  await click(driver, "Auto-import folders");
  await clickAt(driver, buttonXpath("Stop importing", row));
  await gone(driver, row);
  await sees(driver, "No folders are imported yet.");
});
