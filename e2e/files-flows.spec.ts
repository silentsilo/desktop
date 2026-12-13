import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/** The unlocked silo on Files, with changes kept (`livefiles`); `extra`
 * adds mock flags. */
async function openFiles(page: Page, extra = "") {
  await page.goto(`/?mock=unlocked&livefiles${extra}`);
  await expect(card(page, "Passport scan.pdf")).toBeVisible();
}

/** A card of the folder on screen, by its exact name. */
function card(page: Page, name: string) {
  return page.locator(".grid-card").filter({ has: page.getByText(name, { exact: true }) });
}

/** Right-click a card, then one of its menu items. */
async function fromMenu(page: Page, name: string, item: string) {
  await card(page, name).click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

async function addMenu(page: Page, item: string) {
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

const toasts = (page: Page) => page.locator(".toast-host");

/** A row of the trash, by the item's exact name. */
function trashRow(page: Page, name: string) {
  return page
    .locator(".trash-row")
    .filter({ has: page.locator(".trash-row-name").getByText(name, { exact: true }) });
}

async function goTo(page: Page, section: RegExp | string) {
  await page.getByRole("navigation").getByRole("button", { name: section }).click();
}

test("a new folder made from the Add menu shows up in the folder", async ({ page }) => {
  await openFiles(page);
  await addMenu(page, "New folder");

  const dialog = page.getByRole("dialog", { name: "New folder" });
  await expect(dialog.getByRole("button", { name: "Create" })).toBeDisabled();
  await dialog.getByLabel("Folder name").fill("Taxes 2026");
  await dialog.getByRole("button", { name: "Create" }).click();

  await expect(toasts(page)).toContainText("Folder created.");
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "Taxes 2026")).toBeVisible();
});

test("files and folders are renamed in place from the context menu", async ({ page }) => {
  await openFiles(page);

  await fromMenu(page, "Passport scan.pdf", "Rename");
  const input = page.locator(".rename-input");
  await expect(input).toHaveValue("Passport scan.pdf");
  await input.fill("Passport 2026.pdf");
  await input.press("Enter");
  await expect(card(page, "Passport 2026.pdf")).toBeVisible();
  await expect(card(page, "Passport scan.pdf")).toHaveCount(0);

  await fromMenu(page, "Photos", "Rename");
  await input.fill("Pictures");
  await input.press("Enter");
  await expect(card(page, "Pictures")).toBeVisible();
  await expect(card(page, "Photos")).toHaveCount(0);
});

test("Escape leaves a rename without changing the name", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Archive 2019.zip", "Rename");
  const input = page.locator(".rename-input");
  await input.fill("Something else.zip");
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(card(page, "Archive 2019.zip")).toBeVisible();
});

test("trashed items leave the folder and come back from the trash", async ({ page }) => {
  await openFiles(page);

  await fromMenu(page, "Archive 2019.zip", "Move to trash");
  await expect(toasts(page)).toContainText("Moved “Archive 2019.zip” to trash.");
  await expect(card(page, "Archive 2019.zip")).toHaveCount(0);

  await fromMenu(page, "Photos", "Move to trash");
  await expect(toasts(page)).toContainText("Moved “Photos” to trash.");
  await expect(card(page, "Photos")).toHaveCount(0);

  await goTo(page, "Trash (6)");
  await expect(page.getByText("6 items, restorable until deleted for good")).toBeVisible();
  const photos = trashRow(page, "Photos");
  await photos.getByRole("button", { name: "Restore" }).click();
  await expect(toasts(page)).toContainText("Restored “Photos”.");
  await expect(photos).toHaveCount(0);

  await page.getByRole("checkbox", { name: "Select Archive 2019.zip" }).check();
  await page.getByRole("checkbox", { name: "Select notes.txt" }).check();
  const bar = page.locator(".trash-selection-bar");
  await expect(bar).toContainText("2 items selected");
  await bar.getByRole("button", { name: "Restore" }).click();
  await expect(toasts(page)).toContainText("Restored 2 items.");
  await expect(page.getByText("3 items, restorable until deleted for good")).toBeVisible();

  await goTo(page, "Files");
  for (const name of ["Photos", "Archive 2019.zip", "notes.txt"]) {
    await expect(card(page, name)).toBeVisible();
  }
});

test("Delete on a selection moves it to the trash", async ({ page }) => {
  await openFiles(page);
  await card(page, "Passport scan.pdf").click();
  await card(page, "Archive 2019.zip").click({ modifiers: ["Control"] });
  await page.keyboard.press("Delete");
  await expect(toasts(page)).toContainText("Moved 2 items to trash.");
  await expect(card(page, "Passport scan.pdf")).toHaveCount(0);
  await expect(card(page, "Archive 2019.zip")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Trash (6)" })).toBeVisible();
});

test("deleting from the trash for good asks first, one item or all", async ({ page }) => {
  await openFiles(page);
  await goTo(page, "Trash (4)");

  await page.getByRole("button", { name: "Delete Old contract.pdf for good" }).click();
  let dialog = page.getByRole("alertdialog", { name: "Delete for good?" });
  await expect(dialog).toContainText(
    "This deletes “Old contract.pdf” for good. It cannot be undone.",
  );
  await dialog.getByRole("button", { name: "Delete for good" }).click();
  await expect(toasts(page)).toContainText("Deleted 1 item for good.");
  await expect(trashRow(page, "Old contract.pdf")).toHaveCount(0);

  // A folder in the selection says its contents go too.
  await page.getByRole("checkbox", { name: "Select Scratch" }).check();
  await page
    .locator(".trash-selection-bar")
    .getByRole("button", { name: "Delete for good" })
    .click();
  dialog = page.getByRole("alertdialog", { name: "Delete for good?" });
  await expect(dialog).toContainText("Everything inside the folder goes too.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(trashRow(page, "Scratch")).toBeVisible();

  await page.getByRole("button", { name: "Empty trash" }).click();
  dialog = page.getByRole("alertdialog", { name: "Empty trash?" });
  await expect(dialog).toContainText("This deletes 3 items for good. It cannot be undone.");
  await dialog.getByRole("button", { name: "Delete for good" }).click();
  await expect(toasts(page)).toContainText("Deleted 3 items for good.");
  await expect(page.getByText("Trash is empty.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Empty trash" })).toBeDisabled();
});

test("added files land in the folder on screen", async ({ page }) => {
  await openFiles(page);
  await addMenu(page, "Add files");
  await expect(toasts(page)).toContainText("Added 1 file.");
  await expect(card(page, "something.txt")).toBeVisible();
});

test("adding a name the folder holds asks to replace or skip", async ({ page }) => {
  await openFiles(page, "&clash");

  await addMenu(page, "Add files");
  let dialog = page.getByRole("alertdialog", { name: "This name is already in the folder" });
  await expect(dialog).toContainText("Already in this folder: something.txt.");
  await expect(dialog).toContainText("What it holds now is kept as an earlier version.");
  await dialog.getByRole("button", { name: "Skip" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "something.txt")).toHaveCount(0);

  await addMenu(page, "Add files");
  dialog = page.getByRole("alertdialog", { name: "This name is already in the folder" });
  await dialog.getByRole("button", { name: "Replace" }).click();
  await expect(toasts(page)).toContainText("Added 1 file.");
  await expect(card(page, "something.txt")).toBeVisible();
});

test("an added folder reports each file as it is encrypted", async ({ page }) => {
  await openFiles(page);
  await addMenu(page, "Add folder");
  const progress = page.locator(".upload-progress");
  await expect(progress).toContainText("Encrypting 2/4: february.pdf");
  await expect(toasts(page)).toContainText("Folder imported.");
  await expect(progress).toHaveCount(0);
  await expect(card(page, "Saved")).toBeVisible();
});

test("Stop ends a folder import part way and keeps what arrived", async ({ page }) => {
  await openFiles(page);
  await addMenu(page, "Add folder");
  const progress = page.locator(".upload-progress");
  await expect(progress).toContainText("Encrypting 1/4: january.pdf");
  await progress.getByRole("button", { name: "Stop" }).click();
  await expect(toasts(page)).toContainText("Stopped. Part of the folder was added.");
  await expect(progress).toHaveCount(0);
  await expect(card(page, "Saved")).toBeVisible();
});

test("Ctrl+V adds the files copied in the system's file manager", async ({ page }) => {
  await openFiles(page);
  await page.keyboard.press("Control+V");
  await expect(toasts(page)).toContainText("Pasted 3 items.");
  for (const name of ["a.bin", "b.bin", "c.bin"]) {
    await expect(card(page, name)).toBeVisible();
  }
});

test("Ctrl+V into names already there asks file by file", async ({ page }) => {
  await openFiles(page, "&clash");
  await page.keyboard.press("Control+V");
  const dialog = page.getByRole("alertdialog", { name: "Some names are already in the folder" });
  await dialog.getByRole("checkbox", { name: "b.bin" }).uncheck();
  await dialog.getByRole("checkbox", { name: "c.bin" }).uncheck();
  await dialog.getByRole("button", { name: "Replace ticked" }).click();
  await expect(toasts(page)).toContainText("Pasted 1 item.");
  await expect(card(page, "a.bin")).toBeVisible();
  await expect(card(page, "b.bin")).toHaveCount(0);
});

test("a file's copy is saved where the save dialog points", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Passport scan.pdf", "Save a copy…");
  await expect(toasts(page)).toContainText("Saved a copy.");
});

test("saving a folder asks before replacing what is on disk", async ({ page }) => {
  await openFiles(page);

  await fromMenu(page, "Invoices", "Save a copy…");
  let dialog = page.getByRole("alertdialog", { name: "Some files are already there" });
  await expect(dialog).toContainText("Invoices\\january.pdf");
  await dialog.getByRole("button", { name: "Save the rest" }).click();
  await expect(toasts(page)).toContainText("Saved 3 files.");

  await fromMenu(page, "Invoices", "Save a copy…");
  dialog = page.getByRole("alertdialog", { name: "Some files are already there" });
  await dialog.getByRole("checkbox", { name: /Replace them instead/ }).check();
  await dialog.getByRole("button", { name: "Save the rest" }).click();
  await expect(toasts(page)).toContainText("Saved 7 files.");
});

test("starring from the menu fills Favourites, and unstarring there empties it", async ({
  page,
}) => {
  await openFiles(page);
  await fromMenu(page, "Archive 2019.zip", "Add to favourites");
  await expect(card(page, "Archive 2019.zip").locator(".grid-card-star")).toBeVisible();

  await goTo(page, "Favourites");
  await expect(page.getByText("2 items from Files")).toBeVisible();
  await page.getByRole("button", { name: "Remove Archive 2019.zip from favourites" }).click();
  await expect(page.getByText("1 item from Files")).toBeVisible();
  await page.getByRole("button", { name: "Remove Passport scan.pdf from favourites" }).click();
  await expect(page.getByText("Nothing starred yet")).toBeVisible();

  await goTo(page, "Files");
  await expect(card(page, "Passport scan.pdf").locator(".grid-card-star")).toHaveCount(0);
});

test("opening a file shows each step until it is handed over", async ({ page }) => {
  await openFiles(page);
  await card(page, "Passport scan.pdf").dblclick();
  const opening = page.locator(".open-progress");
  await expect(opening).toContainText("Downloading Passport scan.pdf");
  await expect(opening).toContainText("Decrypting Passport scan.pdf", { timeout: 8_000 });
  await expect(opening).toContainText("Handing it to its application", { timeout: 8_000 });
  await expect(opening).toHaveCount(0, { timeout: 8_000 });
});

test("Cancel stops a file being opened, without an error", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Archive 2019.zip", "Open");
  const opening = page.locator(".open-progress");
  await expect(opening).toContainText("Downloading Archive 2019.zip");
  await opening.getByRole("button", { name: "Cancel" }).click();
  await expect(opening).toHaveCount(0);
  await expect(page.locator(".toast-error")).toHaveCount(0);
});

test("Move to… lists the silo's folders and moves the file there", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Passport scan.pdf", "Move to…");
  const dialog = page.getByRole("dialog", { name: 'Move "Passport scan.pdf" to…' });
  const folders = dialog.getByRole("listbox", { name: "Folders" });
  // The folder it is in now is shown, not offered.
  await expect(folders.getByRole("option", { name: "Personal" })).toBeDisabled();
  await expect(folders.getByRole("option", { name: "2025" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Move here" })).toBeDisabled();

  await folders.getByRole("option", { name: "Invoices" }).click();
  await dialog.getByRole("button", { name: "Move here" }).click();
  await expect(toasts(page)).toContainText("Moved 1 item to Invoices.");
  await expect(card(page, "Passport scan.pdf")).toHaveCount(0);
});

test("moving onto a name already there can leave that one behind", async ({ page }) => {
  await openFiles(page, "&clash");
  await fromMenu(page, "Passport scan.pdf", "Move to…");
  const picker = page.getByRole("dialog", { name: 'Move "Passport scan.pdf" to…' });
  await picker.getByRole("option", { name: "Invoices" }).click();
  await picker.getByRole("button", { name: "Move here" }).click();

  const ask = page.getByRole("alertdialog", { name: 'Invoices has "Passport scan.pdf" already' });
  await expect(ask).toContainText("Nothing is replaced.");
  await ask.getByRole("checkbox", { name: "Leave that one where it is" }).check();
  await ask.getByRole("button", { name: "Move" }).click();
  await expect(toasts(page)).toContainText(
    'Left "Passport scan.pdf" where it was: Invoices has one already.',
  );
  await expect(card(page, "Passport scan.pdf")).toBeVisible();
});

test("the address bar steps back up to the silo's root", async ({ page }) => {
  await openFiles(page);
  await card(page, "Invoices").dblclick();
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await page
    .getByLabel("Address bar")
    .getByRole("button", { name: "Personal", exact: true })
    .click();
  await expect(card(page, "Passport scan.pdf")).toBeVisible();
});

test("an earlier version of a file is saved out as a copy", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Passport scan.pdf", "Info");
  const versions = page.getByRole("region", { name: "Earlier versions" });
  await versions.getByRole("button", { name: "Save a copy" }).first().click();
  await expect(toasts(page)).toContainText("Saved a copy.");
});

test("an auto-import folder is added, checked at once, and stopped", async ({ page }) => {
  await openFiles(page);
  await goTo(page, "Settings");
  await page.getByRole("button", { name: "Auto-import folders", exact: true }).click();
  await expect(page.getByText("C:\\Users\\alex\\Documents\\Taxes")).toBeVisible();

  await page.getByRole("button", { name: "Add a folder to import" }).click();
  const row = page.locator(".key-list-item").filter({ hasText: "D:\\Saved" });
  await expect(row).toContainText("Copied into /Saved");
  await expect(page.getByText("3 files copied in, 1 could not be read")).toBeVisible();

  await row.getByRole("button", { name: "Stop importing" }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText("C:\\Users\\alex\\Documents\\Taxes")).toBeVisible();
});

test("keeping a full copy here says what happens next", async ({ page }) => {
  await openFiles(page);
  await goTo(page, "Settings");
  await page.getByRole("button", { name: "Backup", exact: true }).click();
  const box = page.getByRole("checkbox", { name: /Keep a full copy on this computer/ });
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(toasts(page)).toContainText(
    "This computer will download anything it is missing in the background.",
  );
  await expect(box).toBeChecked();
});
