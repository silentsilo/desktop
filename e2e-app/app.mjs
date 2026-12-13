// What the end-to-end tests share: a session with the real app, and ways to
// find things the way the Playwright tests do, by what the user reads.

import { Builder, By, Key, until } from "selenium-webdriver";

const WAIT = 20_000;

export async function launch() {
  return new Builder()
    .usingServer("http://127.0.0.1:4444/")
    .withCapabilities({
      browserName: "wry",
      "tauri:options": { application: process.env.SILENTSILO_E2E_APP },
    })
    .build();
}

const literal = (text) =>
  text.includes("'") ? `concat('${text.split("'").join(`', "'", '`)}')` : `'${text}'`;

/** A button by its text, its accessible name, or the title of a card button
 *  whose text goes on under the title (the first-key choices). */
export async function button(driver, name) {
  const xpath = `//*[(self::button or @role='button' or @role='menuitem') and (normalize-space(.)=${literal(name)} or @aria-label=${literal(name)} or .//strong[normalize-space(.)=${literal(name)}])]`;
  const found = await driver.wait(until.elementLocated(By.xpath(xpath)), WAIT, `no button "${name}"`);
  await driver.wait(until.elementIsEnabled(found), WAIT, `"${name}" stays disabled`);
  return found;
}

/** Clicks, waiting out a toast or overlay that sits over the button. */
export async function click(driver, name) {
  const deadline = Date.now() + WAIT;
  for (;;) {
    try {
      await (await button(driver, name)).click();
      return;
    } catch (e) {
      const covered = e.name === "ElementClickInterceptedError" || e.name === "StaleElementReferenceError";
      if (!covered || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** A screenshot next to the test files, for a failure to be read. */
export async function snapshot(driver, name) {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const path = join(process.env.SILENTSILO_E2E_DIR, `${name}.png`);
  writeFileSync(path, Buffer.from(await driver.takeScreenshot(), "base64"));
  return path;
}

/** Types into the first visible field matching `css`. */
export async function type(driver, css, text) {
  const field = await driver.wait(until.elementLocated(By.css(css)), WAIT, `no field ${css}`);
  await field.sendKeys(text);
}

/** Waits until the page shows `text` somewhere. */
export async function sees(driver, text, ms = WAIT) {
  const xpath = `//*[contains(normalize-space(.), ${literal(text)})]`;
  await driver.wait(until.elementLocated(By.xpath(xpath)), ms, `never showed "${text}"`);
}

/**
 * The next file dialog answers `value` instead of opening: a runner cannot
 * press a native dialog. See `src/lib/dialog.ts`.
 */
export async function answerNextDialog(driver, value) {
  await driver.executeScript(
    `(window.__silentsiloDialogAnswers ??= []).push(arguments[0]);`,
    value,
  );
}

/** An element by XPath, once it is on the page. */
export async function find(driver, xpath, ms = WAIT) {
  return driver.wait(until.elementLocated(By.xpath(xpath)), ms, `nothing at ${xpath}`);
}

/** Clicks what `xpath` finds, waiting out an overlay as `click` does. */
export async function clickAt(driver, xpath, ms = WAIT) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const found = await find(driver, xpath, ms);
      await driver.wait(until.elementIsEnabled(found), ms, `${xpath} stays disabled`);
      await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", found);
      await found.click();
      return;
    } catch (e) {
      const covered =
        e.name === "ElementClickInterceptedError" || e.name === "StaleElementReferenceError";
      if (!covered || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** Waits until nothing on the page matches `xpath`. */
export async function gone(driver, xpath, ms = WAIT) {
  await driver.wait(
    async () => (await driver.findElements(By.xpath(xpath))).length === 0,
    ms,
    `still there: ${xpath}`,
  );
}

/** Waits until no element shows `text` as its own text. */
export async function notSeen(driver, text, ms = WAIT) {
  await gone(driver, `//*[not(*) and normalize-space(.)=${literal(text)}]`, ms);
}

/** XPath of a button by its text or accessible name, under `scope`. */
export const buttonXpath = (name, scope = "") =>
  `${scope}//*[(self::button or @role='button' or @role='menuitem' or @role='option') and (normalize-space(.)=${literal(name)} or @aria-label=${literal(name)})]`;

/** XPath of a dialog by its title, as a screen reader names it. */
export const dialogXpath = (title) =>
  `//*[(@role='dialog' or @role='alertdialog') and (@aria-label=${literal(title)} or @aria-labelledby=//*[normalize-space(.)=${literal(title)}]/@id)]`;

/** XPath of a file or folder card in the folder on screen, by its exact name. */
export const cardXpath = (name) =>
  `//*[contains(concat(' ', normalize-space(@class), ' '), ' grid-card ') and .//*[normalize-space(.)=${literal(name)}]]`;

/** The card, once it has stopped moving: a card that leaves the grid lets
 *  the rest slide, and a click aimed during that lands on a neighbour. */
async function steadyCard(driver, name) {
  let last = "";
  for (let i = 0; i < 40; i++) {
    try {
      const card = await find(driver, cardXpath(name));
      const rect = JSON.stringify(await card.getRect());
      if (rect === last) return card;
      last = rect;
    } catch (e) {
      if (e.name !== "StaleElementReferenceError") throw e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`the card ${name} never stopped moving`);
}

/** Right-clicks a card, then one of the items of its menu. */
export async function fromMenu(driver, name, item) {
  await driver
    .actions()
    .contextClick(await steadyCard(driver, name))
    .perform();
  await clickAt(driver, `//*[@role='menuitem' and normalize-space(.)=${literal(item)}]`);
}

/** Clicks a card, with Ctrl held when `add` is set. */
export async function pick(driver, name, add = false) {
  const card = await steadyCard(driver, name);
  if (add) await driver.actions().keyDown(Key.CONTROL).click(card).keyUp(Key.CONTROL).perform();
  else await card.click();
}

/** Opens a folder card, as a double click does. */
export async function openCard(driver, name) {
  await driver
    .actions()
    .doubleClick(await steadyCard(driver, name))
    .perform();
}

/** Replaces what a field holds, as a person selecting it all and typing
 *  does. `where` is CSS, or XPath when it starts with / or (. */
export async function fill(driver, where, text) {
  const by = /^[/(]/.test(where) ? By.xpath(where) : By.css(where);
  const field = await driver.wait(until.elementLocated(by), WAIT, `no field ${where}`);
  await field.sendKeys(Key.chord(Key.CONTROL, "a"), Key.BACK_SPACE);
  await field.sendKeys(text);
  return field;
}

/** XPath of a field by its label: its own name, or the text of the label
 *  around it or pointing at it. The first one, under `scope`. */
export const fieldXpath = (label, scope = "") =>
  `(${scope}//*[(self::input or self::textarea or self::select) and (@aria-label=${literal(label)} or @placeholder=${literal(label)} or ancestor::label[starts-with(normalize-space(.), ${literal(label)})] or @id=//label[starts-with(normalize-space(.), ${literal(label)})]/@for)])[1]`;

/** Chooses an option of a select by its value, as picking it in the list does. */
export async function choose(driver, label, value, scope = "") {
  const select = await find(driver, fieldXpath(label, scope));
  await select.findElement(By.css(`option[value="${value}"]`)).click();
}

/** A section of the sidebar, by its name, with or without a count after it. */
export async function goTo(driver, name) {
  await clickAt(
    driver,
    `//nav//*[(self::button or @role='button') and starts-with(normalize-space(.), ${literal(name)}) and translate(substring-after(normalize-space(.), ${literal(name)}), '0123456789() ', '')='']`,
  );
}

/**
 * A new silo opened with the e2e build's key, its recovery code written
 * down, and its backup storage on `storage` (a folder made here) or set up
 * later. Answers the recovery code.
 */
export async function newSilo(driver, storage) {
  await sees(driver, "New silo");
  await click(driver, "Create silo");
  await sees(driver, "Set up unlocking");
  await click(driver, "Use a security key");
  await sees(driver, "Security key enrolled. It opens this silo from now on.");
  await click(driver, "Create a recovery code");
  const shown = await driver.wait(until.elementLocated(By.css(".recovery-groups")), 60_000);
  const code = (await shown.getText()).trim().split(/\s+/).join("-");
  await click(driver, "I've written it down");
  await sees(driver, "Backup storage");
  if (storage) {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(storage, { recursive: true });
    await click(driver, "Set up backup storage");
    await click(driver, "Drive or NAS folder");
    await answerNextDialog(driver, storage);
    await click(driver, "Browse");
    await click(driver, "Add this destination");
    await sees(driver, "Sync now");
  } else {
    await click(driver, "Set up later");
  }
  return code;
}

/** Polls `check` until it holds. */
export async function eventually(check, what, ms = WAIT) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Waits for a toast that says `text`, then closes every toast, so the
 *  next check cannot be met by one left over. */
export async function toast(driver, text, ms = WAIT) {
  await find(
    driver,
    `//*[contains(@class,'toast-host')]//*[contains(normalize-space(.), ${literal(text)})]`,
    ms,
  );
  for (const close of await driver.findElements(
    By.xpath("//*[contains(@class,'toast-host')]//button"),
  )) {
    await close.click().catch(() => {});
  }
}

/** Whether the switch whose label says `label` is on. */
export async function isOn(driver, label) {
  const input = await find(
    driver,
    `//input[@role='switch' and @id=//label[normalize-space(.)=${literal(label)}]/@for]`,
  );
  return input.isSelected();
}

/** Flips a switch by its label, as a click on the words does, and waits
 *  until it shows the new state. */
export async function flip(driver, label) {
  const was = await isOn(driver, label);
  await clickAt(driver, `//label[normalize-space(.)=${literal(label)}]`);
  await eventually(async () => (await isOn(driver, label)) !== was, `${label} flipped`);
}

/** A zip of `files` ({ name, data }), stored without compression, as an
 *  exporter writes one: enough for the importers to read. */
export async function storedZip(files) {
  const { crc32 } = await import("node:zlib");
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const bytes = Buffer.from(data);
    const path = Buffer.from(name);
    const crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(path.length, 26);
    parts.push(local, path, bytes);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(bytes.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, path);
    offset += local.length + path.length + bytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
