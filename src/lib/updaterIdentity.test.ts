import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { DOWNLOAD_PAGE } from "./updater";

// Every installed copy carries these values. Change any of them and those
// copies stop hearing about new versions (or lose their data folder and
// keyring entries), with nothing left to reach them through. Only with a
// transition plan: a release that knows both the old and the new value
// first, shipped and installed widely, before the old one goes.

/** Read by every copy from the bridge release on (docs/ARCHITECTURE.md, "Updates"), and
 * the download page they open. */
const LATEST_JSON = "https://silentsilo.com/latest.json";
const LATEST_JSON_FALLBACK =
  "https://raw.githubusercontent.com/silentsilo/website/main/public/latest.json";
const DOWNLOAD = "https://silentsilo.com/download/";

const IDENTIFIER = "com.silentsilo.desktop";
const PRODUCT_NAME = "SilentSilo";

type TauriConf = {
  productName: string;
  identifier: string;
};

const conf = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../../src-tauri/tauri.conf.json"), "utf8"),
) as TauriConf;

const check = fs.readFileSync(
  path.resolve(__dirname, "../../src-tauri/src/update_check.rs"),
  "utf8",
);

/** A `pub const NAME: &str = "...";` from update_check.rs, however wrapped. */
function rustConst(name: string): string | undefined {
  return new RegExp(`pub const ${name}: &str =\\s*"([^"]+)";`).exec(check)?.[1];
}

describe("where every installed copy hears about a new version", () => {
  it("asks the website", () => {
    expect(rustConst("LATEST_JSON")).toBe(LATEST_JSON);
  });

  it("falls back to the website's repository on GitHub", () => {
    expect(rustConst("LATEST_JSON_FALLBACK")).toBe(LATEST_JSON_FALLBACK);
  });

  it("opens the same download page", () => {
    expect(DOWNLOAD_PAGE).toBe(DOWNLOAD);
  });
});

describe("what names this install", () => {
  it("keeps the bundle identifier that names the data folder and keyring service", () => {
    expect(conf.identifier).toBe(IDENTIFIER);
  });

  it("keeps the product name", () => {
    expect(conf.productName).toBe(PRODUCT_NAME);
  });
});
