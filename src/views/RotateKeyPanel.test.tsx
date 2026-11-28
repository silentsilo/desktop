import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { RotateKeyPanel } from "./RotateKeyPanel";
import type { SecurityKeyInfo } from "../lib/types";

const key: SecurityKeyInfo = {
  kind: "fido2",
  credential_id: "aa11",
  public_key: "",
  key_slot: 1,
  rp_id: "silentsilo.com",
  label: "YubiKey",
  wrapped_dek: "ef",
  platform: false,
  usable: true,
};

const pending = (keys: SecurityKeyInfo[], passwordSet: boolean) =>
  renderToStaticMarkup(
    <RotateKeyPanel
      os="windows"
      busy={false}
      keys={keys}
      progress={null}
      onRotate={() => {}}
      pending
      onResume={() => {}}
      passwordSet={passwordSet}
      archiveTargets={0}
    />,
  );

const finishButton = (html: string) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Finish with YubiKey/)?.[0] ?? "";

describe("finishing a key change", () => {
  it("waits for the password before a key can finish it, so it is not dropped", () => {
    const html = pending([key], true);
    expect(finishButton(html)).toContain("disabled");
  });

  it("lets a key finish at once on a silo without a password", () => {
    const html = pending([key], false);
    expect(finishButton(html)).not.toContain("disabled");
  });

  it("asks for the password on a silo no key here opens", () => {
    const html = pending([], true);
    expect(html).toContain("Type the unlock password to finish.");
    expect(html).not.toContain("Choose any enrolled key");
    // Nothing else opens it here: the password cannot be dropped.
    expect(html).not.toContain("Keep the unlock password");
  });

  it("lets a key finish and drop the password only by unticking it", () => {
    const html = pending([key], true);
    expect(html).toMatch(/<input type="checkbox" checked=""/);
    expect(html).toContain("Keep the unlock password");
    expect(html).toContain("Whoever knows it can still open the silo after the change");
  });
});
