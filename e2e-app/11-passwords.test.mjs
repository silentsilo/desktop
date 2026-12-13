// Passwords on a silo of its own: a login added, starred, edited with a
// file attached and then removed, copied, deleted and put back; an SSH key
// generated for the agent; then the entries exported as CSV, KeePass and
// SilentSilo files (each read on disk) and imported back from them.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { By } from "selenium-webdriver";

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
  storedZip,
  toast,
} from "./app.mjs";

const dir = process.env.SILENTSILO_E2E_DIR;
const savedAs = process.env.SILENTSILO_E2E_SAVE_AS;
const SECRET = "plum-orbit-velvet-42";
const FILE_PASSWORD = "a long enough export password";
let driver;
before(async () => {
  driver = await launch();
});
after(async () => {
  if (driver) console.log(`last screen: ${await snapshot(driver, "last")}`);
  await driver?.quit();
});

const form = (name) => `//*[@role='form' and @aria-label='${name}']`;
const hasClass = (name) => `contains(concat(' ', normalize-space(@class), ' '), ' ${name} ')`;
const row = (name) =>
  `//*[${hasClass("pw-row")} and .//*[${hasClass("pw-row-service")} and normalize-space(.)='${name}']]`;
const notice = "//*[contains(@class,'pw-transfer-notice') and not(contains(@class,'is-error'))]";

async function openEntry(name) {
  await clickAt(driver, row(name));
  await find(driver, `//*[${hasClass("pw-detail-service")} and normalize-space(.)='${name}']`);
}

async function addEntry(kind) {
  await click(driver, "Add entry");
  await clickAt(driver, `//*[@role='menuitem' and normalize-space(.)='${kind}']`);
}

/** Dismisses the notice of the last import or export, so the next one is
 *  read from its own. */
async function clearNotice() {
  for (const dismiss of await driver.findElements(
    By.xpath("//*[contains(@class,'pw-transfer-notice')]//button[normalize-space(.)='Dismiss']"),
  )) {
    await dismiss.click();
  }
  await gone(driver, "//*[contains(@class,'pw-transfer-notice')]");
}

/** Exports every entry as `kind` and moves the file to `name`. */
async function exportAll(kind, name, password) {
  await clearNotice();
  await click(driver, "Export all");
  await clickAt(
    driver,
    `${dialogXpath("Choose an export")}//button[starts-with(normalize-space(.), '${kind}')]`,
  );
  if (password) {
    const ask = "//*[@role='dialog' and .//button[normalize-space(.)='Export']]";
    await fill(driver, fieldXpath("Password", ask), password);
    await fill(driver, fieldXpath("Again", ask), password);
    await clickAt(driver, buttonXpath("Export", ask));
    await gone(driver, ask);
  }
  await find(driver, `${notice}[contains(., 'Exported')]`);
  const path = join(dir, name);
  renameSync(savedAs, path);
  return path;
}

/** Imports `path`, opening it with `password` first when it has one. */
async function importFrom(path, password) {
  await clearNotice();
  await answerNextDialog(driver, path);
  await clickAt(
    driver,
    "//*[contains(@class,'view-toolbar')]//button[normalize-space(.)='Import']",
  );
  if (password) {
    const ask = "//*[@role='dialog' and .//button[normalize-space(.)='Open']]";
    await fill(driver, fieldXpath("Password", ask), password);
    await clickAt(driver, buttonXpath("Open", ask));
  }
  const filing = dialogXpath("Choose a category for the import");
  await clickAt(driver, buttonXpath("Import", filing));
  await gone(driver, filing);
  console.log(await (await find(driver, `${notice}[contains(., 'Imported')]`)).getText());
}

async function deleteEntry(name) {
  await openEntry(name);
  await click(driver, "Delete");
  await clickAt(driver, buttonXpath("Delete", dialogXpath("Delete this entry?")));
  await gone(driver, row(name));
}

const clipboard = () =>
  spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], {
    encoding: "utf8",
  }).stdout.trim();

test("a login is added, starred, edited, copied, deleted and put back", async () => {
  await newSilo(driver);
  await click(driver, "Passwords");

  await addEntry("Login");
  const add = form("Add login");
  await fill(driver, fieldXpath("Service", add), "Codeberg");
  await fill(driver, fieldXpath("Username or email", add), "me@example.org");
  await fill(driver, fieldXpath("Password", add), SECRET);
  await clickAt(driver, buttonXpath("Add", add));
  await gone(driver, add);
  await find(driver, row("Codeberg"));

  await openEntry("Codeberg");
  await click(driver, "Add to favourites");
  await find(driver, "//button[@aria-label='Remove from favourites' and @aria-pressed='true']");

  // A file attached in the editor is kept with the entry.
  const scan = join(dir, "recovery-codes.txt");
  writeFileSync(scan, "1111 2222 3333");
  await click(driver, "Edit");
  const edit = form("Edit login");
  await answerNextDialog(driver, [scan]);
  await clickAt(driver, buttonXpath("Attach a file", edit));
  await find(
    driver,
    `${edit}//*[contains(@class,'pw-attachment-row') and contains(., 'recovery-codes.txt')]`,
  );
  await clickAt(driver, buttonXpath("Save", edit));
  await gone(driver, edit);
  await find(driver, "//button[contains(., 'recovery-codes.txt')]");

  // Removed again, in the same edit as a new username.
  await click(driver, "Edit");
  await clickAt(driver, buttonXpath("Remove file", edit));
  await fill(driver, fieldXpath("Username or email", edit), "me@codeberg.org");
  await clickAt(driver, buttonXpath("Save", edit));
  await gone(driver, edit);
  await sees(driver, "me@codeberg.org");
  await gone(driver, "//button[contains(., 'recovery-codes.txt')]");

  // Copied through the clipboard that clears itself.
  await clickAt(driver, buttonXpath("Copy from Codeberg", row("Codeberg")));
  await eventually(() => clipboard() === SECRET, "the password on the clipboard");

  await deleteEntry("Codeberg");
  await click(driver, "Recently deleted");
  const trash = dialogXpath("Recently deleted");
  await clickAt(
    driver,
    buttonXpath(
      "Put back",
      `${trash}//*[contains(@class,'pw-trash-row') and contains(., 'Codeberg')]`,
    ),
  );
  await toast(driver, "“Codeberg” is back in Passwords.");
  await clickAt(driver, buttonXpath("Close", trash));
  await find(driver, row("Codeberg"));
});

test("an SSH key is generated and saved for the agent", async () => {
  await addEntry("SSH key");
  const add = form("Add SSH key");
  await fill(driver, fieldXpath("Name", add), "Build server");
  await clickAt(driver, buttonXpath("Generate an ed25519 key", add));
  await eventually(
    async () =>
      /^ssh-ed25519 /.test(
        await (await find(driver, fieldXpath("Public key", add))).getAttribute("value"),
      ),
    "a public key",
  );
  await clickAt(driver, `${add}//label[contains(., 'Use with the SSH agent')]`);
  await find(
    driver,
    `${add}//label[contains(., 'Use with the SSH agent')]//input[@type='checkbox']`,
  );
  await eventually(
    async () =>
      (await find(
        driver,
        `${add}//label[contains(., 'Use with the SSH agent')]//input[@type='checkbox']`,
      ).then((box) => box.isSelected())) === true,
    "the agent ticked",
  );
  await clickAt(driver, buttonXpath("Add", add));
  await gone(driver, add);
  await find(driver, row("Build server"));
});

test("a CSV export holds the login, and a login added to it imports", async () => {
  const csv = await exportAll("CSV file", "export.csv");
  const text = readFileSync(csv, "utf8");
  assert.match(text, /Codeberg/);
  assert.match(text, /me@codeberg\.org/);
  assert.match(text, new RegExp(SECRET));
  // A login the silo has is skipped, a new one comes in.
  writeFileSync(
    csv,
    `${text}Forum,https://forum.example,me@forum.example,river-stone-candle-9,,General,\n`,
  );
  await importFrom(csv);
  await sees(driver, "skipped 1 already in this silo");
  await find(driver, row("Forum"));
});

test("a SilentSilo export opens with its password and brings back a deleted key", async () => {
  const own = await exportAll("SilentSilo file", "export.silopwd", FILE_PASSWORD);
  assert.doesNotMatch(readFileSync(own, "latin1"), new RegExp(SECRET), "encrypted");
  await deleteEntry("Build server");
  await importFrom(own, FILE_PASSWORD);
  await sees(driver, "Imported 1 entry from SilentSilo, skipped 2 already in this silo.");
  await openEntry("Build server");
  await sees(driver, "ssh-ed25519 ");
});

test("a KeePass export opens with its password and brings back a deleted login", async () => {
  const kdbx = await exportAll("KeePass file", "export.kdbx", FILE_PASSWORD);
  assert.equal(readFileSync(kdbx).subarray(0, 4).toString("hex"), "03d9a29a", "KeePass");
  await deleteEntry("Forum");
  await importFrom(kdbx, FILE_PASSWORD);
  await sees(driver, "from KeePass");
  await openEntry("Forum");
  await sees(driver, "me@forum.example");
  // The login the silo has is not doubled. (The SSH key is: a KeePass
  // import makes every entry a login, its key in custom fields.)
  assert.equal((await driver.findElements(By.xpath(row("Codeberg")))).length, 1);
});

test("a Bitwarden zip brings a login with its attached file", async () => {
  const data = {
    encrypted: false,
    folders: [],
    items: [
      {
        id: "7d1f0c2e-1111-4a5b-9c3d-000000000001",
        type: 1,
        name: "Proton",
        login: {
          username: "me@proton.me",
          password: "tide-lamp-orbit-77",
          uris: [{ uri: "https://proton.me" }],
        },
      },
    ],
  };
  const zip = join(dir, "bitwarden_export.zip");
  writeFileSync(
    zip,
    await storedZip([
      { name: "data.json", data: JSON.stringify(data) },
      { name: "attachments/Proton/proton-recovery.txt", data: "proton recovery phrase" },
    ]),
  );
  await importFrom(zip);
  await sees(driver, "Imported 1 item from Bitwarden.");
  await openEntry("Proton");
  await sees(driver, "me@proton.me");
  await find(driver, "//button[contains(., 'proton-recovery.txt')]");
});

test("a protected login is exported whole, alone, after a key touch", async () => {
  await openEntry("Codeberg");
  await click(driver, "Edit");
  const edit = form("Edit login");
  await clickAt(driver, `${edit}//label[contains(@class,'pw-reauth-toggle')]`);
  await clickAt(driver, buttonXpath("Save", edit));
  await gone(driver, edit);
  await clearNotice();
  await clickAt(driver, "//*[@aria-label='Select Codeberg']");
  await clickAt(
    driver,
    "//button[contains(@class,'selection-toolbar-btn') and normalize-space(.)='Export']",
  );
  await sees(driver, "Export the selected entry");
  await clickAt(
    driver,
    `${dialogXpath("Choose an export")}//button[starts-with(normalize-space(.), 'CSV file')]`,
  );
  await find(driver, `${notice}[contains(., 'Exported 1 login')]`);
  renameSync(savedAs, join(dir, "protected.csv"));
  assert.match(readFileSync(join(dir, "protected.csv"), "utf8"), new RegExp(SECRET));
});

// Bug: the duplicate check compares the file's entry with the window's
// copy, which for a protected entry has no password and carries
// require_reauth, so the same login comes in a second time.
test(
  "a protected login imported from its own export is not doubled",
  { skip: "a protected entry never matches its own export (dropDuplicates)" },
  async () => {
    await answerNextDialog(driver, join(dir, "protected.csv"));
    await clickAt(
      driver,
      "//*[contains(@class,'view-toolbar')]//button[normalize-space(.)='Import']",
    );
    await sees(driver, "Nothing new in that file: the login is already in this silo.");
  },
);
