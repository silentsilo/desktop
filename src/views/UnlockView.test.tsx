import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { UnlockView } from "./UnlockView";
import type { Bootstrap } from "../lib/types";

function bootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  return {
    os: "windows",
    provisioned: true,
    locked: true,
    fido_available: true,
    fido_key_present: false,
    fido_enrolled: false,
    fido_backup_enrolled: false,
    platform_authenticator: true,
    portable_enrolled: false,
    platform_enrolled: false,
    password_set: false,
    recovery_set: true,
    key_usable_here: false,
    silo: null,
    ...overrides,
  };
}

const screen = (b: Bootstrap) =>
  renderToStaticMarkup(
    <UnlockView
      bootstrap={b}
      busy={false}
      fidoProgress={null}
      onRetry={() => {}}
      onUnlock={() => {}}
      onUnlockWithRecovery={() => {}}
      onUnlockWithPassword={() => {}}
      onSwitchSilo={() => {}}
    />,
  );

describe("unlock screen", () => {
  it("goes straight to the code when nothing else opens the silo here", () => {
    const html = screen(bootstrap());
    expect(html).toContain("Recovery code");
    expect(html).not.toContain("Use a key instead");
  });

  it("offers no key on a silo whose keys were all removed", () => {
    // The keys file holds only tombstones: it exists, but nothing in it opens.
    const html = screen(bootstrap({ fido_enrolled: true, password_set: true }));
    expect(html).toContain("Unlock password");
    expect(html).not.toContain("Use a key instead");
  });

  it("offers the key beside the password when one is enrolled", () => {
    const html = screen(
      bootstrap({ fido_enrolled: true, portable_enrolled: true, password_set: true }),
    );
    expect(html).toContain("Use a key instead");
  });
});
