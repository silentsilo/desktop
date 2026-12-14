import { readFileSync, writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { test } from "./fixtures";
import { en, type Key } from "../src/i18n/en";
import { TRANSLATIONS } from "../src/i18n/translations";
import { LOCALES, type Locale } from "../src/i18n/locales";

// An audit with findings still open, so it fails: run on demand with
// SILENTSILO_I18N_AUDIT=1, not with the suite.
test.skip(!process.env.SILENTSILO_I18N_AUDIT, "the 8-language audit runs on demand");

/**
 * Every main screen and dialog in every language, at the default window and
 * at the minimum one, checked for text that is cut or spills, text left in
 * English or as a raw key, and text below WCAG AA contrast.
 *
 * English runs first in each test: a text that reads the same in another
 * language as in English is a candidate for "not translated", and the mock's
 * own data (file names, entry names) is told apart by its source.
 */

const SIZES = [
  { name: "1200x800", width: 1200, height: 800 },
  // tauri.conf.json: minWidth 800, minHeight 600.
  { name: "800x600", width: 800, height: 600 },
] as const;

// English first: the other languages are compared with it. I18N_LANGS=en,de
// narrows a run while working on one language.
const LANGS: Locale[] = ["en", ...LOCALES.map((l) => l.id).filter((id) => id !== "en")].filter(
  (id) => !process.env.I18N_LANGS || process.env.I18N_LANGS.split(",").includes(id),
) as Locale[];

type Translated = string | Partial<Record<string, string>>;
const forms = (v: Translated | undefined): string[] =>
  v === undefined
    ? []
    : typeof v === "string"
      ? [v]
      : (Object.values(v).filter(Boolean) as string[]);
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** The text for `key`, placeholders left in. */
function tr(lang: Locale, key: Key): string {
  const source = en[key].text;
  const local = lang === "en" ? undefined : (TRANSLATIONS[lang][key] as Translated | undefined);
  if (typeof source === "string") return typeof local === "string" ? local : source;
  return forms(local)[0] ?? source.other;
}

const KEYS = new Set(Object.keys(en));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** English texts to the keys that carry them; a text with `{x}` matches as
 * a pattern. */
const EN_TEXTS = (Object.entries(en) as [Key, (typeof en)[Key]][]).flatMap(([key, entry]) =>
  forms(entry.text as Translated)
    // "{device}: {where}" would match any text with a colon in it.
    .filter(
      (text) =>
        !text.includes("{") || (text.replace(/\{\w+\}/g, "").match(/\p{L}/gu) ?? []).length >= 3,
    )
    .map((text) => ({
      key,
      re: new RegExp(`^${escapeRe(norm(text)).replace(/\\\{\w+\\\}/g, ".+")}$`),
    })),
);
const keysFor = (text: string) => [
  ...new Set(EN_TEXTS.filter((e) => e.re.test(text)).map((e) => e.key)),
];

/** Every text a language has, so a word that is the same in both (Backup,
 * Silo) is not reported. */
const SAME_OK = Object.fromEntries(
  LANGS.map((lang) => [
    lang,
    new Set(
      lang === "en"
        ? []
        : Object.values(TRANSLATIONS[lang] as Record<string, Translated>).flatMap((v) =>
            forms(v).map(norm),
          ),
    ),
  ]),
) as Record<Locale, Set<string>>;

/** The mock's string literals: its data, which no language translates. */
const MOCK_LITERALS = (() => {
  const src = readFileSync(new URL("../src/dev/mockBackend.ts", import.meta.url), "utf8");
  const out = new Set<string>();
  for (const m of src.matchAll(
    /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g,
  )) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\[nt]/g, " ").replace(/\\\\/g, "\\");
    for (const part of raw.split(/\$\{[^}]*\}/)) if (part.trim()) out.add(norm(part));
  }
  return [...out];
})();

/** Names and words that stay as they are in every language: products,
 * providers, keys on the keyboard, units. */
const NEUTRAL = new RegExp(
  "^(SilentSilo|YubiKey[\\w ]*|Windows( Hello)?|macOS|Linux|Touch ID|Face ID|SSH|SFTP|WebDAV|S3|OneDrive|Dropbox|Google Drive|iCloud Drive|" +
    "kDrive( \\(Infomaniak\\))?|Amazon S3|Backblaze B2|Cloudflare R2|Wasabi|Bitwarden|KeePass|1Password|Chrome|Firefox|Edge|Safari|Brave|" +
    "Proton Pass|CSV|CVC|JSON|ZIP|PDF|TOTP|PIN|URL|OK|ed25519|RSA|GitHub|Ctrl|Alt|Shift|Esc|Enter|Tab|Del|F\\d+|\\d+ min)$",
  "i",
);

/** Not words: a code mask, the publisher's legal name, example addresses,
 * and the language picker, where each language is named in itself. */
const NOT_WORDS = new RegExp(
  "^(X{4}|Software Hive S\\.R\\.L\\.( · v)?|(https?://)?([\\w-]+\\.)*example\\.\\w+\\S*|SHA256:…|ssh-ed25519 …|" +
    `(${LOCALES.map((l) => escapeRe(l.name)).join("|")})( \\(.+\\))?)$`,
);

function isData(text: string): boolean {
  if (text.length < 3) return true;
  return MOCK_LITERALS.some(
    (lit) =>
      lit === text ||
      (text.length >= 5 && lit.includes(text)) ||
      (lit.length >= 4 && text.includes(lit)),
  );
}

/** Whether the text has words a translator would have changed. */
function isWordy(text: string): boolean {
  const words = text.match(/\p{L}{3,}/gu) ?? [];
  return (
    words.some((w) => !/^(KB|MB|GB|TB|kB)$/.test(w)) && !NEUTRAL.test(text) && !NOT_WORDS.test(text)
  );
}

type Raw = {
  texts: { text: string; where: string; attr?: string }[];
  layout: { kind: string; where: string; text: string; detail: string }[];
};

/** Walks the page and returns its texts and every box they do not fit. */
function auditInPage(): Raw {
  const out: Raw = { texts: [], layout: [] };
  const seen = new Set<string>();
  const push = (kind: string, el: Element, text: string, detail: string) => {
    const key = `${kind}|${describe(el)}|${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.layout.push({ kind, where: describe(el), text: text.slice(0, 80), detail });
  };
  const n = (s: string) => s.replace(/\s+/g, " ").trim();

  function describe(el: Element): string {
    const one = (e: Element) => {
      const cls =
        typeof e.className === "string"
          ? e.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
          : [];
      return e.tagName.toLowerCase() + cls.map((c) => `.${c}`).join("");
    };
    const parts = [one(el)];
    let p = el.parentElement;
    while (p && parts.length < 3 && p !== document.body) {
      if (typeof p.className === "string" && p.className.trim()) parts.unshift(one(p));
      p = p.parentElement;
    }
    return parts.join(" > ");
  }

  const hiddenCache = new Map<Element, boolean>();
  function hidden(el: Element | null): boolean {
    if (!el || el === document.documentElement) return false;
    const cached = hiddenCache.get(el);
    if (cached !== undefined) return cached;
    const s = getComputedStyle(el);
    const result =
      s.display === "none" ||
      s.visibility === "hidden" ||
      s.opacity === "0" ||
      el.getAttribute("aria-hidden") === "true" ||
      hidden(el.parentElement);
    hiddenCache.set(el, result);
    return result;
  }
  function shown(el: Element): boolean {
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1 && !hidden(el);
  }

  const vw = document.documentElement.clientWidth;
  const ctx = document.createElement("canvas").getContext("2d")!;
  const textWidth = (text: string, el: Element) => {
    const s = getComputedStyle(el);
    ctx.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    return (
      ctx.measureText(text).width +
      Math.max(0, text.length - 1) * (parseFloat(s.letterSpacing) || 0)
    );
  };
  const inline = (el: Element) => ["inline", "contents"].includes(getComputedStyle(el).display);

  // With a dialog open, only the dialog: what is behind it has its own step.
  const dialogs = [...document.querySelectorAll("[role=dialog], [role=alertdialog]")].filter(shown);
  const root = dialogs[dialogs.length - 1] ?? document.body;

  // Texts, for the translation checks: own text nodes, then the attributes
  // a user sees or hears.
  const all = [...root.querySelectorAll("*")];
  for (const el of all) {
    if (el.closest("script, style, svg, .kit-print")) continue;
    if (el.tagName === "OPTION") {
      const select = el.closest("select");
      if (select && shown(select))
        out.texts.push({ text: n(el.textContent ?? ""), where: describe(select), attr: "option" });
      continue;
    }
    if (!shown(el)) continue;
    for (const attr of ["aria-label", "placeholder", "title", "data-tooltip", "alt"]) {
      const v = el.getAttribute(attr);
      if (v && n(v)) out.texts.push({ text: n(v), where: describe(el), attr });
    }
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && n(node.textContent ?? "")) {
        out.texts.push({ text: n(node.textContent ?? ""), where: describe(el) });
      }
    }
  }

  // Cut or spilling text: every text node's boxes against the boxes that
  // clip it, its own block, and the window.
  const sideways = new Map<Element, { over: number; el: Element; text: string; count: number }>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = n(node.textContent ?? "");
    const el = node.parentElement;
    if (!text || !el || el.closest("script, style, svg, .kit-print") || !shown(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5);
    if (rects.length === 0) continue;
    const left = Math.min(...rects.map((r) => r.left));
    const right = Math.max(...rects.map((r) => r.right));
    const bottom = Math.max(...rects.map((r) => r.bottom));
    const top = Math.min(...rects.map((r) => r.top));

    let reported = false;
    // A fixed element escapes the clipping of the boxes it sits in: past
    // one of them it is drawn over the rest of the window, not cut.
    let escaped = false;
    for (let a: Element | null = el; a && a !== document.documentElement; a = a.parentElement) {
      const s = getComputedStyle(a);
      const box = a.getBoundingClientRect();
      const inL = box.left + a.clientLeft;
      const inR = inL + a.clientWidth;
      const inT = box.top + a.clientTop;
      const inB = inT + a.clientHeight;
      const clipsX = s.overflowX !== "visible";
      const clipsY = s.overflowY !== "visible";
      const scrollsX = s.overflowX === "auto" || s.overflowX === "scroll";
      const scrollsY = s.overflowY === "auto" || s.overflowY === "scroll";
      if (clipsX && (right > inR + 1 || left < inL - 1)) {
        const over = Math.round(Math.max(right - inR, inL - left));
        if (scrollsX) {
          // Once per scrolling box, named by the text that sticks out most.
          const was = sideways.get(a);
          if (!was || over > was.over)
            sideways.set(a, { over, el, text, count: (was?.count ?? 0) + 1 });
          else was.count++;
        } else if (escaped)
          push("drawn over its neighbours", el, text, `${over}px past ${describe(a)}`);
        else
          push(
            s.textOverflow === "ellipsis" || getComputedStyle(el).textOverflow === "ellipsis"
              ? "cut (ellipsis)"
              : "cut (clipped)",
            el,
            text,
            `${over}px cut by ${describe(a)}`,
          );
        reported = true;
        break;
      }
      if (clipsY && !scrollsY && (bottom > inB + 1 || top < inT - 1)) {
        const over = Math.round(Math.max(bottom - inB, inT - top));
        push("cut (vertically)", el, text, `${over}px cut by ${describe(a)}`);
        reported = true;
        break;
      }
      if (clipsX || clipsY) break;
      if (s.position === "fixed") escaped = true;
    }
    if (reported) continue;

    // Spilling: past its own block, which does not clip.
    let block: Element | null = el;
    while (block && inline(block)) block = block.parentElement;
    if (block) {
      const box = block.getBoundingClientRect();
      const inL = box.left + block.clientLeft;
      const inR = inL + block.clientWidth;
      if (block.clientWidth > 0 && (right > inR + 2 || left < inL - 2)) {
        push(
          "spills out of its box",
          el,
          text,
          `${Math.round(Math.max(right - inR, inL - left))}px past ${describe(block)}`,
        );
        continue;
      }
    }
    if (right > vw + 1) {
      push("off screen", el, text, `${Math.round(right - vw)}px past the window`);
      continue;
    }

    // Squeezed: a sentence pushed into a column two or three words wide.
    // The option tiles (113px at the minimum width) wrap their one-line
    // descriptions by design and stay just above the bar.
    const lines = new Set(rects.map((r) => Math.round(r.top))).size;
    if (block && text.split(" ").length >= 6 && block.clientWidth < 110 && lines >= 5) {
      push(
        "squeezed into a narrow column",
        el,
        text,
        `${block.clientWidth}px wide, ${lines} lines`,
      );
    }
  }
  for (const [box, s] of sideways) {
    push(
      "scrolls sideways",
      box,
      s.text,
      `${s.over}px wider than ${describe(box)}, ${s.count} texts past its edge; widest in ${describe(s.el)}`,
    );
  }

  // Compact controls whose label wraps onto a second line.
  const COMPACT =
    "button, [role=tab], [role=menuitem], [role=option], a, th, [class*=badge], [class*=chip], [class*=pill], .btn-primary, .btn-secondary";
  for (const control of root.querySelectorAll(COMPACT)) {
    // Settings section names are meant to take two lines (styles.css,
    // .settings-view .view-rail-label).
    if (!shown(control) || control.matches(".settings-view .view-rail-item")) continue;
    const label = n(control.textContent ?? "");
    if (!label) continue;
    // A control with stacked parts (a tile, a list row) is meant to be tall.
    const stacked = [...control.querySelectorAll("*")].some((d) => {
      const disp = getComputedStyle(d).display;
      return (
        (disp === "block" || disp === "flex" || disp === "grid" || disp === "list-item") &&
        n(d.textContent ?? "") !== "" &&
        n(d.textContent ?? "") !== label
      );
    });
    if (stacked) continue;
    const tops: number[] = [];
    const w = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      if (!n(t.textContent ?? "")) continue;
      const r = document.createRange();
      r.selectNodeContents(t);
      for (const rect of r.getClientRects()) {
        if (rect.width < 0.5) continue;
        if (!tops.some((y) => Math.abs(y - rect.top) < rect.height / 2)) tops.push(rect.top);
      }
    }
    if (tops.length > 1) push("wraps", control, label, `${tops.length} lines`);
  }

  // A select shows its chosen option cut at its own width, out of reach of
  // the range walk above.
  for (const select of root.querySelectorAll("select")) {
    if (!shown(select)) continue;
    const text = n(select.selectedOptions[0]?.textContent ?? "");
    if (!text) continue;
    const s = getComputedStyle(select);
    // The arrow takes about 20px of the padding-right on top of the text.
    const room = select.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const need = textWidth(text, select);
    if (need > room + 1)
      push("cut (select)", select, text, `needs ${Math.round(need)}px, has ${Math.round(room)}px`);
  }
  for (const input of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input[placeholder], textarea[placeholder]",
  )) {
    if (!shown(input) || input.value || input.tagName === "TEXTAREA") continue;
    const text = n(input.placeholder);
    const s = getComputedStyle(input);
    const room = input.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const need = textWidth(text, input);
    if (need > room + 1)
      push(
        "cut (placeholder)",
        input,
        text,
        `needs ${Math.round(need)}px, has ${Math.round(room)}px`,
      );
  }
  return out;
}

/**
 * The contrast audit from src/dev. Its body-text pass reads a fixed list of
 * tags (p, h1..h3, li, strong, span.hint), which misses labels, captions and
 * card lines in divs and spans; here that one query is widened to every
 * element with its own text, so the same arithmetic covers all of it.
 * Disabled controls are left out (WCAG holds inactive components to no
 * minimum), large text is held to 3:1, and with a dialog open only the
 * dialog counts.
 */
function contrastInPage() {
  const BODY = "p, h1, h2, h3, li, strong, span.hint";
  const dialogs = [...document.querySelectorAll("[role=dialog], [role=alertdialog]")].filter(
    (d) => d.getBoundingClientRect().width > 0,
  );
  const root = dialogs[dialogs.length - 1];
  const outside = root
    ? [...document.body.querySelectorAll("*")].filter((el) => !root.contains(el))
    : [];
  // Inside a disabled control, or a control with no visible text (an icon
  // button, whose only text is its aria-label): not text a user reads.
  const disabled = [...document.body.querySelectorAll<HTMLElement>("*")].filter(
    (el) =>
      el.closest(":disabled, [aria-disabled=true]") ||
      (el.matches("button, a, [role=button]") && !el.innerText.trim() && el.tagName !== "INPUT"),
  );
  const large = [...document.body.querySelectorAll("*")].filter((el) => {
    const s = getComputedStyle(el);
    const px = parseFloat(s.fontSize);
    return px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700);
  });
  const withText = [...(root ?? document.body).querySelectorAll<HTMLElement>("*")].filter(
    (el) =>
      !el.closest("svg, script, style, .kit-print") &&
      [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()),
  );
  for (const el of [...outside, ...disabled]) el.classList.add("audit-skip");
  for (const el of large) el.classList.add("audit-large");
  const doc = document as unknown as { querySelectorAll: (sel: string) => unknown };
  const original = document.querySelectorAll.bind(document);
  doc.querySelectorAll = (sel: string) => (sel === BODY ? withText : original(sel));
  try {
    const audit = (
      window as unknown as {
        __auditContrast?: () => {
          selector: string;
          text: string;
          state: string;
          ratio: number;
          fg: string;
          bg: string;
        }[];
      }
    ).__auditContrast;
    return (audit?.() ?? []).filter(
      (f) =>
        !f.selector.includes("audit-skip") &&
        f.text !== "" &&
        !(f.selector.includes("audit-large") && f.ratio >= 3),
    );
  } finally {
    delete (doc as { querySelectorAll?: unknown }).querySelectorAll;
    for (const el of [...outside, ...disabled]) el.classList.remove("audit-skip");
    for (const el of large) el.classList.remove("audit-large");
  }
}

type Ctx = { page: Page; lang: Locale; T: (key: Key) => string };
type Step = { name: string; go?: (c: Ctx) => Promise<void> };
type Flow = { name: string; url: string; steps: Step[] };

const nav = (c: Ctx, i: number) => c.page.locator(".sidebar-nav .tab-item").nth(i).click();
const rail = (c: Ctx, i: number) => c.page.locator(".settings-view .view-rail-item").nth(i).click();
// By the start of its name: a tile's name runs on into its description.
const button = (c: Ctx, key: Key) =>
  c.page
    .getByRole("button", { name: new RegExp(`^${escapeRe(c.T(key))}`) })
    .first()
    .click();
const menuItem = (c: Ctx, key: Key) =>
  c.page
    .getByRole("menuitem", { name: c.T(key), exact: true })
    .first()
    .click();
const dialog = (c: Ctx) => c.page.locator("[role=dialog], [role=alertdialog]").last().waitFor();
const escape = (c: Ctx) => c.page.keyboard.press("Escape");
const willPick = (c: Ctx, ...answers: unknown[]) =>
  c.page.evaluate((queued) => {
    (window as unknown as { __silentsiloDialogAnswers?: unknown[] }).__silentsiloDialogAnswers =
      queued;
  }, answers);
const pwRow = (c: Ctx, name: string) =>
  c.page
    .locator(".pw-row")
    .filter({ has: c.page.locator(".pw-row-service", { hasText: name }) })
    .click();
const card = (c: Ctx, name: string) =>
  c.page.locator(".grid-card").filter({ has: c.page.getByText(name, { exact: true }) });
/** Right-clicks a card; at the narrow size the details panel lies over the
 * grid, so it is closed first. */
async function fileMenu(c: Ctx, name: string) {
  const close = c.page.locator(".details-close");
  if (await close.isVisible()) await close.click();
  await card(c, name).click({ button: "right" });
  await c.page.getByRole("menuitem").first().waitFor();
}

const SETTINGS_SECTIONS = [
  "overview",
  "backup",
  "recovery",
  "keys",
  "devices",
  "auto-import",
  "advanced",
  "general",
  "browser",
  "ssh",
  "updates",
];
const STORE_KINDS = [
  "OneDrive",
  "Dropbox",
  "Google Drive",
  "iCloud Drive",
  "folder",
  "S3",
  "WebDAV",
  "SFTP",
];

const FLOWS: Flow[] = [
  {
    name: "picker",
    url: "/?mock=picker",
    steps: [
      { name: "silo list" },
      {
        name: "app settings",
        go: async (c) => {
          await c.page.getByRole("button", { name: c.T("start.app_settings") }).click();
          await dialog(c);
        },
      },
      ...[1, 2, 3].map((i) => ({
        name: `app settings tab ${i + 1}`,
        go: async (c: Ctx) => {
          await c.page.getByRole("dialog").getByRole("tab").nth(i).click();
        },
      })),
    ],
  },
  {
    name: "join from storage",
    url: "/?mock=picker",
    steps: [{ name: "join", go: (c) => button(c, "welcome.join") }],
  },
  {
    name: "first run",
    url: "/?mock=empty",
    steps: [
      { name: "new silo" },
      { name: "enrolment", go: (c) => button(c, "start.create") },
      { name: "recovery code step", go: (c) => button(c, "start.enroll_use_key") },
      { name: "recovery code shown", go: (c) => button(c, "first.create_code") },
      { name: "backup step", go: (c) => button(c, "first.written") },
    ],
  },
  {
    name: "unlock",
    url: "/?mock=unlock",
    steps: [
      { name: "security key" },
      { name: "recovery code", go: (c) => button(c, "unlock.lost_key") },
    ],
  },
  { name: "unlock password", url: "/?mock=unlock&password", steps: [{ name: "password" }] },
  {
    name: "unlock damaged copy",
    url: "/?mock=unlock&corrupt",
    steps: [
      {
        name: "rebuild offer",
        go: async (c) => {
          await button(c, "unlock.unlock");
          await dialog(c);
        },
      },
    ],
  },
  {
    name: "files",
    url: "/?mock=unlocked&livefiles",
    steps: [
      {
        name: "grid",
        go: async (c) => {
          await card(c, "Passport scan.pdf").waitFor();
        },
      },
      {
        name: "add menu",
        go: async (c) => {
          await c.page.locator(".btn-add-new").click();
          await c.page.getByRole("menuitem").first().waitFor();
        },
      },
      {
        name: "new folder dialog",
        go: async (c) => {
          await menuItem(c, "files.new_folder");
          await dialog(c);
        },
      },
      {
        name: "context menu",
        go: async (c) => {
          await escape(c);
          await fileMenu(c, "Passport scan.pdf");
        },
      },
      { name: "info and versions", go: (c) => menuItem(c, "files.info") },
      {
        name: "move to dialog",
        go: async (c) => {
          await fileMenu(c, "Passport scan.pdf");
          await menuItem(c, "files.move_to");
          await dialog(c);
        },
      },
      {
        name: "list view",
        go: async (c) => {
          await escape(c);
          await c.page.getByRole("button", { name: c.T("files.list_view") }).click();
        },
      },
    ],
  },
  {
    name: "shell dialogs",
    url: "/?mock=unlock&dialogs",
    steps: [
      {
        name: "add to silo",
        go: async (c) => {
          await button(c, "unlock.unlock");
          await dialog(c);
        },
      },
    ],
  },
  {
    name: "favourites",
    url: "/?mock=unlocked",
    steps: [{ name: "favourites", go: (c) => nav(c, 0) }],
  },
  {
    name: "passwords",
    url: "/?mock=unlocked",
    steps: [
      { name: "list", go: (c) => nav(c, 2) },
      { name: "login", go: (c) => pwRow(c, "GitHub") },
      { name: "card", go: (c) => pwRow(c, "Personal Visa") },
      { name: "identity", go: (c) => pwRow(c, "Home address") },
      { name: "ssh key", go: (c) => pwRow(c, "Work laptop key") },
      { name: "note", go: (c) => pwRow(c, "Wi-Fi at the cabin") },
      {
        name: "add menu",
        go: async (c) => {
          await button(c, "pw.add_entry");
          await c.page.getByRole("menuitem").first().waitFor();
        },
      },
      { name: "editor, login", go: (c) => menuItem(c, "pw.type_login") },
      {
        name: "editor, card",
        go: async (c) => {
          await button(c, "common.cancel");
          await button(c, "pw.add_entry");
          await menuItem(c, "pw.type_card");
        },
      },
      {
        name: "editor, identity",
        go: async (c) => {
          await button(c, "common.cancel");
          await button(c, "pw.add_entry");
          await menuItem(c, "pw.type_identity");
        },
      },
      {
        name: "editor, ssh key",
        go: async (c) => {
          await button(c, "common.cancel");
          await button(c, "pw.add_entry");
          await menuItem(c, "pw.type_ssh_key");
        },
      },
      {
        name: "editing an entry",
        go: async (c) => {
          await button(c, "common.cancel");
          await pwRow(c, "GitHub");
          await button(c, "pw.edit");
        },
      },
    ],
  },
  {
    name: "passwords dialogs",
    url: "/?mock=unlocked",
    steps: [
      {
        name: "recently deleted",
        go: async (c) => {
          await nav(c, 2);
          await button(c, "pw.trash_button");
          await dialog(c);
        },
      },
      {
        name: "export choice",
        go: async (c) => {
          await escape(c);
          await button(c, "pw.export_all");
          await dialog(c);
        },
      },
      {
        name: "export, SilentSilo file",
        go: async (c) => {
          await c.page
            .getByRole("dialog")
            .getByRole("button", { name: new RegExp(`^${c.T("pw.export_sse_button")}`) })
            .click();
          await dialog(c);
        },
      },
      {
        name: "export, KeePass file",
        go: async (c) => {
          await escape(c);
          await button(c, "pw.export_all");
          await c.page
            .getByRole("dialog")
            .getByRole("button", { name: new RegExp(`^${c.T("pw.export_kdbx_button")}`) })
            .click();
          await dialog(c);
        },
      },
      {
        name: "import, choose category",
        go: async (c) => {
          await escape(c);
          await willPick(c, "D:\\Exports\\Chrome Passwords.csv");
          await c.page
            .locator(".view-toolbar")
            .getByRole("button", { name: c.T("pw.import"), exact: true })
            .click();
          await dialog(c);
        },
      },
      {
        name: "import, KeePass password",
        go: async (c) => {
          await escape(c);
          await willPick(c, "D:\\Exports\\Passwords.kdbx");
          await c.page
            .locator(".view-toolbar")
            .getByRole("button", { name: c.T("pw.import"), exact: true })
            .click();
          await dialog(c);
        },
      },
    ],
  },
  {
    name: "health",
    url: "/?mock=unlocked",
    steps: [
      { name: "health", go: (c) => nav(c, 3) },
      {
        name: "after a check",
        go: async (c) => {
          await button(c, "dlg.health_check_now");
          await c.page.waitForTimeout(800);
        },
      },
    ],
  },
  {
    name: "trash",
    url: "/?mock=unlocked",
    steps: [
      { name: "trash", go: (c) => nav(c, 4) },
      {
        name: "empty trash confirm",
        go: async (c) => {
          await button(c, "trash.empty");
          await dialog(c);
        },
      },
    ],
  },
  { name: "activity", url: "/?mock=unlocked", steps: [{ name: "activity", go: (c) => nav(c, 5) }] },
  {
    name: "settings",
    url: "/?mock=unlocked",
    steps: SETTINGS_SECTIONS.map((section, i) => ({
      name: section,
      go: async (c: Ctx) => {
        if (i === 0) await nav(c, 6);
        await rail(c, i);
      },
    })),
  },
  {
    name: "backup destinations",
    url: "/?mock=unlocked",
    steps: [
      {
        name: "add form",
        go: async (c) => {
          await nav(c, 6);
          await rail(c, 1);
          await button(c, "backup.add_another");
        },
      },
      ...STORE_KINDS.map((kind, i) => ({
        name: `add form, ${kind}`,
        go: async (c: Ctx) => {
          await c.page.getByRole("radio").nth(i).click();
        },
      })),
    ],
  },
  {
    name: "keys",
    url: "/?mock=unlocked",
    steps: [
      {
        name: "add a phone",
        go: async (c) => {
          await nav(c, 6);
          await rail(c, 3);
          await button(c, "set.add_phone");
        },
      },
      {
        name: "add an unlock password",
        go: async (c) => {
          await escape(c);
          await nav(c, 6);
          await rail(c, 3);
          await button(c, "settings.password_add");
        },
      },
    ],
  },
  {
    name: "silo dialogs",
    url: "/?mock=unlocked",
    steps: [
      {
        name: "replace the key, confirm",
        go: async (c) => {
          await nav(c, 6);
          await rail(c, 6);
          await button(c, "rotate.title");
          await dialog(c);
        },
      },
      {
        name: "turn off recovery, confirm",
        go: async (c) => {
          await escape(c);
          await button(c, "recovery.off_title");
          await dialog(c);
        },
      },
    ],
  },
  {
    name: "set up again",
    url: "/?mock=unlocked&rejoin",
    steps: [
      {
        name: "rejoin dialog",
        go: async (c) => {
          await c.page
            .getByRole("button", { name: c.T("start.sync_now") })
            .first()
            .click();
          await dialog(c);
        },
      },
    ],
  },
  {
    name: "browser fill",
    url: "/?mock=unlocked&fill=mismatch",
    steps: [{ name: "fill question", go: (c) => dialog(c) }],
  },
  {
    name: "ssh sign",
    url: "/?mock=unlocked&sign",
    steps: [{ name: "sign question", go: (c) => dialog(c) }],
  },
  {
    name: "auto-type",
    url: "/?mock=unlocked&autotype",
    steps: [{ name: "auto-type question", go: (c) => dialog(c) }],
  },
];

type Finding = {
  group: "layout" | "translation" | "contrast";
  kind: string;
  lang: Locale;
  size: string;
  screen: string;
  where: string;
  text: string;
  detail: string;
};

for (const flow of FLOWS) {
  for (const size of SIZES) {
    test(`${flow.name} @ ${size.name}`, async ({ page }, testInfo) => {
      test.setTimeout(300_000);
      // A step that cannot be reached is reported, not waited on.
      page.setDefaultTimeout(8_000);
      await page.setViewportSize({ width: size.width, height: size.height });
      const findings: Finding[] = [];
      const errors: string[] = [];
      // What English shows on each step, for the comparison.
      const english = new Map<string, Set<string>>();

      for (const lang of LANGS) {
        const T = (key: Key) => tr(lang, key);
        const c: Ctx = { page, lang, T };
        // What the last language left behind (list view, a closed panel)
        // would change this one's screens.
        if (page.url().startsWith("http")) await page.evaluate(() => localStorage.clear());
        // Init scripts run in the order added, so the latest language wins.
        await page.addInitScript((l) => localStorage.setItem("silentsilo.language", l), lang);
        await page.goto(flow.url);
        await page.locator("#root *").first().waitFor();
        await page.addStyleTag({
          content:
            "*, *::before, *::after { animation: none !important; transition: none !important; }",
        });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(300);

        for (const step of flow.steps) {
          const screen = `${flow.name}: ${step.name}`;
          try {
            if (step.go) await step.go(c);
            await page.waitForTimeout(250);
          } catch (e) {
            errors.push(`[${lang}] ${screen}: could not reach (${String(e).split("\n")[0]})`);
            await page.screenshot({
              path: testInfo.outputPath(`unreached-${lang}-${step.name.replace(/\W+/g, "-")}.png`),
            });
            break;
          }
          // I18N_SHOTS=1 keeps a picture of every step, to look at by hand.
          if (process.env.I18N_SHOTS) {
            await page.screenshot({
              path: testInfo.outputPath(`${lang}-${step.name.replace(/\W+/g, "-")}.png`),
            });
          }
          const raw = await page.evaluate(auditInPage);
          const add = (f: Omit<Finding, "lang" | "size" | "screen">) =>
            findings.push({ ...f, lang, size: size.name, screen });

          for (const l of raw.layout) {
            // An ellipsis on a name the user chose is the design, not a fault.
            if (isData(l.text)) continue;
            add({ group: "layout", kind: l.kind, where: l.where, text: l.text, detail: l.detail });
          }

          const texts = new Set(raw.texts.map((t) => t.text));
          if (lang === "en") english.set(screen, texts);
          const seen = new Set<string>();
          for (const t of raw.texts) {
            const label = t.attr ? `[${t.attr}] ` : "";
            if (seen.has(label + t.text)) continue;
            seen.add(label + t.text);
            if (KEYS.has(t.text)) {
              add({
                group: "translation",
                kind: "raw key",
                where: t.where,
                text: t.text,
                detail: label,
              });
              continue;
            }
            if (/\{[a-z_]+\}/i.test(t.text) && !isData(t.text)) {
              add({
                group: "translation",
                kind: "placeholder left in",
                where: t.where,
                text: t.text,
                detail: label,
              });
              continue;
            }
            if (lang === "en") continue;
            if (!english.get(screen)?.has(t.text)) continue;
            if (!isWordy(t.text) || isData(t.text) || SAME_OK[lang].has(t.text)) continue;
            const keys = keysFor(t.text);
            if (keys.length) {
              const local = (k: Key) => forms(TRANSLATIONS[lang][k] as Translated | undefined);
              // A language that keeps the English word on purpose (Slot, Backup).
              if (
                keys.some((k) => local(k).some((v) => forms(en[k].text as Translated).includes(v)))
              )
                continue;
              const missing = keys.filter((k) => local(k).length === 0);
              if (missing.length)
                add({
                  group: "translation",
                  kind: "no translation (falls back to English)",
                  where: t.where,
                  text: t.text,
                  detail: `${label}key ${missing.join(", ")}`,
                });
              else
                add({
                  group: "translation",
                  kind: "English shown though translated",
                  where: t.where,
                  text: t.text,
                  detail: `${label}key ${keys.join(", ")}`,
                });
            } else {
              add({
                group: "translation",
                kind: "English not in the catalog",
                where: t.where,
                text: t.text,
                detail: label,
              });
            }
          }

          // Contrast does not depend on the window size; once is enough, in
          // both themes.
          if (size.name === "1200x800") {
            for (const scheme of ["dark", "light"] as const) {
              await page.emulateMedia({ colorScheme: scheme });
              await page.waitForTimeout(100);
              for (const f of await page.evaluate(contrastInPage)) {
                add({
                  group: "contrast",
                  kind: `contrast ${f.ratio}:1 (${scheme}, ${f.state})`,
                  where: f.selector.replace(/\.audit-(skip|large)/g, ""),
                  text: f.text,
                  detail: `${f.fg} on ${f.bg}`,
                });
              }
            }
            await page.emulateMedia({ colorScheme: "dark" });
          }
        }
      }

      writeFileSync(
        testInfo.outputPath("i18n-findings.json"),
        JSON.stringify({ findings, errors }, null, 1),
      );

      // One line per finding, with the languages and steps it shows in.
      const lines = new Map<string, { langs: Set<Locale>; screens: Set<string> }>();
      for (const f of findings) {
        const line = `${f.group} | ${f.kind} | ${f.where} | "${f.text}" | ${f.detail.replace(/\d+px/g, "Npx")}`;
        const entry = lines.get(line) ?? { langs: new Set(), screens: new Set() };
        entry.langs.add(f.lang);
        entry.screens.add(f.screen);
        lines.set(line, entry);
      }
      const report = [
        ...errors,
        ...[...lines]
          .map(
            ([line, e]) => `[${[...e.langs].join(",")}] ${line} | on: ${[...e.screens].join("; ")}`,
          )
          .sort(),
      ];
      if (report.length) throw new Error(`${report.length} findings:\n${report.join("\n")}`);
    });
  }
}
