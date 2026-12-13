import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// Silos, unlocking, joining, keys and the app-wide settings, walked the way
// a person walks them: through the picker, the unlock screen and Settings.

const CODE = "ABCDEFGHJKMNPQRSTVWXYZ0123456789";

/** Typed box by box, as someone copying it off the paper does. */
async function typeCode(page: Page) {
  await page.getByRole("textbox", { name: "Group 1 of 8" }).click();
  await page.keyboard.type(CODE);
}

async function openSettings(page: Page, section: string) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: section, exact: true }).click();
}

/** What the tray sends when Quit is chosen there, outside the window. */
async function quitFromTray(page: Page) {
  await page.evaluate(() =>
    (
      window as unknown as { __SILENTSILO_MOCK_EMIT__: (e: string, p: unknown) => void }
    ).__SILENTSILO_MOCK_EMIT__("quit-requested", null),
  );
}

test.describe("the picker", () => {
  test("a silo left unlocked opens without a key, and Switch silo returns to the list", async ({
    page,
  }) => {
    await page.goto("/?mock=reopen");
    await page.getByRole("button", { name: /^Personal/ }).click();
    await expect(page.getByText("Invoices")).toBeVisible();

    await page.locator(".sidebar-silo").click();
    await expect(page.getByRole("heading", { name: "Your silos" })).toBeVisible();
    // Stepping out does not lock it.
    await expect(page.locator(".silo-open-badge")).toHaveText("unlocked");
  });

  test("a silo folder already on disk is added to the list", async ({ page }) => {
    await page.goto("/?mock=picker");
    await expect(page.getByRole("button", { name: /^Saved/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Add a folder from this computer" }).click();
    await expect(page.getByRole("button", { name: /^Saved/ })).toBeVisible();
    await expect(page.getByText("D:\\Saved", { exact: true })).toBeVisible();
  });

  test("a folder with no silo in it is refused and named", async ({ page }) => {
    await page.goto("/?mock=picker&notasilo");
    await page.getByRole("button", { name: "Add a folder from this computer" }).click();
    await expect(page.getByText("D:\\Saved does not look like a silo.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Saved/ })).toHaveCount(0);
  });
});

test.describe("unlocking", () => {
  test("the recovery code opens the silo when the key is lost", async ({ page }) => {
    await page.goto("/?mock=unlock");
    await page.getByRole("button", { name: "Lost your key? Use your recovery code" }).click();
    await typeCode(page);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("Invoices")).toBeVisible();
  });

  test("a wrong unlock password is refused, the right one opens", async ({ page }) => {
    await page.goto("/?mock=unlock&password");
    await expect(
      page.getByText("The password you chose for this silo.", { exact: false }),
    ).toBeVisible();
    const field = page.getByLabel("Unlock password");

    await field.fill("wrong");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("That password does not open this silo.")).toBeVisible();

    await field.fill("velvet-orbit-mango-tundra");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("Invoices")).toBeVisible();
    // No key on this computer, and Windows Hello could be one.
    await expect(page.getByText("Unlock faster and safer with Windows Hello")).toBeVisible();
  });

  test("a damaged local copy is rebuilt from storage with the recovery code", async ({ page }) => {
    await page.goto("/?mock=unlock&corrupt");
    await page.getByRole("button", { name: "Unlock" }).click();

    const ask = page.getByRole("alertdialog", { name: "Rebuild this computer's copy?" });
    await expect(
      ask.getByText("Changes that never reached backup storage are lost."),
    ).toBeVisible();
    await ask.getByRole("button", { name: "Enter the recovery code" }).click();

    await expect(page.getByRole("button", { name: "Rebuild and unlock" })).toBeDisabled();
    await typeCode(page);
    await page.getByRole("button", { name: "Rebuild and unlock" }).click();

    await expect(page.getByText("This silo was rebuilt from backup storage.")).toBeVisible();
    await expect(page.getByText("Invoices")).toBeVisible();
  });

  test("a code typed on a damaged copy offers the rebuild with that same code", async ({
    page,
  }) => {
    await page.goto("/?mock=unlock&corrupt");
    await page.getByRole("button", { name: "Lost your key? Use your recovery code" }).click();
    await typeCode(page);
    await page.getByRole("button", { name: "Unlock" }).click();

    const ask = page.getByRole("alertdialog", { name: "Rebuild this computer's copy?" });
    await expect(ask.getByText("with the code you entered", { exact: false })).toBeVisible();
    await ask.getByRole("button", { name: "Rebuild from backup storage" }).click();

    await expect(page.getByText("This silo was rebuilt from backup storage.")).toBeVisible();
    // Opened afterwards, not left on the code screen over an open silo.
    await expect(page.getByText("Invoices")).toBeVisible();
    await expect(page.getByRole("button", { name: "Unlock" })).toHaveCount(0);
  });

  test("the password screen leads to the recovery code too", async ({ page }) => {
    await page.goto("/?mock=unlock&password");
    await page.getByRole("button", { name: "Forgot the password? Use your recovery code" }).click();
    await typeCode(page);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("Invoices")).toBeVisible();
  });

  test("Lock closes the silo and asks for the key again", async ({ page }) => {
    await page.goto("/?mock=unlock");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText("Invoices")).toBeVisible();

    await page.getByRole("button", { name: "Lock silo" }).click();
    await expect(page.getByText("Windows will show its own prompt.")).toBeVisible();
    await expect(page.getByText("Invoices")).toHaveCount(0);
  });
});

test.describe("setting up from backup storage", () => {
  async function lookInFolder(page: Page) {
    await page.getByRole("button", { name: "Set up from backup storage" }).click();
    await page.getByRole("button", { name: "Browse" }).click();
    await page.getByRole("button", { name: "See what is there" }).click();
  }

  test("with a key the storage names", async ({ page }) => {
    await page.goto("/?mock=picker");
    await lookInFolder(page);
    await expect(page.getByText("Found a silo. Keys that can open it: YubiKey 5C.")).toBeVisible();
    // Named after the folder unless named here.
    await expect(page.getByPlaceholder("Saved")).toBeVisible();

    await page.getByRole("button", { name: "Set up on this computer" }).click();
    await expect(page.getByText("This computer is set up from backup storage.")).toBeVisible();
    await expect(page.getByText("Invoices")).toBeVisible();
    await expect(page.locator(".sidebar-silo")).toContainText("Saved");
  });

  test("with the recovery code, under the name given", async ({ page }) => {
    // First run: the same way in, offered under the create form.
    await page.goto("/?mock=empty");
    await lookInFolder(page);
    await page.getByLabel("Call this silo").fill("Family");
    await page.getByRole("button", { name: "No key left? Use your recovery code instead" }).click();

    const setUp = page.getByRole("button", { name: "Set up on this computer" });
    await expect(setUp).toBeDisabled();
    await typeCode(page);
    await setUp.click();

    await expect(page.getByText("This computer is set up from backup storage.")).toBeVisible();
    await expect(page.locator(".sidebar-silo")).toContainText("Family");
  });

  test("with the unlock password, which is cleared after a wrong try", async ({ page }) => {
    await page.goto("/?mock=picker&password");
    await lookInFolder(page);
    await expect(page.getByText("It also has an unlock password.")).toBeVisible();
    await page.getByRole("button", { name: "Set up with the unlock password" }).click();

    const field = page.getByLabel("Unlock password");
    await field.fill("wrong");
    await page.getByRole("button", { name: "Set up on this computer" }).click();
    await expect(page.getByText("That password does not open this silo.")).toBeVisible();
    await expect(field).toHaveValue("");

    await field.fill("velvet-orbit-mango-tundra");
    await page.getByRole("button", { name: "Set up on this computer" }).click();
    await expect(page.getByText("This computer is set up from backup storage.")).toBeVisible();
    await expect(page.getByText("Invoices")).toBeVisible();
  });
});

test.describe("keys", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Unlocking");
    await expect(page.getByText("YubiKey 5C", { exact: true })).toBeVisible();
  });

  test("a security key is added under the label typed", async ({ page }) => {
    await page.getByPlaceholder("Label (optional)").fill("Spare key");
    await page.getByRole("button", { name: "Add security key" }).click();
    await expect(page.getByText("Added “Spare key”. That key can unlock this silo.")).toBeVisible();
    await expect(page.locator(".key-list").getByText("Spare key", { exact: true })).toBeVisible();
  });

  test("a key is renamed in place", async ({ page }) => {
    const row = page.locator(".key-list-item", { hasText: "YubiKey 5C" });
    await row.getByRole("button", { name: "Rename" }).click();
    await page.getByLabel("Name for YubiKey 5C").fill("Office key");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Key renamed.")).toBeVisible();
    await expect(page.locator(".key-list").getByText("Office key", { exact: true })).toBeVisible();
  });

  test("removing a key asks first, then takes it off the list", async ({ page }) => {
    const row = page.locator(".key-list-item", { hasText: "YubiKey 5C" });
    await row.getByRole("button", { name: "Remove" }).click();
    const ask = page.getByRole("alertdialog", { name: "Remove this key?" });
    await expect(ask.getByText("It stops opening this silo.", { exact: false })).toBeVisible();
    await ask.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("Key removed.")).toBeVisible();
    await expect(page.locator(".key-list").getByText("YubiKey 5C")).toHaveCount(0);
  });

  test("a phone is added once Bluetooth is seen to be on", async ({ page }) => {
    await page.getByRole("button", { name: "Add a phone" }).click();
    await expect(page.getByRole("heading", { name: "Your phone as the key" })).toBeVisible();
    await expect(page.locator(".is-good", { hasText: "On" })).toBeVisible();
    await page.getByRole("button", { name: "Add the phone" }).click();
    await expect(page.getByText("Phone added.")).toBeVisible();
  });

  test("with Bluetooth off the phone cannot be added, and says how to fix it", async ({ page }) => {
    await page.goto("/?mock=unlocked&btoff");
    await openSettings(page, "Unlocking");
    await page.getByRole("button", { name: "Add a phone" }).click();
    await expect(
      page.getByText("Bluetooth is off on this computer", { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Add the phone" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  });
});

test("a security key's PIN is asked in the app, and a wrong one says so", async ({ page }) => {
  await page.goto("/?mock=unlocked&keypin&os=linux");
  await openSettings(page, "Unlocking");
  await page.getByRole("button", { name: "Add security key" }).click();

  const pin = page.getByRole("alertdialog", { name: "Security key PIN" });
  await expect(pin.getByText("Enter the PIN of your security key", { exact: false })).toBeVisible();
  await pin.getByLabel("Security key PIN").fill("0000");
  await pin.getByRole("button", { name: "Continue" }).click();
  await expect(pin.getByText("That PIN was wrong.", { exact: false })).toBeVisible();

  await pin.getByLabel("Security key PIN").fill("2468");
  await pin.getByRole("button", { name: "Continue" }).click();
  await expect(pin).toBeHidden();
  await expect(page.getByText("Security key added.")).toBeVisible();
});

test.describe("the unlock password", () => {
  test("is added after the strength check, with a warning ticked for a weak one", async ({
    page,
  }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Unlocking");
    await expect(
      page.getByText("This silo has no unlock password. It opens with its keys."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Add a password" }).click();

    await page.getByLabel("New unlock password").fill("short");
    await expect(page.getByText("Too easy to guess", { exact: false })).toBeVisible();

    await page.getByLabel("New unlock password").fill("orbit-mango");
    await page.getByLabel("Type it again").fill("orbit-mango");
    await expect(page.getByText("Accepted with a warning", { exact: false })).toBeVisible();
    const use = page.getByRole("button", { name: "Use this password" });
    await expect(use).toBeDisabled();
    await page.getByText("I understand. Use this password.").click();
    await use.click();

    await expect(
      page.getByText("Unlock password set. Your other devices get it at their next sync."),
    ).toBeVisible();
    await expect(page.getByText(/^Set on /)).toBeVisible();
  });

  test("is removed after it is typed again, and a cancel changes nothing", async ({ page }) => {
    // Opened with the password and no key here: removing it asks for it.
    await page.goto("/?mock=unlocked&password");
    await openSettings(page, "Unlocking");
    await page.getByRole("button", { name: "Remove password" }).click();
    await expect(page.getByText("Remove the unlock password?")).toBeVisible();
    await page.getByRole("button", { name: "Remove password" }).click();

    const confirm = page.getByRole("dialog", { name: "Confirm with your unlock password" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await expect(page.getByText("Unlock password removed.")).toHaveCount(0);

    await page.getByRole("button", { name: "Remove password" }).click();
    await confirm.getByLabel("Unlock password").fill("velvet-orbit-mango-tundra");
    await confirm.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByText("Unlock password removed.")).toBeVisible();
    await expect(
      page.getByText("This silo has no unlock password. It opens with its keys."),
    ).toBeVisible();
  });
});

test.describe("this silo's settings", () => {
  test("renaming the silo changes its name everywhere it is shown", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Overview");
    await page.getByLabel("Silo name").fill("Home");
    await page.getByRole("button", { name: "Rename" }).click();
    await expect(page.getByText("Renamed.")).toBeVisible();
    await expect(page.locator(".sidebar-silo")).toContainText("Home");
  });

  test("Switch silo in Settings goes back to the picker", async ({ page }) => {
    await page.goto("/?mock=reopen");
    await page.getByRole("button", { name: /^Personal/ }).click();
    await openSettings(page, "Overview");
    await page.getByRole("button", { name: "Switch silo" }).click();
    await expect(page.getByRole("heading", { name: "Your silos" })).toBeVisible();
  });

  test("the silo's own auto-lock is kept and named on the Lock button", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Unlocking");
    const select = page.getByLabel("Lock Personal after");
    await expect(select).toHaveValue("5");
    await select.selectOption("15");
    await expect(select).toHaveValue("15");
    await expect(page.getByRole("button", { name: "Lock silo" })).toHaveAttribute(
      "data-tooltip",
      "Lock silo. It also locks by itself after 15 min unused.",
    );
  });

  test("a device is given a name", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Devices");
    const row = page.locator(".key-list-item", { hasText: "HOME-DESKTOP" });
    await row.getByRole("button", { name: "Rename" }).click();
    await page.getByLabel("Name for device d0000000").fill("Desk at home");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(
      page.locator(".key-list").getByText("Desk at home", { exact: true }),
    ).toBeVisible();
  });

  test("turning off the recovery code asks first and then says it is off", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Advanced");
    await page.getByRole("button", { name: "Turn off the recovery code" }).click();
    const ask = page.getByRole("alertdialog", { name: "Turn off the recovery code?" });
    await ask.getByRole("button", { name: "Turn off recovery" }).click();
    await expect(page.getByText("Recovery code turned off.")).toBeVisible();
    // Nothing left to turn off.
    await expect(page.getByRole("heading", { name: "Turn off the recovery code" })).toHaveCount(0);
    await page.getByRole("button", { name: "Recovery code", exact: true }).click();
    await expect(page.getByText("No recovery code yet.", { exact: false })).toBeVisible();
  });
});

test.describe("replacing the encryption key", () => {
  test("asks first, then shows the new recovery code once", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "Advanced");
    await page.getByRole("button", { name: "Replace the encryption key" }).click();
    await page
      .getByRole("alertdialog", { name: "Replace the encryption key?" })
      .getByRole("button", { name: "Replace the encryption key" })
      .click();

    await expect(page.getByText("Your new recovery code")).toBeVisible();
    await expect(page.getByRole("group", { name: "Recovery code" })).toContainText("11112222");
    await expect(
      page.getByText("Keys that no longer open this silo: Backup key.", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "I've written it down" }).click();
    await expect(page.getByText("Your new recovery code")).toHaveCount(0);
  });

  test("keeping the unlock password needs it typed before anything starts", async ({ page }) => {
    await page.goto("/?mock=unlocked&password");
    await openSettings(page, "Advanced");
    await expect(page.getByRole("checkbox", { name: /^Keep the unlock password/ })).toBeChecked();
    const replace = page.getByRole("button", { name: "Replace the encryption key" });
    await expect(replace).toBeDisabled();

    await page.getByLabel("Unlock password", { exact: true }).fill("velvet-orbit-mango-tundra");
    await replace.click();
    await page
      .getByRole("alertdialog", { name: "Replace the encryption key?" })
      .getByRole("button", { name: "Replace the encryption key" })
      .click();
    await expect(page.getByText("Your new recovery code")).toBeVisible();
  });

  test("a change that stopped half way is finished with a key", async ({ page }) => {
    await page.goto("/?mock=unlocked&rotating");
    await openSettings(page, "Unlocking");
    await page.getByRole("button", { name: "Finish it under Advanced" }).click();
    await expect(
      page.getByText("Replacing the encryption key stopped before it finished.", {
        exact: false,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Finish with YubiKey 5C" }).click();

    await expect(page.getByText("Your new recovery code")).toBeVisible();
    await expect(
      page.getByText("Encryption key replaced. Unlock again with the key you just used."),
    ).toBeVisible();
    await page.getByRole("button", { name: "I've written it down" }).click();
    await expect(
      page.getByRole("heading", { name: "Finish replacing the encryption key" }),
    ).toHaveCount(0);
  });
});

test("looking at storage before choosing a folder says what is missing", async ({ page }) => {
  await page.goto("/?mock=picker");
  await page.getByRole("button", { name: "Set up from backup storage" }).click();
  // Nothing picked: the check says what is missing instead of asking storage.
  await page.getByRole("button", { name: "See what is there" }).click();
  await expect(page.getByText(/^Still needed:/)).toBeVisible();
});

test.describe("app settings", () => {
  test("screen capture protection can be turned off for a call", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await openSettings(page, "General");
    const capture = page.getByRole("switch", {
      name: "Hide the window from screenshots and screen sharing",
    });
    await expect(capture).toBeChecked();
    await page.getByText("Hide the window from screenshots and screen sharing").click();
    await expect(capture).not.toBeChecked();
  });

  test("starting at sign-in is a switch the OS is asked about", async ({ page }) => {
    await page.goto("/?mock=unlocked&autostart");
    await openSettings(page, "General");
    const autostart = page.getByRole("switch", { name: /^Start SilentSilo when I/ });
    await expect(autostart).not.toBeChecked();
    await page.getByText(/^Start SilentSilo when I/).click();
    await expect(autostart).toBeChecked();
  });

  test("without a keyring, storage passwords go to a private file only when allowed", async ({
    page,
  }) => {
    await page.goto("/?mock=unlocked&nokeyring&os=linux");
    await openSettings(page, "General");
    const file = page.getByRole("switch", { name: "Keep storage passwords in a private file" });
    await expect(file).not.toBeChecked();
    await page.getByText("Keep storage passwords in a private file").click();
    await expect(file).toBeChecked();
  });
});

test.describe("exporting passwords asks for a key first", () => {
  async function exportToKeePass(page: Page) {
    await page.getByRole("button", { name: "Passwords", exact: true }).click();
    await page.getByRole("button", { name: "Export all" }).click();
    await page
      .getByRole("dialog", { name: "Choose an export" })
      .getByRole("button", { name: /KeePass file/ })
      .click();
  }

  test("and goes on to the file's password once confirmed", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await exportToKeePass(page);
    await expect(page.getByText("Protect the KeePass file")).toBeVisible();
  });

  test("and stops, saying why, when the key is not confirmed", async ({ page }) => {
    await page.goto("/?mock=unlocked&nokeytouch");
    await exportToKeePass(page);
    await expect(page.getByRole("alert")).toContainText("prompt was cancelled");
    await expect(page.getByText("Protect the KeePass file")).toHaveCount(0);
  });
});

test.describe("quitting from the tray", () => {
  test("with nothing running, the app quits without asking", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await expect(page.getByText("Invoices")).toBeVisible();
    const quit = page.waitForEvent("console", (m) => m.text() === "[mock-call] app_quit");
    await quitFromTray(page);
    await quit;
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  });

  test("with a file opening, it names the work and asks first", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await page.getByText("Passport scan.pdf").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open" }).click();
    await quitFromTray(page);

    const ask = page.getByRole("alertdialog", { name: "Quit while this runs?" });
    await expect(
      ask.getByText("Still running: Opening Passport scan.pdf.", { exact: false }),
    ).toBeVisible();
    const quit = page.waitForEvent("console", (m) => m.text() === "[mock-call] app_quit");
    await ask.getByRole("button", { name: "Quit anyway" }).click();
    await quit;
  });
  test("cancelling keeps the app and the work going", async ({ page }) => {
    const calls: string[] = [];
    page.on("console", (m) => calls.push(m.text()));
    await page.goto("/?mock=unlocked");
    await page.getByText("Passport scan.pdf").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open" }).click();
    await quitFromTray(page);

    const ask = page.getByRole("alertdialog", { name: "Quit while this runs?" });
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
    await expect(page.getByText("Opening Passport scan.pdf").first()).toBeVisible();
    expect(calls).not.toContain("[mock-call] app_quit");
  });
});
