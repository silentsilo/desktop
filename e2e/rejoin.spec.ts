import { test, expect } from "./fixtures";

test("a key replaced elsewhere offers to set the silo up again, keeping what was not sent", async ({
  page,
}) => {
  await page.goto("/?mock=unlocked&rejoin");
  await page.getByRole("button", { name: "Sync now" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Set this silo up again" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("are kept")).toBeVisible();

  await dialog.getByRole("button", { name: "Use the recovery code" }).click();
  const boxes = dialog.getByRole("textbox");
  await boxes.first().fill("ABCD-EFGH-IJKL-MNOP-QRST-UVWX");
  await dialog.getByRole("button", { name: "Set up again" }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByText("2 changes made here were kept")).toBeVisible();
});

test("the key is the first way offered, and Not now closes the dialog", async ({ page }) => {
  await page.goto("/?mock=unlocked&rejoin");
  await page.getByRole("button", { name: "Sync now" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Set this silo up again" });
  await expect(dialog.getByRole("button", { name: "Use a key" })).toBeVisible();
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(dialog).toBeHidden();
});
