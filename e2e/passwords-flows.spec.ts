import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// Passwords as a user works them: entries, their files, imports and
// exports, and the prompts other programs raise (auto-type, the browser
// extension's save, the SSH agent's signature).

async function openPasswords(page: Page, query = "", load = true) {
  if (load) await page.goto(`/?mock=unlocked${query}`);
  await page.getByRole("button", { name: "Passwords", exact: true }).click();
  await expect(page.getByText("All entries")).toBeVisible();
}

/** A row of the entry list, by the name it shows. */
const row = (page: Page, name: string) =>
  page.locator(".pw-row").filter({ has: page.locator(".pw-row-service", { hasText: name }) });

/** What the next open dialogs answer, as a person picking files would. */
async function willPick(page: Page, ...answers: unknown[]) {
  await page.evaluate((queued) => {
    (window as unknown as { __silentsiloDialogAnswers?: unknown[] }).__silentsiloDialogAnswers =
      queued;
  }, answers);
}

/** A category or kind in the rail, by its name. */
const rail = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Entry types and categories" })
    .getByRole("button", { name: new RegExp(`^${name} \\d+$`) });

async function openEntry(page: Page, name: string) {
  await row(page, name).click();
  await expect(page.locator(".pw-detail-service")).toHaveText(name);
}

const notice = (page: Page) => page.locator(".pw-transfer-notice:not(.is-error)");
const toast = (page: Page) => page.locator(".toast");

// A 1x1 PNG: the mock reads any picture as a two-factor code.
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test.describe("entries", () => {
  test("a new login is saved and shows in the list", async ({ page }) => {
    await openPasswords(page);
    await page.getByRole("button", { name: "Add entry" }).click();
    await page.getByRole("menuitem", { name: "Login" }).click();

    const editor = page.getByRole("form", { name: "Add login" });
    // A new login starts with a generated password, so only the name is missing.
    await expect(editor.getByLabel(/^Password/)).not.toHaveValue("");
    await expect(editor.getByText("Still needed: a service name.")).toBeVisible();
    await expect(editor.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    await editor.getByLabel("Service").fill("Codeberg");
    await editor.getByRole("textbox", { name: "Username or email" }).fill("me@example.org");
    await editor.getByLabel(/^Password/).fill("plum-orbit-velvet-42");
    await editor.getByRole("button", { name: "Add", exact: true }).click();

    await expect(editor).toBeHidden();
    await expect(page.locator(".pw-detail-service")).toHaveText("Codeberg");
    await expect(row(page, "Codeberg")).toBeVisible();
  });

  test("starring an entry and moving several to a category", async ({ page }) => {
    await openPasswords(page);
    await openEntry(page, "Gmail");
    const star = page.getByRole("button", { name: "Add to favourites" });
    await expect(star).toHaveAttribute("aria-pressed", "false");
    await star.click();
    await expect(page.getByRole("button", { name: "Remove from favourites" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await page.getByRole("checkbox", { name: "Select Gmail" }).click();
    await page.getByRole("checkbox", { name: "Select Bank" }).click();
    await expect(page.getByText("2 items selected")).toBeVisible();
    await page.getByRole("button", { name: "Move to category" }).click();
    await page.getByRole("menuitem", { name: "Development" }).click();

    // Both now sit under Development, and the selection is gone.
    await expect(page.getByText("2 items selected")).toBeHidden();
    await rail(page, "Development").click();
    await expect(row(page, "Gmail")).toBeVisible();
    await expect(row(page, "Bank")).toBeVisible();
    await expect(row(page, "Personal Visa")).toHaveCount(0);
  });

  test("deleting an entry names it, then it leaves the list", async ({ page }) => {
    await openPasswords(page);
    await openEntry(page, "Gmail");
    await page.getByRole("button", { name: "Delete", exact: true }).click();

    const confirm = page.getByRole("alertdialog", { name: "Delete this entry?" });
    await expect(confirm).toContainText("“Gmail” is removed from the silo on every device");
    await expect(confirm).toContainText("It stays in Recently deleted for 30 days");
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();

    await expect(confirm).toBeHidden();
    await expect(row(page, "Gmail")).toHaveCount(0);
    await expect(page.getByText("Select an entry to see its details.")).toBeVisible();
  });

  test("an entry deleted lately can be put back", async ({ page }) => {
    await openPasswords(page);
    await page.getByRole("button", { name: "Recently deleted" }).click();

    const trash = page.getByRole("dialog", { name: "Recently deleted" });
    await expect(trash.getByText("Old forum")).toBeVisible();
    await expect(trash.getByText("Travel card")).toBeVisible();
    await trash
      .locator(".pw-trash-row")
      .filter({ hasText: "Old forum" })
      .getByRole("button", { name: "Put back" })
      .click();

    await expect(
      toast(page).filter({ hasText: "“Old forum” is back in Passwords." }),
    ).toBeVisible();
    await expect(trash.getByText("Old forum")).toHaveCount(0);
    await expect(trash.getByText("Travel card")).toBeVisible();
    await trash.getByRole("button", { name: "Close" }).click();
    await expect(trash).toBeHidden();
  });

  test("copying from the list says so on the button", async ({ page }) => {
    await openPasswords(page);
    const github = row(page, "GitHub");

    // The password through the clearing clipboard, the username through
    // the one kept out of clipboard history.
    await github.getByRole("button", { name: "Copy from GitHub" }).click();
    await expect(github.getByRole("button", { name: "Copy from GitHub" })).toHaveText("Copied");
    await github.getByRole("button", { name: "Copy username for GitHub" }).click();
    await expect(github.getByRole("button", { name: "Copy username for GitHub" })).toHaveText(
      "Copied",
    );
  });

  test("site icons are fetched only once turned on", async ({ page }) => {
    await openPasswords(page, "&favicons");
    const github = row(page, "GitHub");
    await expect(github.locator("img")).toHaveCount(0);

    await page.getByRole("button", { name: "Site icons" }).click();
    await expect(github.locator("img.pw-card-favicon")).toBeVisible();
    // A site with no icon keeps its initials.
    await expect(row(page, "Gmail").locator("img")).toHaveCount(0);
  });
});

test.describe("attached files", () => {
  test("an attached file opens from the entry", async ({ page }) => {
    await openPasswords(page);
    await openEntry(page, "GitHub");
    const file = page.getByRole("button", { name: /recovery-codes\.txt/ });
    await expect(file).toContainText("1 KB");
    await file.click();
    await expect(page.locator(".pw-transfer-notice.is-error")).toHaveCount(0);
  });

  test("an attached file that cannot be fetched says why", async ({ page }) => {
    await openPasswords(page, "&attachmissing");
    await openEntry(page, "GitHub");
    await page.getByRole("button", { name: /recovery-codes\.txt/ }).click();
    await expect(page.getByRole("alert")).toContainText(
      "The file is not on this computer and no backup storage has it.",
    );
    await page.getByRole("alert").getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("a file attached while editing is kept, one removed is dropped", async ({ page }) => {
    await openPasswords(page);
    await openEntry(page, "GitHub");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    const editor = page.getByRole("form", { name: "Edit login" });
    await willPick(page, ["C:\\Users\\alex\\Desktop\\backup-codes.txt"]);
    await editor.getByRole("button", { name: "Attach a file" }).click();
    const attached = editor.locator(".pw-attachment-row");
    await expect(attached.filter({ hasText: "backup-codes.txt" })).toContainText("47 KB");

    await attached
      .filter({ hasText: "recovery-codes.txt" })
      .getByRole("button", { name: "Remove file" })
      .click();
    await expect(attached).toHaveCount(1);
    await editor.getByRole("button", { name: "Save", exact: true }).click();

    await expect(editor).toBeHidden();
    await expect(page.getByRole("button", { name: /backup-codes\.txt/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /recovery-codes\.txt/ })).toHaveCount(0);
  });

  test("cancelling an edit drops the file attached in it", async ({ page }) => {
    await openPasswords(page);
    await openEntry(page, "Gmail");
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    const editor = page.getByRole("form", { name: "Edit login" });
    await willPick(page, ["C:\\Users\\alex\\Desktop\\scan.pdf"]);
    await editor.getByRole("button", { name: "Attach a file" }).click();
    await expect(editor.getByText("scan.pdf")).toBeVisible();
    await editor.getByRole("button", { name: "Cancel" }).click();

    await expect(editor).toBeHidden();
    await expect(page.getByText("scan.pdf")).toHaveCount(0);
  });
});

test("a two-factor QR code read from a picture shows the code at once", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("button", { name: "Add entry" }).click();
  await page.getByRole("menuitem", { name: "Login" }).click();
  const editor = page.getByRole("form", { name: "Add login" });

  const chooser = page.waitForEvent("filechooser");
  await editor.getByRole("button", { name: "Read a QR code from a picture" }).click();
  await (await chooser).setFiles({ name: "qr.png", mimeType: "image/png", buffer: PIXEL });

  await expect(
    editor.getByText("Read from the picture. Delete that file once you are done"),
  ).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "One-time code (TOTP)" })).toHaveCount(0);
  await expect(editor.locator(".pw-totp-code")).toHaveText(/^\d{3} \d{3}$/);
  await expect(editor.getByRole("button", { name: "Copy one-time code" })).toBeEnabled();
});

test.describe("import", () => {
  test("a CSV from Chrome is filed, then imported", async ({ page }) => {
    await openPasswords(page);
    await willPick(page, "D:\\Exports\\Chrome Passwords.csv");
    await page.locator(".view-toolbar").getByRole("button", { name: "Import" }).click();

    const filing = page.getByRole("dialog", { name: "Choose a category for the import" });
    await expect(filing).toContainText("2 logins from Chrome");
    await filing.getByRole("combobox").selectOption({ label: "New category…" });
    await filing.getByPlaceholder("e.g. Imported").fill("From Chrome");
    await filing.getByRole("button", { name: "Import" }).click();

    await expect(notice(page)).toContainText("Imported 2 logins from Chrome");
    await rail(page, "From Chrome").click();
    await expect(row(page, "Codeberg")).toBeVisible();
    await expect(row(page, "Forum")).toBeVisible();
    await expect(row(page, "GitHub")).toHaveCount(0);
  });

  test("a KeePass database asks for its password, and says when it is wrong", async ({ page }) => {
    await openPasswords(page);
    await willPick(page, "D:\\Exports\\Passwords.kdbx");
    await page.locator(".view-toolbar").getByRole("button", { name: "Import" }).click();

    const ask = page.getByRole("dialog", { name: "Open the KeePass database" });
    await expect(ask.getByRole("button", { name: "Open" })).toBeDisabled();
    await ask.getByLabel("Password", { exact: true }).fill("wrong");
    await ask.getByRole("button", { name: "Open" }).click();
    await expect(ask).toContainText("That password or key file does not open this database.");

    await ask.getByLabel("Password", { exact: true }).fill("open-sesame");
    await ask.getByRole("button", { name: "Open" }).click();
    const filing = page.getByRole("dialog", { name: "Choose a category for the import" });
    await expect(filing).toContainText("1 entry from KeePass.");
    await filing.getByRole("button", { name: "Import" }).click();

    await expect(notice(page)).toContainText("Imported 1 entry from KeePass");
    await openEntry(page, "Office VPN");
    await expect(page.getByRole("button", { name: /vpn\.ovpn/ })).toBeVisible();
  });

  test("a SilentSilo file brings its entries and their category", async ({ page }) => {
    await openPasswords(page);
    await willPick(page, "D:\\Exports\\Passwords.silopwd");
    await page.locator(".view-toolbar").getByRole("button", { name: "Import" }).click();

    const ask = page.getByRole("dialog", { name: "Open the SilentSilo file" });
    await ask.getByLabel("Password", { exact: true }).fill("wrong-password");
    await ask.getByRole("button", { name: "Open" }).click();
    await expect(ask).toContainText("Wrong password, or the file was changed since it was made.");

    await ask.getByLabel("Password", { exact: true }).fill("velvet-orbit-mango");
    await ask.getByRole("button", { name: "Open" }).click();
    const filing = page.getByRole("dialog", { name: "Choose a category for the import" });
    await expect(filing).toContainText("2 entries from SilentSilo.");
    await filing.getByRole("button", { name: "Import" }).click();

    await expect(notice(page)).toContainText("Imported 2 entries from SilentSilo");
    await rail(page, "Travel").click();
    await expect(row(page, "Travel card")).toBeVisible();
    await expect(row(page, "Shared Wi-Fi")).toBeVisible();
  });

  test("a Bitwarden zip brings the login with its file", async ({ page }) => {
    await openPasswords(page, "&bwzip");
    await willPick(page, "D:\\Exports\\bitwarden_export.zip");
    await page.locator(".view-toolbar").getByRole("button", { name: "Import" }).click();

    const filing = page.getByRole("dialog", { name: "Choose a category for the import" });
    await expect(filing).toContainText("1 item from Bitwarden.");
    await filing.getByRole("button", { name: "Import" }).click();

    await expect(notice(page)).toContainText("Imported 1 item from Bitwarden");
    await openEntry(page, "Proton");
    await expect(page.getByRole("button", { name: /proton-recovery\.txt/ })).toBeVisible();
  });
});

test.describe("export", () => {
  async function chooseExport(page: Page, kind: string) {
    await page.getByRole("button", { name: "Export all" }).click();
    const choose = page.getByRole("dialog", { name: "Choose an export" });
    await expect(choose.getByRole("heading")).toHaveText("Export passwords");
    await choose.getByRole("button", { name: new RegExp(`^${kind}`) }).click();
    await expect(choose).toBeHidden();
  }

  test("a SilentSilo file is protected with a suggested password", async ({ page }) => {
    await openPasswords(page);
    await chooseExport(page, "SilentSilo file");

    const protect = page.getByRole("dialog", { name: "Protect the SilentSilo file" });
    await protect.getByRole("button", { name: "Suggest a password" }).click();
    await protect.getByRole("button", { name: "Export" }).click();

    await expect(protect).toBeHidden();
    await expect(notice(page)).toContainText(
      "Exported 7 entries to a SilentSilo file, encrypted with the password you chose.",
    );
  });

  test("a KeePass file refuses a short password", async ({ page }) => {
    await openPasswords(page);
    await chooseExport(page, "KeePass file");

    const protect = page.getByRole("dialog", { name: "Password for the KeePass file" });
    await protect.getByLabel("Password", { exact: true }).fill("short");
    await expect(protect.getByText(/^At least \d+ characters/)).toBeVisible();
    await expect(protect.getByRole("button", { name: "Export" })).toBeDisabled();

    await protect.getByLabel("Password", { exact: true }).fill("a long enough kdbx password");
    await protect.getByLabel("Again").fill("a long enough kdbx password");
    await protect.getByRole("button", { name: "Export" }).click();

    await expect(protect).toBeHidden();
    await expect(notice(page)).toContainText("Exported 7 entries to a KeePass file");
  });

  test("a CSV holds the logins, protected ones included", async ({ page }) => {
    // Payroll asks for the key, so the list holds it without its password
    // and the export fetches it whole.
    await openPasswords(page, "&protected");
    await chooseExport(page, "CSV file");

    await expect(notice(page)).toContainText(
      "Exported 4 logins as an unencrypted CSV file. Store or delete it carefully.",
    );
    await expect(notice(page)).toContainText(
      "Cards, identities, SSH keys and notes (4) are not part of the CSV format",
    );
  });
});

test("the breach check flags the password two entries share", async ({ page }) => {
  await page.goto("/?mock=unlocked");
  await page.getByRole("button", { name: "Health" }).click();
  await page.getByRole("button", { name: "Check now" }).click();

  await expect(
    page.getByText(
      "1 password appears in breached data. Change each on the site first, then here.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText("1 password appears in breached data", { exact: true }),
  ).toBeVisible();
});

test.describe("SSH keys", () => {
  test("a generated key pair is saved for the SSH agent", async ({ page }) => {
    await openPasswords(page);
    await page.getByRole("button", { name: "Add entry" }).click();
    await page.getByRole("menuitem", { name: "SSH key" }).click();

    const editor = page.getByRole("form", { name: "Add SSH key" });
    await editor.getByLabel("Name", { exact: true }).fill("Build server");
    const agent = editor.getByRole("checkbox", { name: /Use with the SSH agent/ });
    await expect(agent).toBeDisabled();
    await editor.getByRole("button", { name: "Generate an ed25519 key" }).click();

    await expect(editor.getByLabel("Private key")).toHaveValue(/BEGIN OPENSSH PRIVATE KEY/);
    await expect(editor.getByLabel("Public key")).toHaveValue(/^ssh-ed25519 /);
    await expect(editor.getByLabel("Fingerprint")).toHaveValue(/^SHA256:/);
    await expect(
      editor.getByText("To generate a fresh pair, clear the private key below first."),
    ).toBeVisible();

    await agent.check();
    await expect(agent).toBeChecked();
    await editor.getByRole("button", { name: "Add", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect(row(page, "Build server")).toBeVisible();
  });

  test("a key with a passphrase is opened once for the agent", async ({ page }) => {
    await openPasswords(page);
    await page.getByRole("button", { name: "Add entry" }).click();
    await page.getByRole("menuitem", { name: "SSH key" }).click();

    const editor = page.getByRole("form", { name: "Add SSH key" });
    await editor
      .getByLabel("Private key")
      .fill(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nENCRYPTED-DEMOa2V5\n-----END OPENSSH PRIVATE KEY-----",
      );
    const agent = editor.getByRole("checkbox", { name: /Use with the SSH agent/ });
    // Not ticked yet: the agent cannot read the key until it is opened.
    await agent.click();

    await expect(editor.getByText("This key has a passphrase. Enter it once")).toBeVisible();
    await expect(agent).not.toBeChecked();
    const remove = editor.getByRole("button", { name: "Remove passphrase" });
    await expect(remove).toBeDisabled();
    await editor.getByLabel("Passphrase").fill("my passphrase");
    await remove.click();

    await expect(agent).toBeChecked();
    await expect(editor.getByText("This key has a passphrase. Enter it once")).toBeHidden();
    await expect(editor.getByLabel("Private key")).not.toHaveValue(/ENCRYPTED-DEMO/);
  });

  test("the SSH agent turns on and says how to point ssh at it", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "SSH agent", exact: true }).click();

    const toggle = page.getByRole("switch", { name: "Turn on the SSH agent" });
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect(
      page.getByText("Windows' own ssh finds the agent by itself.", { exact: false }),
    ).toBeVisible();
  });

  test("the SSH agent says when Windows' own agent holds the pipe", async ({ page }) => {
    await page.goto("/?mock=unlocked&sshtaken");
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "SSH agent", exact: true }).click();

    await page.getByRole("switch", { name: "Turn on the SSH agent" }).check();
    await expect(
      page.getByText(
        "Windows' own OpenSSH Authentication Agent is running and holds the agent's pipe.",
        {
          exact: false,
        },
      ),
    ).toBeVisible();
    await expect(
      page.getByText("Windows' own ssh finds the agent by itself.", { exact: false }),
    ).toHaveCount(0);
  });

  test("a signature for a known server is confirmed in the app", async ({ page }) => {
    await page.goto("/?mock=unlocked&sign");
    const ask = page.getByRole("alertdialog", { name: "Use an SSH key?" });
    await expect(ask).toContainText("ssh.exe asks to use your SSH key “GitHub deploy”.");
    await expect(ask).toContainText("Sign in as git");
    await expect(ask).toContainText("started by git.exe");

    await ask
      .getByRole("checkbox", { name: "Allow this key for this server until the silo locks" })
      .check();
    await ask.getByRole("button", { name: "Sign" }).click();
    await expect(ask).toBeHidden();
  });

  test("a Git signature can be refused", async ({ page }) => {
    await page.goto("/?mock=unlocked&sign=git");
    const ask = page.getByRole("alertdialog", { name: "Use an SSH key?" });
    await expect(ask).toContainText("Sign a Git commit or tag");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
  });
});

test.describe("auto-type", () => {
  test("the setting turns on, then offers Enter after the password", async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "General", exact: true }).click();

    const toggle = page.getByRole("switch", { name: /Type logins with/ });
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole("switch", { name: "Press Enter after the password" })).toHaveCount(
      0,
    );
    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect(
      page.getByRole("switch", { name: "Press Enter after the password" }),
    ).toBeChecked();
  });

  test("a Mac without Accessibility says where to allow it", async ({ page }) => {
    await page.goto("/?mock=unlocked&os=macos&noaccess");
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "General", exact: true }).click();

    await page.getByRole("switch", { name: /Type logins with/ }).check();
    await expect(
      page.getByText("macOS does not let SilentSilo type yet.", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Open Accessibility settings" }).click();
  });

  test("a login is chosen and typed into the program that asked", async ({ page }) => {
    await page.goto("/?mock=unlocked&autotype");
    const ask = page.getByRole("alertdialog", { name: "Type a login" });
    await expect(ask).toContainText("GitHubDesktop.exe");
    const type = ask.getByRole("button", { name: "Type", exact: true });
    // Nothing is chosen for the person.
    await expect(type).toBeDisabled();

    const github = ask.getByRole("option", { name: /GitHub/ });
    await expect(github).toContainText("Matches this window");
    await github.click();
    await type.click();
    await expect(ask).toBeHidden();
  });

  test("an administrator's window is refused and only Cancel is offered", async ({ page }) => {
    await page.goto("/?mock=unlocked&autotype&elevated");
    const ask = page.getByRole("alertdialog", { name: "Type a login" });
    await expect(ask.getByRole("alert")).toContainText("That window runs as administrator");
    await expect(ask.getByRole("button", { name: "Type", exact: true })).toHaveCount(0);
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
  });
});

test.describe("saving from the browser", () => {
  // The question comes up over whatever screen is open.
  const ask = (page: Page) =>
    page.getByRole("alertdialog", { name: "Save a login from your browser?" });

  test("a new login offered by the browser is saved", async ({ page }) => {
    await page.goto("/?mock=unlocked&save");
    await expect(ask(page)).toContainText("Your browser offers a login for github.com.");
    await ask(page).getByRole("textbox", { name: "Name", exact: true }).fill("GitHub (work)");
    await ask(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(ask(page)).toBeHidden();

    await openPasswords(page, "&save", false);
    await openEntry(page, "GitHub (work)");
    await expect(page.locator(".pw-detail-pane")).toContainText("alex@example.com");
  });

  test("a changed password updates the login already saved", async ({ page }) => {
    await page.goto("/?mock=unlocked&save=update");
    await expect(ask(page).getByRole("radio", { name: /Update GitHub/ })).toBeChecked();
    await expect(ask(page).getByText("The old password goes into its history.")).toBeVisible();
    await ask(page).getByRole("button", { name: "Update", exact: true }).click();
    await expect(ask(page)).toBeHidden();

    await openPasswords(page, "&save=update", false);
    await openEntry(page, "GitHub");
    await expect(page.getByText("Earlier versions")).toBeVisible();
    await expect(page.getByText("1 version", { exact: true })).toBeVisible();
  });

  test("the offer can be turned down", async ({ page }) => {
    await page.goto("/?mock=unlocked&save");
    await ask(page).getByRole("button", { name: "Cancel" }).click();
    await expect(ask(page)).toBeHidden();

    await openPasswords(page, "&save", false);
    await expect(row(page, "github.com")).toHaveCount(0);
  });
});

test.describe("files saved out and pasted in", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/?mock=unlocked");
    await expect(page.getByText("Passport scan.pdf")).toBeVisible();
  });

  test("saving copies over files already there asks first", async ({ page }) => {
    await page.getByText("Passport scan.pdf").click();
    await page.getByText("Archive 2019.zip").click({ modifiers: ["Control"] });
    await page.getByRole("button", { name: "Save 2 copies" }).click();

    const ask = page.getByRole("alertdialog", { name: "Some files are already there" });
    await expect(ask).toContainText("Passport scan.pdf");
    await expect(ask).toContainText("Archive 2019.zip");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
  });

  test("pasting files adds them to the folder", async ({ page }) => {
    await page.getByText("Passport scan.pdf").click();
    // The clipboard holds three files from another folder; the mock adds
    // one file and one folder of them.
    await page.keyboard.press("Control+V");
    await expect(toast(page).filter({ hasText: "Pasted 2 items." })).toBeVisible();
  });
});
