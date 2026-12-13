import { test, expect, type Page } from "./fixtures";

// Backup destinations, cloud accounts, the storage checks and the activity
// log, walked the way a user reaches them: Settings, then the page, then
// the buttons on it.

async function openSettings(page: Page, url: string, section: string) {
  await page.goto(url);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: section, exact: true }).click();
}

/** Typed into the first box, spilling into the rest as a person types it. */
async function typeCode(page: Page) {
  await page
    .getByRole("textbox", { name: "Group 1 of 8" })
    .pressSequentially("ABCDEFGHJKMNPQRSTVWXYZ234567889A");
}

const copies = (page: Page) => page.locator(".copies-list");
const row = (page: Page, name: string | RegExp) =>
  copies(page).locator(".copies-item").filter({ hasText: name });

test.describe("backup destinations", () => {
  test.beforeEach(async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Backup");
    await expect(page.getByRole("heading", { name: "Backup destinations" })).toBeVisible();
  });

  test("a folder destination is added and shows up as not written to yet", async ({ page }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByLabel("What to call it").fill("Kitchen NAS");
    await page.getByRole("radio", { name: /Drive or NAS folder/ }).click();
    await page.getByPlaceholder("\\\\nas\\backups\\silentsilo").fill("\\\\kitchen\\silo");
    await page.getByRole("button", { name: "Add this destination" }).click();

    const added = row(page, "Kitchen NAS");
    await expect(added).toBeVisible();
    await expect(added.getByText("Not written to yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add this destination" })).toHaveCount(0);
  });

  test("an empty form says what is still needed instead of adding", async ({ page }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByRole("radio", { name: /Drive or NAS folder/ }).click();
    await page.getByRole("button", { name: "Add this destination" }).click();
    await expect(page.getByText("Still needed: folder.")).toBeVisible();
  });

  test("a never-delete copy asks the place about deletion and warns when it only versions", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByLabel("What to call it").fill("Cold bucket");
    await page.getByRole("radio", { name: /S3 bucket/ }).click();
    await page.getByLabel("Endpoint").fill("https://s3.example.com");
    await page.getByLabel("Bucket", { exact: true }).fill("silo-archive");
    await page.getByLabel("Access key ID").fill("test-key-id");
    await page.getByLabel("Secret access key").fill("test-secret");
    await page.getByRole("checkbox", { name: /Never-delete copy/ }).check();
    await expect(page.getByText(/This bucket has versioning but no object lock/)).toBeVisible();

    await page.getByRole("button", { name: "Add this destination" }).click();
    const added = row(page, "Cold bucket");
    await expect(added.getByText("never deletes")).toBeVisible();
    await expect(added.getByText(/SilentSilo does not delete anything here/)).toBeVisible();
  });

  test("an SFTP server's key is fetched, shown, and pinned once accepted", async ({ page }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByRole("radio", { name: /SFTP server/ }).click();
    const identity = page.getByRole("button", { name: "Check the server's identity" });
    await expect(identity).toBeDisabled();
    await page.getByPlaceholder("nas.example.com").fill("nas.home.lan");
    await identity.click();

    await expect(
      page.getByText("SHA256:uNiVSAcO9Rr8P5x0hLwq3ZfJmT7kEbN2yGdX1aQvCsI"),
    ).toBeVisible();
    await expect(page.getByText(/Compare this with the server itself/)).toBeVisible();
    await page.getByRole("button", { name: "This is my server" }).click();
    await expect(page.getByText(/connects only to a server with this key/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  });

  test("a cloud destination signs in through the browser and is added with its account", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    // Only the providers this build has client details for are offered.
    for (const name of ["OneDrive", "Dropbox", "Google Drive", "iCloud Drive"]) {
      await expect(page.getByRole("radio", { name, exact: true })).toBeVisible();
    }
    await page.getByRole("radio", { name: "OneDrive", exact: true }).click();
    await page.getByRole("button", { name: "Connect OneDrive" }).click();
    await expect(page.getByText(/Finish signing in to OneDrive in your browser/)).toBeVisible();
    await expect(page.getByText("Connected as sam@outlook.com, 812 GB free")).toBeVisible();
    await expect(page.getByLabel("Folder name")).toHaveValue("Personal");
    await page.getByRole("button", { name: "Add this destination" }).click();

    const added = row(page, "sam@outlook.com");
    await expect(added).toBeVisible();
    await expect(added.getByText("OneDrive")).toBeVisible();
  });

  test("cancelling a cloud sign-in stops it and says so", async ({ page }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByRole("radio", { name: "Dropbox", exact: true }).click();
    await page.getByRole("button", { name: "Connect Dropbox" }).click();
    await page.locator(".copies-add").getByRole("button", { name: "Cancel" }).first().click();
    await expect(page.getByText("The sign-in was stopped.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect Dropbox" })).toBeVisible();
  });

  test("a finished sign-in the form never saved is let go on Cancel", async ({ page }) => {
    const discarded = page.waitForEvent("console", (m) =>
      m.text().startsWith("[mock-call] cloud_discard_sign_in"),
    );
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByRole("radio", { name: "Google Drive", exact: true }).click();
    await page.getByRole("button", { name: "Connect Google Drive" }).click();
    await expect(page.getByText(/Connected as sam@gmail.com/)).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    await discarded;
    await expect(page.getByRole("button", { name: "Add a backup destination" })).toBeVisible();
    await expect(row(page, "sam@gmail.com")).toHaveCount(0);
  });

  test("iCloud Drive says whether SilentSilo's folder is on this computer", async ({ page }) => {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page.getByRole("radio", { name: "iCloud Drive", exact: true }).click();
    await expect(
      page.getByText("SilentSilo's folder in iCloud Drive is on this computer."),
    ).toBeVisible();
    await expect(page.getByLabel("Folder name")).toBeVisible();
  });

  test("editing a destination saves its new name", async ({ page }) => {
    await row(page, "External disk, office").getByRole("button", { name: "Edit" }).click();
    const name = page.locator(".copies-item .copies-add").getByLabel("What to call it");
    await expect(name).toHaveValue("External disk, office");
    await name.fill("Office safe");
    await page.getByRole("button", { name: "Save changes" }).click();

    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(row(page, "Office safe")).toBeVisible();
    await expect(row(page, "External disk, office")).toHaveCount(0);
  });

  test("removing a destination asks first, then takes it off the list", async ({ page }) => {
    await row(page, "External disk, office").getByRole("button", { name: "Remove" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Remove this destination?" });
    await expect(
      dialog.getByText(/stops receiving this silo. Nothing there is deleted/),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Remove" }).click();

    await expect(dialog).toBeHidden();
    await expect(row(page, "External disk, office")).toHaveCount(0);
    await expect(row(page, "D:\\Backups\\SilentSilo")).toBeVisible();
  });

  test("filling a stale destination copies everything and brings it up to date", async ({
    page,
  }) => {
    const office = row(page, "External disk, office");
    await expect(office.getByText("Last written 2 months ago")).toBeVisible();
    await office.getByRole("button", { name: "Fill" }).click();

    await expect(page.getByText("Copying from “D:\\Backups\\SilentSilo”.")).toBeVisible();
    await expect(office.getByText("Being filled from another destination")).toBeVisible();
    await expect(page.getByText(/Copying: \d+ of 500 items/)).toBeVisible();
    await expect(page.getByText("Copied 412 items.")).toBeVisible({ timeout: 10_000 });
    await expect(office.getByText("Up to date")).toBeVisible();
  });

  test("a fill can be stopped, and what was copied stays", async ({ page }) => {
    const office = row(page, "External disk, office");
    await office.getByRole("button", { name: "Fill" }).click();
    await office.getByRole("button", { name: "Stop" }).click();
    await expect(
      page.getByText("Stopped. What was copied stays there. Run it again to carry on."),
    ).toBeVisible();
    await expect(office.getByRole("button", { name: "Fill" })).toBeEnabled();
  });

  test("a cloud destination that stopped being written can be signed in again", async ({
    page,
  }) => {
    const drive = row(page, "a.rather.long.mailbox.name@example.com");
    await expect(drive.getByText("Not written to yet")).toBeVisible();
    await drive.getByRole("button", { name: "Sign in again" }).click();
    await expect(page.getByText("Signed in to Google Drive again.")).toBeVisible();
  });
});

test.describe("setting a silo up from backup storage", () => {
  test("a cloud account lists the silos it holds", async ({ page }) => {
    await page.goto("/?mock=picker");
    await page.getByRole("button", { name: "Set up from backup storage" }).click();
    await page.getByRole("radio", { name: "Google Drive", exact: true }).click();
    await page.getByRole("button", { name: "Connect Google Drive" }).click();

    await expect(page.getByText(/Connected as sam@gmail.com/)).toBeVisible();
    const folder = page.getByLabel("Silo folder");
    await expect(folder).toHaveValue("Silo");
    await expect(
      page.getByText("The folders in the SilentSilo folder of your Google Drive."),
    ).toBeVisible();
  });
});

test.describe("checking the backup", () => {
  test("a quick check reads each copy and reports it sound", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Backup");
    await page.getByRole("button", { name: "Quick check" }).click();
    await expect(
      page.getByText("No problems found. Changes checked: 1284. Files checked: 312."),
    ).toBeVisible();
    await expect(
      page.getByText("A check covers only the moment it ran.", { exact: false }),
    ).toBeVisible();
  });

  test("reading every file back names the damage and what it repaired", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked&rotten", "Backup");
    await page.getByRole("button", { name: "Read every file back" }).click();
    await expect(page.getByText("Repaired 1 file from a good copy.")).toBeVisible();
    await expect(page.getByText("1 file is damaged.", { exact: false })).toBeVisible();
    await expect(
      page.getByText("blobs/9f2c.sslo: content does not match the hash recorded for it"),
    ).toBeVisible();
    await expect(page.getByText(/could not be repaired/)).toBeVisible();
  });

  test("a running check shows progress and can be stopped", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked&slowcheck", "Backup");
    await page.getByRole("button", { name: "Quick check" }).click();
    await expect(page.getByText(/External disk, office: \d+ of 310/)).toBeVisible();
    await page.locator("#backup-check").getByRole("button", { name: "Stop" }).click();
    await expect(page.getByText("Stopped. Any repair already made stays.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Quick check" })).toBeEnabled();
  });

  test("a trial recovery with the code rebuilds and matches", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Recovery code");
    await expect(page.getByRole("heading", { name: "Test a recovery" })).toBeVisible();
    const run = page.getByRole("button", { name: "Try a recovery now" });
    await expect(run).toBeDisabled();
    await typeCode(page);
    await run.click();
    await expect(
      page.getByText(
        "Recovery works. Your code and backup storage rebuilt 318 folders and files, and “/notes.txt” opened and matched.",
      ),
    ).toBeVisible();
    // The code leaves the screen once it has done its job.
    await expect(page.getByRole("textbox", { name: "Group 1 of 8" })).toHaveValue("");
  });

  test("a trial recovery that does not match says why", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked&norestore", "Recovery code");
    await typeCode(page);
    await page.getByRole("button", { name: "Try a recovery now" }).click();
    await expect(page.getByText(/The rebuild does not match what you have/)).toBeVisible();
    await expect(page.getByText(/changes that have not reached backup storage yet/)).toBeVisible();
  });

  test("a trial recovery can be stopped while it downloads", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked&slowcheck", "Recovery code");
    const section = page.locator(".panel-section").filter({ hasText: "Test a recovery" });
    await typeCode(page);
    await page.getByRole("button", { name: "Try a recovery now" }).click();
    await expect(page.getByText(/Downloading this silo's changes: \d+ of 400/)).toBeVisible();
    await section.getByRole("button", { name: "Stop" }).click();
    await expect(page.getByRole("button", { name: "Try a recovery now" })).toBeVisible();
    // Stopping is the user's choice: nothing is reported as failed.
    await expect(section.locator(".is-error")).toHaveCount(0);
  });
});

test.describe("keeping this computer in step", () => {
  test("files only in backup storage are downloaded on request", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Backup");
    await page.getByRole("button", { name: "Download everything" }).click();
    await expect(page.getByText("1 file downloaded.")).toBeVisible();
  });

  test("a computer away too long is offered a rebuild from the snapshot", async ({ page }) => {
    await page.goto("/?mock=unlocked&behind");
    await page.getByRole("button", { name: "Sync now" }).first().click();
    const dialog = page.getByRole("alertdialog", { name: "This computer is out of step" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Set up again" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("This computer is back in step with the silo.")).toBeVisible();
  });

  test("coming back online asks the copies resting after a failure to try now", async ({
    page,
    context,
  }) => {
    await page.goto("/?mock=unlocked");
    await expect(page.getByText("Invoices")).toBeVisible();
    const asked = page.waitForEvent("console", (m) =>
      m.text().startsWith("[mock-call] sync_user_here"),
    );
    await context.setOffline(true);
    await context.setOffline(false);
    await asked;
  });
});

test.describe("silo report", () => {
  test("the picker shows what a silo looks like on disk without opening it", async ({ page }) => {
    await page.goto("/?mock=picker");
    await page.getByRole("button", { name: "About Personal" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(/What this silo looks like on disk/)).toBeVisible();
    await expect(dialog.getByText("8f14e45f-ceea-467a-9575-8bd3f1a2c4d5")).toBeVisible();
    await expect(
      dialog.getByText(/3 enrolled · 1 sealed to a computer · 2 portable · 1 retired/),
    ).toBeVisible();
  });
});

test.describe("activity log", () => {
  test("the setting turns recording off and back on", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Devices");
    const record = page.getByRole("switch", { name: "Record activity" });
    await expect(record).toBeChecked();
    await record.click();
    await expect(record).not.toBeChecked();
    await record.click();
    await expect(record).toBeChecked();
  });

  test("an organisation's log is started with a retention, changed, and expired", async ({
    page,
  }) => {
    await openSettings(page, "/?mock=unlocked&org", "Devices");
    await expect(
      page.getByText("Start the organisation's record of activity.", { exact: false }),
    ).toBeVisible();
    await page.getByLabel("Keep records for").selectOption({ label: "90 days" });
    await page.getByRole("button", { name: "Start", exact: true }).click();

    await expect(page.getByText(/Kept by your organisation, always on/)).toBeVisible();
    const keep = page.getByLabel("Keep records for");
    await expect(keep).toHaveValue("90");
    await keep.selectOption({ label: "1 year" });
    await expect(keep).toHaveValue("365");
    await page.getByRole("button", { name: "Remove records past the retention" }).click();
    await expect(page.getByText("Nothing in the log is past the retention.")).toBeVisible();
  });

  test("the activity page reads the log, searches and filters it, and exports it", async ({
    page,
  }) => {
    await page.goto("/?mock=unlocked");
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await expect(page.getByText("12 events")).toBeVisible();
    await expect(page.getByText("Copied the password of Bank")).toBeVisible();

    await page.getByLabel("Search activity").fill("GitHub");
    await expect(page.getByText("1 of 12")).toBeVisible();
    await expect(page.getByText("Filled GitHub in an app")).toBeVisible();
    await expect(page.getByText("Copied the password of Bank")).toHaveCount(0);

    await page.getByLabel("Search activity").fill("");
    const filters = page.getByRole("group", { name: "Show" });
    await filters.getByRole("button", { name: "Files" }).click();
    await expect(filters.getByRole("button", { name: "Files" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByText("5 of 12")).toBeVisible();

    await page.getByRole("button", { name: "CSV" }).click();
    await expect(page.getByText("Exported 3 events.")).toBeVisible();

    // What was read stays in memory only while the page is open.
    const closed = page.waitForEvent("console", (m) =>
      m.text().startsWith("[mock-call] audit_read_close"),
    );
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Files", exact: true })
      .click();
    await closed;
  });

  test("turning recording off keeps what was recorded on the activity page", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked", "Devices");
    await page.getByRole("switch", { name: "Record activity" }).click();
    await expect(page.getByRole("switch", { name: "Record activity" })).not.toBeChecked();
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await expect(
      page.getByText("Activity is off. What was recorded before stays here."),
    ).toBeVisible();
    await expect(page.getByText("12 events")).toBeVisible();
  });

  test("an organisation's log is read only when asked, since it takes a key", async ({ page }) => {
    await openSettings(page, "/?mock=unlocked&org", "Devices");
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.getByText(/Kept by your organisation, always on/)).toBeVisible();

    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await expect(
      page.getByText("Reading it asks for one of the organisation's security keys."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Read activity" }).click();
    await expect(page.getByText("12 events")).toBeVisible();
  });

  test("showing a password is recorded in the activity log", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await page.getByRole("button", { name: "Passwords", exact: true }).click();
    await page.getByText("Bank", { exact: true }).first().click();
    await expect(page.getByText("hunter2-but-longer")).toHaveCount(0);
    const noted = page.waitForEvent("console", (m) =>
      m.text().startsWith("[mock-call] audit_note"),
    );
    await page.getByRole("button", { name: /Show/ }).first().click();
    await noted;
    await expect(page.getByText("hunter2-but-longer")).toBeVisible();
  });
});
