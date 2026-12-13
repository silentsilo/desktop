import type { Os, PlatformStatus } from "../lib/types";

/**
 * A stand-in for the Rust side, so the pre-unlock screens can be opened in a
 * plain browser.
 *
 * Those screens, the silo picker, enrolment, unlock, recovery, are the ones
 * whose layout most needs looking at, and the ones hardest to reach: each
 * visit otherwise means provisioning a silo, touching a security key, and
 * tearing it all down again. Anything past unlocking is deliberately not
 * mocked; that needs real data and a real vault.
 *
 * Development only, and only when asked for with `?mock`, the build strips
 * this entirely, so it cannot become a way into a real silo.
 */

type Handler = (args: Record<string, unknown>) => unknown;

const silos = [
  {
    id: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    name: "Personal",
    path: "C:\\Users\\alex\\Documents\\SilentSilo\\Personal",
    last_opened: Math.floor(Date.now() / 1000) - 3600,
    present: true,
    unlocked: true,
  },
  {
    id: "1a2b3c4d-5e6f-7081-9203-a4b5c6d7e8f9",
    name: "Work, a deliberately long name that has to truncate",
    path: "E:\\Backups\\SilentSilo\\Work with a very long path that will not fit on one line",
    last_opened: Math.floor(Date.now() / 1000) - 86400 * 9,
    present: false,
    unlocked: false,
  },
];

const ROOT_ID = "00000000-0000-0000-0000-0000000000ff";

/// Where the save pickers pretend to point, and what is already sitting
/// there. Two of the silo's own file names, so the overwrite question has
/// something to name and the "save the rest" path still writes something.
const MOCK_SAVE_DIR = "D:\\Saved";
const MOCK_ALREADY_ON_DISK = new Set(["Passport scan.pdf", "Archive 2019.zip"]);

/// Which entries are starred. Mutable so the context menu's star does
/// something here rather than looking broken.
const starred = new Set<string>(["33333333-3333-3333-3333-333333333333"]);

/// Files whose opening was cancelled, as the app keeps them.
const openCancelled = new Set<string>();

function folder(id: string, name: string, path: string, parentId: string | null = null) {
  return {
    kind: "folder",
    id,
    parent_id: parentId,
    name,
    path,
    created_at: 1700049600,
    updated_at: 1700049600,
    favorite: starred.has(id),
  };
}

function file(id: string, name: string, size: number) {
  return {
    kind: "file",
    id,
    folder_id: "00000000-0000-0000-0000-0000000000ff",
    name,
    blob_id: id,
    size_bytes: size,
    mime_type: "application/octet-stream",
    content_hash: null,
    created_at: 1700049600,
    updated_at: 1700049600,
    favorite: starred.has(id),
  };
}

function flag(name: string): boolean {
  return new URLSearchParams(location.search).has(name);
}

/// `?os=macos` renders every screen with the Mac's words, so the platform
/// strings can be looked at, and walked by Playwright, without a Mac.
/** `?platform=no_tpm` (any `PlatformStatus`) shows the enrolment hint for
 * that reason; without it, the answer `?nohello` implies. */
function platformStatus(): PlatformStatus {
  const v = new URLSearchParams(location.search).get("platform");
  if (v) return v as PlatformStatus;
  if (os() === "linux") return "absent";
  return flag("nohello") ? "not_set_up" : "ready";
}

function os(): Os {
  const v = new URLSearchParams(location.search).get("os");
  return v === "macos" || v === "linux" ? v : "windows";
}

/** Which screen to render, since they are chosen by backend state. */
function scenario(): string {
  return new URLSearchParams(location.search).get("mock") || "picker";
}

/// Set by `silo_open`, so the `reopen` scenario can model the case the
/// picker cannot show on its own: stepping into a silo that was left
/// unlocked, where no key is asked for and the explorer has to arrive
/// already pointed at a folder.
let steppedInto: string | null = null;

/// Set by `vault_unlock`, because the real backend reports a session as
/// unlocked once it is. Without this the stub answered from the scenario
/// name alone, so any screen that re-read bootstrap after unlocking bounced
/// straight back to the key prompt.
let unlockedAtRuntime = false;

/// When the second target was last filled from the first, so the Copies rows
/// change after a seed the way they do against the real backend.
let seededAt: number | null = null;
// The age limit for earlier versions, as Settings, Backup last set it.
let mockVersionsAge: number | null = null;
let mockVersionsKept = 10;

/// Set by `silo_create`, so first-run continues into enrolment the way it
/// does against the real backend: a freshly created silo is provisioned,
/// open, and has no key yet, which is the one state that shows EnrollView.
let createdSilo: (typeof silos)[number] | null = null;

/// Set by `fido_enroll_primary`, which is what moves the created silo past
/// the enrolment screen and into the explorer.
let enrolledAtRuntime = false;

/// Set by `password_set`, or from the start with `?password` (a silo that
/// opens with its unlock password and has no key on this computer).
let passwordAtRuntime = false;
/// Where the answer to the dialog the mock opened goes.
let answerPassword: ((given: string | null) => void) | null = null;
const passwordSet = () => passwordAtRuntime || flag("password");

/// A rough stand-in for the backend's estimate: length and variety.
function mockAssess(password: string) {
  const words = password.split(/[-\s]+/).filter(Boolean).length;
  const strength =
    password.length < 8 ? "refused" : words >= 4 || password.length >= 16 ? "strong" : "weak";
  return {
    strength,
    guesses_log10: strength === "strong" ? 15 : strength === "weak" ? 12 : 6,
    warning: null,
    suggestions: [],
    malformed: password.trim() !== password,
  };
}

/// Set by `cancel_seed`, read by the fake fill below, so Stop does here what
/// it does against the real backend: the run ends and the command rejects
/// with the bare string the panel matches on.
let seedCancelled = false;

/// `?mock=unlocked&fill` opens the browser extension's fill question on a
/// login saved for the site; `&fill=mismatch` on one saved for another.
/// Answered once, it stays answered, as the real one does.
let fillAnswered = false;

/// `?mock=unlocked&sign` asks for an SSH signature for a known server,
/// `&sign=git` for a Git commit, `&sign=unknown` from a client that named
/// no server.
let signAnswered = false;
function mockSignPrompt() {
  const which = new URLSearchParams(location.search).get("sign");
  if (which === null || signAnswered) return null;
  return {
    request_id: "sign-1",
    key: "GitHub deploy",
    program: "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
    parent: "C:\\Program Files\\Git\\cmd\\git.exe",
    host: which === "git" || which === "unknown" ? null : "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
    user: which === "git" ? null : "git",
    namespace: which === "git" ? "git" : null,
    can_remember: which !== "unknown",
    require_reauth: false,
  };
}

/// Settings > SSH agent; `?sshtaken` as when Windows' own agent holds the pipe.
let sshAgent = {
  supported: true,
  enabled: false,
  running: false,
  problem: null as string | null,
  address: "\\\\.\\pipe\\openssh-ssh-agent",
};

/// `?save` offers a login from the browser, `?save=update` one already saved.
let saveAnswered = false;
function mockSavePrompt() {
  const which = new URLSearchParams(location.search).get("save");
  if (which === null || saveAnswered) return null;
  return {
    request_id: "save-1",
    site: "github.com",
    url: "https://github.com",
    label: "github.com",
    username: "alex@example.com",
    password: "typed-on-the-page",
    existing:
      which === "update" ? { id: "aaaaaaaa-0000-0000-0000-000000000001", label: "GitHub" } : null,
  };
}

function mockFillPrompt() {
  const which = new URLSearchParams(location.search).get("fill");
  if (which === null || fillAnswered) return null;
  return which === "mismatch"
    ? {
        request_id: "fill-1",
        site: "bank-login.example",
        label: "Bank",
        username: "alex@example.com",
        mismatch: "This login was saved for bank.example, not for bank-login.example.",
      }
    : {
        request_id: "fill-1",
        site: "github.com",
        label: "GitHub",
        username: "alex@example.com",
        mismatch: null,
      };
}

/// Settings > Browser extension, off as it ships. `?nohost` is a build
/// without the native host.
let browserExtension = {
  supported: true,
  bundled: !flag("nohost"),
  enabled: false,
  running: false,
  recent: [{ site: "github.com", label: "GitHub", at: Math.floor(Date.now() / 1000) - 600 }],
};

// ── Events ──────────────────────────────────────────────────────────
//
// The real backend reports a long job as it goes, and the two screens that
// draw those reports (the Copies panel and the status bar) cannot be looked
// at without them. Each `listen` hands over a callback id; firing it is all
// an emit is.

/// Callback ids per event name.
const listeners = new Map<string, Set<number>>();
/// What each subscription id stands for, so `unlisten` can undo it.
const subscriptions = new Map<number, { event: string; handler: number }>();

function emit(event: string, payload: unknown) {
  const w = window as unknown as Record<string, ((e: unknown) => void) | undefined>;
  for (const handler of listeners.get(event) ?? []) {
    w[`_${handler}`]?.({ event, id: handler, payload });
  }
}

/// On by default, as a silo is; `?auditoff` as one turned off before.
let mockAudit = {
  enabled: !flag("auditoff"),
  kept: !flag("auditoff"),
  organisation: false,
  org_controlled: flag("org"),
  retention_days: null as number | null,
  waiting: 0,
};

const handlers: Record<string, Handler> = {
  silo_open: (args) => {
    steppedInto = String(args.id ?? "");
    return silos.find((s) => s.id === steppedInto) ?? silos[0];
  },
  silo_create: (args) => {
    createdSilo = {
      id: "c0ffee00-0000-4000-8000-000000000001",
      name: String(args.name ?? "Silo"),
      path:
        String(args.location ?? "") ||
        `C:\\Users\\alex\\Documents\\SilentSilo\\${String(args.name ?? "Silo")}`,
      last_opened: Math.floor(Date.now() / 1000),
      present: true,
      unlocked: true,
    };
    enrolledAtRuntime = false;
    return createdSilo;
  },
  fido_enroll_primary: () => {
    enrolledAtRuntime = true;
    return null;
  },
  // Also what backing out of enrolment calls; dropping the created silo
  // returns first-run to the empty picker, same as the real backend.
  silo_forget: () => {
    createdSilo = null;
    enrolledAtRuntime = false;
    return null;
  },
  // "empty" is first-run: no silos at all, which is the state where the
  // picker has no list to fall back to.
  silo_list: () =>
    scenario() === "empty" ? (createdSilo ? [createdSilo] : []) : silos,
  // A silo mid-rotation with a leftover working copy: the shape the report
  // exists for, rather than the one where everything is fine.
  silo_report: () => ({
    app_version: "1.0.0",
    name: "Personal",
    path: String.raw`C:\Users\sam\Documents\SilentSilo\Personal`,
    silo_id: "8f14e45f-ceea-467a-9575-8bd3f1a2c4d5",
    marker_version: 1,
    formats: {
      silo_files: 1,
      marker: 1,
      index_schema: 1,
      sealed_payload: 1,
      blob: 1,
      recovery_envelope: 1,
    },
    files: [
      { name: "vault.db.enc", present: true, bytes: 1_638_400, modified: 1_755_700_000 },
      { name: "vault.db.enc.bak", present: true, bytes: 1_631_000, modified: 1_755_600_000 },
      { name: "vault.db.enc.next", present: false, bytes: null, modified: null },
      { name: "master.dek.enc", present: true, bytes: 96, modified: 1_750_000_000 },
      { name: "content.kek.enc", present: true, bytes: 96, modified: 1_750_000_000 },
      { name: "vault.salt", present: true, bytes: 16, modified: 1_750_000_000 },
      { name: "silo.json", present: true, bytes: 84, modified: 1_750_000_000 },
      { name: "keys/fido.json", present: true, bytes: 1_204, modified: 1_754_000_000 },
      { name: "keys/recovery.json", present: true, bytes: 412, modified: 1_750_000_000 },
    ],
    keys: { total: 3, platform: 1, portable: 2, revoked: 1 },
    recovery_envelope: true,
    working_copy: {
      name: "vault.sqlcipher (working copy)",
      present: true,
      bytes: 1_642_496,
      modified: 1_755_701_000,
    },
    session_left_open: false,
    sync_provider: null,
    disk_free_bytes: 129_000_000_000,
    disk_total_bytes: 639_000_000_000,
  }),
  // Mirrors the Rust matcher closely enough to exercise the warning.
  silo_sync_provider_at: (args) => {
    const path = String(args.path ?? "").toLowerCase();
    for (const [needle, name] of [
      ["onedrive", "OneDrive"],
      ["dropbox", "Dropbox"],
      ["google drive", "Google Drive"],
      ["icloud", "iCloud Drive"],
    ] as const) {
      if (path.includes(needle)) return name;
    }
    return null;
  },
  silo_default_location: (args) =>
    `C:\\Users\\alex\\Documents\\SilentSilo\\${String(args.name ?? "Silo")}`,
  // `?btoff` and `?nobt` model a radio switched off and none at all.
  bluetooth_state: () => (flag("nobt") ? "absent" : flag("btoff") ? "off" : "on"),
  app_bootstrap: () => {
    const which = scenario();
    // A silo created this session: open, keyless until enrolment finishes.
    if (createdSilo) {
      return {
        provisioned: true,
        locked: false,
        fido_available: true,
        fido_key_present: true,
        fido_enrolled: enrolledAtRuntime,
        password_set: passwordAtRuntime,
        key_usable_here: enrolledAtRuntime,
        fido_backup_enrolled: false,
        // Linux has none the app uses, as `ctap.rs` answers.
        platform_authenticator: platformStatus() === "ready",
        platform_status: platformStatus(),
        phone_available: os() === "windows" && !flag("nophone"),
        portable_enrolled: !flag("helloonly"),
        platform_enrolled: flag("helloonly"),
        os: os(),
        silo: createdSilo,
      };
    }
    // No silo open in the picker scenarios, that is what makes the picker
    // the thing on screen.
    // `reopen` starts on the picker and becomes an open, unlocked silo the
    // moment one is stepped into.
    const steppedIn = which === "reopen" && steppedInto !== null;
    const silo =
      (which === "picker" || which === "empty" || which === "reopen") && !steppedIn
        ? null
        : silos.find((s) => s.id === steppedInto) ?? silos[0];
    return {
      provisioned: silo !== null,
      locked:
        which !== "unlocked" && which !== "resume" && !steppedIn && !unlockedAtRuntime,
      fido_available: true,
      fido_key_present: true,
      fido_enrolled:
        which === "unlock" ||
        which === "recovery" ||
        which === "unlocked" ||
        which === "resume" ||
        steppedIn,
      password_set: passwordSet(),
      key_usable_here: !flag("password"),
      fido_backup_enrolled: false,
      // `?nohello` models a machine where Windows Hello was never set up, which
      // is what `WebAuthNIsUserVerifyingPlatformAuthenticatorAvailable` answers
      // false to. The enrolment screen drops a button in that case, and that
      // branch had no way of being looked at.
      // Linux has none the app uses, as `ctap.rs` answers.
      platform_authenticator: platformStatus() === "ready",
      platform_status: platformStatus(),
      // `?nophone` models Windows 10, where Windows offers no phone.
      phone_available: os() === "windows" && !flag("nophone"),
      // `?helloonly` models a silo whose only way in is Windows Hello, which
      // is what changes the unlock screen's instruction: telling that user to
      // insert a key sends them looking for hardware they do not own.
      portable_enrolled: !flag("helloonly"),
      platform_enrolled: flag("helloonly"),
      os: os(),
      silo,
    };
  },
  // Configured, because the per-file badges only exist once a backup does.
  // ?archive gives the silo an append-only copy, which is what changes the
  // wording of the delete-for-good dialogs.
  sync_status: () => ({
    configured: true,
    pending_ops: 1,
    archive_targets: flag("archive") ? 1 : 0,
  }),
  // `?mock=unlocked&behind` puts the app in the state a device reaches after
  // being away while the silo was compacted, which is otherwise unreachable
  // in a preview: it needs two devices, a bucket, and a month of clock.
  // The shared Gmail/Bank password reads as breached, so the Health panel's
  // check has something to show without a network.
  pwned_range: (args) =>
    args.prefix === "E891C"
      ? "6C1AF0DBD3E66DB4267118C543E2848818D:31337\n0000000000000000000000000000000000A:0"
      : "0000000000000000000000000000000000A:0",
  // Any picture reads as a two-factor QR code.
  qr_from_pixels: () =>
    "otpauth://totp/Example:you@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example",
  // Rust rate-limits it and wakes the loop; nothing to model here.
  sync_user_here: () => null,
  // `?keyreplaced` models a bucket whose content key was rolled back or
  // overwritten, which needs someone with write access to the storage to
  // reproduce and must never be reported as "rejoin".
  sync_now: () => {
    const report = {
      silo_id: silos[0]!.id,
      configured: true,
      ops_pushed: 0,
      ops_fetched: 0,
      ops_applied: 0,
      blobs_uploaded: 0,
      blobs_failed: 0,
      blobs_restored: 0,
      renamed: [],
      needs_rebuild: flag("behind"),
      // `?rejoin`: the key was replaced on another device.
      needs_rejoin: flag("rejoin"),
      key_material_replaced: flag("keyreplaced"),
      compacted: 0,
      targets: [],
    };
    if (report.needs_rebuild || report.needs_rejoin || report.key_material_replaced) {
      emit("sync-report", report);
      return report;
    }
    // `?keyremoved`: another device removed the key this silo was opened with.
    if (flag("keyremoved")) {
      emit("sync-report", report);
      emit("silo-key-removed-locked", { id: silos[0]!.id, name: silos[0]!.name });
      return report;
    }
    // One large file going up: the blob count stands still for the whole of
    // it and only the bytes move, which is what the status line shows now.
    const TICKS = 20;
    const bytesTotal = 1_610_612_736;
    return new Promise((resolve) => {
      let tick = 0;
      const timer = setInterval(() => {
        tick += 1;
        emit("sync-progress", {
          silo_id: silos[0]!.id,
          phase: "uploading",
          done: 2,
          total: 3,
          bytes_done: Math.round((tick / TICKS) * bytesTotal),
          bytes_total: bytesTotal,
          file_id: null,
          name: "Archive 2019.zip",
        });
        if (tick >= TICKS) {
          clearInterval(timer);
          const finished = { ...report, ops_pushed: 3, blobs_uploaded: 1 };
          emit("sync-report", finished);
          resolve(finished);
        }
      }, 150);
    });
  },
  // Three imaginary files, so Ctrl+V exercises the import path (and the
  // disk-space check in front of it) without a real clipboard.
  clipboard_file_paths: () => ["C:\\tmp\\a.bin", "C:\\tmp\\b.bin", "C:\\tmp\\c.bin"],
  // ?fullcopy starts with the setting already on, so both states of the
  // toggle can be looked at.
  full_copy_status: () => ({
    enabled: flag("fullcopy"),
    missing: 1,
    missing_bytes: 4_194_304,
  }),
  set_full_copy: () => null,
  vault_rebuild_from_snapshot: () => 12,
  // Two changes made here kept across setting the silo up again.
  vault_rejoin_here: () => 2,
  // ?nospace and ?tightspace put the two warnings on screen. The real ones
  // need a genuinely full disk, which is not something to arrange by hand.
  vault_disk_space: (args) => {
    const paths = (args.paths as string[]) ?? [];
    const wanted = paths.length * 250 * 1024 * 1024;
    const headroom = 2 * 1024 * 1024 * 1024;
    const available = flag("nospace") ? 40 * 1024 * 1024 : flag("tightspace") ? headroom : 120 * 1024 * 1024 * 1024;
    const verdict = available < wanted ? "insufficient" : available < wanted + headroom ? "tight" : "fine";
    return {
      available_bytes: available,
      total_bytes: 500 * 1024 * 1024 * 1024,
      verdict,
      wanted_bytes: wanted,
      headroom_bytes: headroom,
    };
  },

  // `?lockedfolders` is the locked silo: the list is sealed under the
  // content key, so there is no answer to give, and the panel has to say so
  // rather than draw an empty list.
  protected_folders_list: () =>
    flag("lockedfolders")
      ? Promise.reject("Unlock the silo first.")
      : [
          { path: "C:\\Users\\alex\\Documents\\Taxes", target: "/Taxes" },
          { path: "D:\\Photos\\2026", target: "/2026" },
        ],
  protected_folders_add: () => null,
  protected_folders_remove: () => null,
  protected_folders_scan: () => ({ imported: 3, skipped: 1 }),
  // Slow enough to see the progress count move, since that is the part of
  // fetching everything worth looking at.
  sync_fetch_blob: () => new Promise((resolve) => setTimeout(resolve, 400)),
  // Active, because that state carries the most of this card: a status
  // line, two actions and the footnote under them.
  // `?norecovery` models a silo that has never had a code, which is what puts
  // the setup wizard on screen. Without it that screen only ever appeared on
  // a real first run.
  recovery_status: () =>
    flag("norecovery")
      ? { enabled: false, created_at: null, required: false }
      : {
          enabled: true,
          created_at: 1_769_000_000,
          required: flag("helloonly") || passwordSet(),
        },
  // A different code every call, like the real command, which mints one and
  // overwrites the stored envelope. The old fixed string made a double call
  // look identical to a single one on screen, which is precisely the bug this
  // screen cannot afford to hide.
  recovery_generate: () => ({
    code: Array.from({ length: 8 }, () =>
      Array.from(
        { length: 4 },
        () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)],
      ).join(""),
    ).join("-"),
    unchanged_targets: [],
  }),
  // Reached by pressing Unlock, so the real path runs rather than the app
  // being dropped into a state it never enters by itself.
  vault_unlock: () => {
    unlockedAtRuntime = true;
    return { vault_id: silos[0]!.id, created_at: 1700049600, revision: 42 };
  },
  // Any password but "wrong" opens: the screens around it are what is
  // looked at here.
  vault_unlock_with_password: (args) => {
    if (String(args.password ?? "") === "wrong") {
      throw "That password does not open this silo.\u001ferr.password_wrong";
    }
    unlockedAtRuntime = true;
    return { vault_id: silos[0]!.id, created_at: 1700049600, revision: 42 };
  },
  password_status: () => ({
    set: passwordSet(),
    created_at: passwordSet() ? 1_769_000_000 : null,
    // The mock silo has keys, so the password can go.
    removable: true,
    confirms_with_password: flag("password"),
    organisation: false,
  }),
  password_assess: (args) => mockAssess(String(args.password ?? "")),
  password_set: () =>
    new Promise((resolve) =>
      setTimeout(() => {
        passwordAtRuntime = true;
        resolve(null);
      }, 600),
    ),
  // With `?password` there is no key here, so removing asks for the
  // password in the app's dialog first, as the real backend does.
  password_remove: () =>
    new Promise((resolve, reject) => {
      if (!flag("password")) {
        passwordAtRuntime = false;
        resolve([]);
        return;
      }
      answerPassword = (given) => {
        emit("password-confirm-done", 1);
        if (given === null) {
          reject("The password was not given, so nothing changed.\u001ferr.password_ask_cancelled");
          return;
        }
        passwordAtRuntime = false;
        resolve([]);
      };
      emit("password-confirm", {
        id: 1,
        prompt: {
          code: "verify_password",
          params: { purpose: "password_remove" },
          text: "Type the current unlock password to remove it.",
        },
        retry: false,
      });
    }),
  password_confirm_answer: (args) => {
    answerPassword?.((args.password as string | null) ?? null);
    answerPassword = null;
    return null;
  },
  // What the join screen finds in any storage it is pointed at.
  vault_preview_join: () => ({
    vault_id: silos[0]!.id,
    key_labels: ["YubiKey 5C"],
    has_password: flag("password"),
  }),
  vault_meta: () => ({ vault_id: silos[0]!.id, created_at: 1700049600, revision: 42 }),
  vault_root_folder: () => folder(ROOT_ID, "root", "/"),
  // Named so the shell dialogs, which navigate by id rather than listing
  // from the root each time, can be browsed rather than stalling on the
  // first step into a subfolder.
  vault_get_folder: (args) => {
    const id = String(args.folderId ?? "");
    const named: Record<string, string> = {
      "11111111-1111-1111-1111-111111111111": "Invoices",
      "22222222-2222-2222-2222-222222222222": "Photos",
    };
    const name = named[id];
    return name ? folder(id, name, `/${name}`, ROOT_ID) : folder(ROOT_ID, "root", "/");
  },
  vault_list_folder: (args) =>
    String(args.folderId ?? ROOT_ID) === ROOT_ID
      ? [
          folder("11111111-1111-1111-1111-111111111111", "Invoices", "/Invoices", ROOT_ID),
          folder("22222222-2222-2222-2222-222222222222", "Photos", "/Photos", ROOT_ID),
          file("33333333-3333-3333-3333-333333333333", "Passport scan.pdf", 2_400_000),
          file(
            "44444444-4444-4444-4444-444444444444",
            "A rather long file name that has to truncate somewhere.txt",
            8_192,
          ),
          file("77777777-7777-7777-7777-777777777777", "Archive 2019.zip", 940_000_000),
        ]
      : [],
  vault_list_all_folders: () => [
    folder(ROOT_ID, "", "/", null),
    folder("11111111-1111-1111-1111-111111111111", "Invoices", "/Invoices", ROOT_ID),
    folder("22222222-2222-2222-2222-222222222222", "Photos", "/Photos", ROOT_ID),
    folder("88888888-8888-8888-8888-888888888888", "2025", "/Invoices/2025", "11111111-1111-1111-1111-111111111111"),
  ],
  vault_folder_by_path: (args) =>
    String(args.path) === "/" ? folder(ROOT_ID, "", "/", null) : folder("11111111-1111-1111-1111-111111111111", "Invoices", String(args.path), ROOT_ID),
  // `&clash` says the destination has the first name already, for the
  // keep-both-or-skip question.
  vault_move_clashes: (args) =>
    flag("clash") ? [String((args.items as { id: string }[])[0] ? "Passport scan.pdf" : "")] : [],
  vault_move_entries: (args) => {
    const items = args.items as { id: string }[];
    return args.skipClashes
      ? { moved: items.length - 1, skipped: ["Passport scan.pdf"], failed: [] }
      : { moved: items.length, skipped: [], failed: [] };
  },
  vault_list_trash: () => [
    { ...file("55555555-5555-5555-5555-555555555555", "Old contract.pdf", 120_000), original_path: "/Invoices" },
    { ...folder("66666666-6666-6666-6666-666666666666", "Scratch", "/Scratch"), original_path: "/" },
    { ...file("55555555-5555-5555-5555-555555555556", "Screenshot 2019.png", 840_000), original_path: "/Photos" },
    { ...file("55555555-5555-5555-5555-555555555557", "notes.txt", 2_048), original_path: "/" },
  ],
  vault_purge_items: (args) => (args.ids as string[]).length,
  // Answers with hits from more than one folder, since that is the whole
  // point of the results view: the path on each row is what tells the user
  // where a match actually lives. It used to return nothing whatever was
  // typed, so the only search state the preview could show was the empty one.
  vault_search: (args) => {
    const query = String(args.query ?? "").toLowerCase().trim();
    if (!query) return [];
    const pool = [
      { entry: file("33333333-3333-3333-3333-333333333333", "Passport scan.pdf", 2_400_000), folder_path: "/" },
      {
        entry: file(
          "44444444-4444-4444-4444-444444444444",
          "A rather long file name that has to truncate somewhere.txt",
          8_192,
        ),
        folder_path: "/",
      },
      { entry: file("77777777-7777-7777-7777-777777777777", "Archive 2019.zip", 940_000_000), folder_path: "/" },
      { entry: file("88888888-8888-8888-8888-888888888888", "Invoice 2024-03.pdf", 64_000), folder_path: "/Invoices" },
      {
        entry: folder("22222222-2222-2222-2222-222222222222", "Photos", "/Photos", ROOT_ID),
        folder_path: "/",
      },
    ];
    return pool
      .filter((hit) => hit.entry.name.toLowerCase().includes(query))
      .map((hit) => ({ ...hit.entry, folder_path: hit.folder_path }));
  },
  // Four devices covering every way a row can be named: renamed by a
  // person, named only by the machine, and one that has said nothing at all
  // and falls back to a short id.
  // Enough rows to page through, and a search that filters them, so both
  // controls can be exercised without a real log behind them.
  vault_activity: (args) => {
    const q = (args.query ?? {}) as {
      search?: string;
      after?: { lamport: number } | null;
      limit?: number;
    };
    const all = Array.from({ length: 120 }, (_, i) => ({
      op_id: `op-${120 - i}`,
      lamport: 400 - i,
      device_id:
        i % 3 === 0
          ? "d0000000-0000-0000-0000-000000000002"
          : "d0000000-0000-0000-0000-000000000001",
      device_label: i % 3 === 0 ? "Work laptop" : "",
      at: Math.floor(Date.now() / 1000) - i * 3600,
      summary:
        i % 5 === 0 ? `Added report-${120 - i}.pdf` : `Renamed a folder to Invoices ${120 - i}`,
      unknown: i === 9,
    }));

    const needle = (q.search ?? "").trim().toLowerCase();
    const matching = needle
      ? all.filter(
          (e) =>
            e.summary.toLowerCase().includes(needle) ||
            e.device_label.toLowerCase().includes(needle),
        )
      : all;

    const after = q.after;
    const found = after ? matching.findIndex((e) => e.lamport < after.lamport) : 0;
    const start = found < 0 ? matching.length : found;
    const slice = matching.slice(start, start + (q.limit ?? 50));
    const last = slice[slice.length - 1];

    return {
      entries: slice,
      truncated_before: 279,
      next:
        last && start + slice.length < matching.length
          ? { lamport: last.lamport, device_id: last.device_id, op_id: last.op_id }
          : null,
      total: needle ? null : all.length,
    };
  },
  vault_list_devices: () => [
    {
      id: "d0000000-0000-0000-0000-000000000001",
      label: null,
      system_name: "HOME-DESKTOP",
      platform: os() === "macos" ? "macOS" : "Windows 11 Pro",
      is_this_device: true,
      operations: 428,
      last_change_at: Math.floor(Date.now() / 1000) - 600,
    },
    {
      id: "d0000000-0000-0000-0000-000000000002",
      label: "Work laptop",
      system_name: "SH-LAPTOP-02",
      platform: "Windows 11 Pro",
      is_this_device: false,
      operations: 96,
      last_change_at: Math.floor(Date.now() / 1000) - 86400 * 3,
    },
    {
      id: "d0000000-0000-0000-0000-000000000003",
      label: null,
      system_name: "silo-nas",
      platform: "Debian GNU/Linux 13 (trixie)",
      is_this_device: false,
      operations: 51,
      last_change_at: Math.floor(Date.now() / 1000) - 86400 * 21,
    },
    {
      id: "d0000000-0000-0000-0000-000000000004",
      label: null,
      system_name: null,
      platform: null,
      is_this_device: false,
      operations: 4,
      last_change_at: 0,
    },
    {
      id: "d0000000-0000-0000-0000-000000000005",
      label: null,
      system_name: "Pixel 8",
      platform: "Android 15",
      is_this_device: false,
      operations: 57,
      last_change_at: Math.floor(Date.now() / 1000) - 2 * 3600,
    },
  ],
  vault_set_device_label: () => null,
  vault_set_favorite: (args) => {
    const id = String(args.id);
    if (args.favorite) starred.add(id);
    else starred.delete(id);
    return null;
  },
  // Every entry the explorer can show, filtered by what is starred, so the
  // long name and the enormous file are reachable here too: those are the
  // two that break a card layout.
  vault_list_favorites: () =>
    [
      {
        ...folder("11111111-1111-1111-1111-111111111111", "Invoices", "/Invoices", ROOT_ID),
        folder_path: "/",
      },
      {
        ...folder("22222222-2222-2222-2222-222222222222", "Photos", "/Photos", ROOT_ID),
        folder_path: "/",
      },
      {
        ...file("33333333-3333-3333-3333-333333333333", "Passport scan.pdf", 2_400_000),
        folder_path: "/",
      },
      {
        ...file(
          "44444444-4444-4444-4444-444444444444",
          "A rather long file name that has to truncate somewhere.txt",
          8_192,
        ),
        folder_path: "/",
      },
      {
        ...file("77777777-7777-7777-7777-777777777777", "Archive 2019.zip", 940_000_000),
        folder_path: "/",
      },
    ].filter((hit) => starred.has(hit.id)),
  // One file in each state, so all three badges are reachable: the passport
  // is here and backed up, the long-named one is here but not yet uploaded,
  // and the third exists only in the backup.
  vault_blob_status: () => ({
    local: [
      "33333333-3333-3333-3333-333333333333",
      "44444444-4444-4444-4444-444444444444",
    ],
    unsynced: ["44444444-4444-4444-4444-444444444444"],
    missing: ["55555555-5555-5555-5555-555555555555"],
    missing_bytes: 4_194_304,
    absent: [],
    usage: {
      local_bytes: 2_408_192,
      unsynced_bytes: 8_192,
      blob_count: 2,
      unsynced_count: 1,
    },
  }),
  // The destinations list with something worth looking at: one target keeping up
  // and one that has been unplugged for weeks. The second state is the whole
  // reason the panel exists and needs a disk in a drawer to reproduce, so it
  // is the default here rather than behind a flag.
  // `?nobackup` shows the screen a silo starts on, with no destination.
  backup_targets_list: () => {
    if (flag("nobackup")) return [];
    const now = Math.floor(Date.now() / 1000);
    // Set by backup_target_seed, so the preview shows what filling a place
    // actually does to the row rather than leaving it stuck on "not written
    // to yet", which is the bug this models.
    const filled = seededAt !== null;
    return [
      {
        id: "11111111-1111-1111-1111-111111111111",
        label: "",
        config: { kind: "folder", path: "D:\\Backups\\SilentSilo" },
        last_success: now - 90,
        ops_behind: 0,
        // The 8 KB file the status line says is waiting to sync.
        blobs_behind: 1,
        retry_in: 0,
        archive: false,
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        label: "External disk, office",
        config: { kind: "folder", path: "E:\\SiloArchive" },
        last_success: filled ? seededAt! : now - 47 * 24 * 3600,
        ops_behind: filled ? 0 : 128,
        retry_in: filled ? 0 : 900,
        archive: flag("archive"),
      },
      // A cloud copy with a long account, so its row can be seen wrap.
      {
        id: "33333333-3333-3333-3333-333333333333",
        label: "",
        config: {
          kind: "google-drive",
          account: "a.rather.long.mailbox.name@example.com",
          folder: "Silo",
        },
        last_success: 0,
        ops_behind: 12,
        blobs_behind: 3,
        retry_in: 0,
        archive: false,
      },
    ];
  },
  // Which copies hold one file: the waiting one is on the main folder only,
  // anything local on all three, the rest was never seen here.
  file_copies: (args) => {
    const blob = String(args.blobId);
    const local = ["33333333-3333-3333-3333-333333333333", "44444444-4444-4444-4444-444444444444"];
    const ids = [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
      "33333333-3333-3333-3333-333333333333",
    ];
    if (!local.includes(blob)) return ids.map((id) => ({ id, held: null }));
    const waiting = blob === "44444444-4444-4444-4444-444444444444";
    return ids.map((id, i) => ({ id, held: waiting ? i === 0 : true }));
  },
  // Opening a large file: a few seconds of download and decrypt, reported
  // as the app reports them, and cancelled the same way.
  vault_open_file: (args) => {
    const fileId = String(args.fileId);
    openCancelled.delete(fileId);
    const total = 1_200_000_000;
    const steps: [string, number][] = [
      ["downloading", 0.2],
      ["downloading", 0.6],
      ["downloading", 1],
      ["decrypting", 0.3],
      ["decrypting", 0.7],
      ["decrypting", 1],
      ["opening", 1],
    ];
    return new Promise((resolve, reject) => {
      let i = 0;
      const tick = () => {
        if (openCancelled.has(fileId)) return reject("Cancelled.");
        if (i === steps.length) return resolve(null);
        const [phase, part] = steps[i++];
        emit("open-progress", { file_id: fileId, phase, done: Math.round(total * part), total });
        setTimeout(tick, 700);
      };
      setTimeout(tick, 400);
    });
  },
  vault_open_cancel: (args) => {
    openCancelled.add(String(args.fileId));
    return null;
  },
  backup_target_add: () => null,
  backup_target_update: () => null,
  // Events the screens send each other, as the app's own bus would.
  "plugin:event|emit": () => null,
  // `?islands` shows the warning for devices with no destination in common.
  backup_islands: () =>
    flag("islands")
      ? [
          {
            name: "",
            this_device: true,
            copies: ["11111111-1111-1111-1111-111111111111", "33333333-3333-3333-3333-333333333333"],
          },
          { name: "Pixel", this_device: false, copies: ["11111111-1111-1111-1111-111111111111"] },
          { name: "iPhone", this_device: false, copies: ["33333333-3333-3333-3333-333333333333"] },
        ]
      : null,
  // A fill that reports as it goes, including a stretch in the middle where
  // one large blob is moving: the object count stands still there and only
  // the bytes climb, which is the case the panel's progress line exists for.
  backup_target_seed: () => {
    seedCancelled = false;
    const TICKS = 24;
    const STALL_FROM = 8;
    const STALL_TO = 16;
    const objectsTotal = 500;
    const bytesTotal = 4 * 1024 ** 3;
    const objectsAt = (tick: number) => {
      if (tick <= STALL_FROM) return Math.round((tick / STALL_FROM) * 80);
      if (tick <= STALL_TO) return 80;
      return Math.round(80 + ((tick - STALL_TO) / (TICKS - STALL_TO)) * (objectsTotal - 80));
    };
    return new Promise((resolve, reject) => {
      let tick = 0;
      const timer = setInterval(() => {
        if (seedCancelled) {
          clearInterval(timer);
          // The bare string, as Tauri hands a command's error back. The
          // panel compares it raw, before anything reformats it.
          reject("cancelled");
          return;
        }
        tick += 1;
        emit("seed-progress", {
          objects_done: objectsAt(tick),
          objects_total: objectsTotal,
          bytes_done: Math.round((tick / TICKS) * bytesTotal),
          bytes_total: bytesTotal,
        });
        if (tick >= TICKS) {
          clearInterval(timer);
          seededAt = Math.floor(Date.now() / 1000);
          resolve(412);
        }
      }, 150);
    });
  },
  // Versioning without object lock, the case worth showing: it looks like
  // protection and is not, for the one operation that matters.
  backup_target_protection: () => ({ versioning: true, object_lock: false }),
  backup_target_remove: () => null,
  // A sign-in that "happens in the browser" after a short wait, so the
  // waiting state and the connected account can both be seen.
  cloud_providers: () => ["onedrive", "dropbox", "google-drive"],
  icloud_status: () => ({ supported: true, found: true, folders: ["Silo"], computer: "windows" }),
  cloud_sign_in: (args) =>
    new Promise((resolve) =>
      setTimeout(
        () =>
          resolve({
            id: "5b0f3a2e-9c1d-4e8f-a7b6-2d4c6e8f0a1b",
            account: {
              id: `${String(args.kind ?? "cloud")}-account`,
              label: args.kind === "google-drive" ? "sam@gmail.com" : "sam@outlook.com",
              freeBytes: 812 * 1024 ** 3,
              totalBytes: 1024 ** 4,
            },
          }),
        800,
      ),
    ),
  cloud_cancel_sign_in: () => null,
  cloud_discard_sign_in: () => null,
  cloud_list_silos: () => ["Silo"],
  backup_target_reconnect: () => null,
  // Two silos open, so the switcher, the picker badge and the Explorer
  // silo chooser are all reachable without a security key.
  silo_open_list: () => silos,
  // `?locksoon`: the first silo starts 50 seconds from its 5-minute limit,
  // for the countdown; using the window starts it over.
  silo_idle_status: () =>
    silos.map((s, i) => ({
      id: s.id,
      idle_seconds:
        i === 0 && flag("locksoon") ? Math.floor((Date.now() - mockIdleSince) / 1000) : i * 30,
      auto_lock_minutes: i === 0 ? 5 : null,
    })),
  silo_set_auto_lock: () => null,
  // `?autotype`: Ctrl+Alt+A was pressed in a program a moment after start.
  // `?noaccess`: a Mac that has not allowed SilentSilo under Accessibility.
  autotype_status: () => ({ supported: true, enabled: mockAutoType.enabled, enter: mockAutoType.enter, taken: false, access: !flag("noaccess") }),
  autotype_set: (args) => {
    mockAutoType = { enabled: Boolean(args.enabled), enter: Boolean(args.enter) };
    return { supported: true, ...mockAutoType, taken: false, access: !flag("noaccess") };
  },
  autotype_open_access: () => null,
  screen_capture_status: () => ({ supported: true, protected: mockCaptureProtected }),
  disk_encryption_status: () => ({ encrypted: false, os: "windows" }),
  screen_capture_set: (args) => {
    mockCaptureProtected = Boolean(args.protected);
    return { supported: true, protected: mockCaptureProtected };
  },
  autotype_pending: () =>
    flag("autotype")
      ? { request_id: "at-1", title: "GitHub Desktop", program: "GitHubDesktop.exe", elevated: flag("elevated") }
      : null,
  autotype_cancel: () => null,
  autotype_confirm: () => new Promise((resolve) => setTimeout(() => resolve(null), 600)),
  silo_touch: () => {
    mockIdleSince = Date.now();
    return null;
  },
  silo_blur: () => null,
  // A plausible-looking fingerprint, so the confirmation step can be seen
  // without an SSH server to point at.
  sftp_probe_host_key: () => "SHA256:uNiVSAcO9Rr8P5x0hLwq3ZfJmT7kEbN2yGdX1aQvCsI",
  // A JSON array of rows, matching the real command. The old object shape
  // predated the row store and made the panel render nothing at all.
  vault_read_passwords: () =>
    JSON.stringify([
      {
        id: "aaaaaaaa-0000-0000-0000-000000000001",
        service: "GitHub",
        username: "alex@example.com",
        password: "correct-horse-battery",
        url: "https://github.com",
        notes: "Work account.",
        category: "Development",
        created_at: 1700049600000,
        updated_at: 1700049600000,
        totp_secret: "JBSWY3DPEHPK3PXP",
        attachments: [
          {
            blob_id: "bbbbbbbb-0000-0000-0000-000000000001",
            name: "recovery-codes.txt",
            size_bytes: 1024,
          },
        ],
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000002",
        service: "Gmail",
        username: "alex@example.com",
        password: "hunter2-but-longer",
        url: "https://mail.google.com",
        notes: "",
        category: "Email",
        created_at: 1700049600000,
        updated_at: 1700049600000,
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000003",
        service: "Bank",
        username: "alex",
        // Shares Gmail's password, and it is the shorter one: Health has
        // nothing to group and nothing to call weak unless the fixtures
        // contain the mistakes real vaults contain.
        password: "hunter2-but-longer",
        url: "",
        // Multi-line on purpose: the detail view once flattened newlines
        // onto one truncated line, and nothing in the corpus showed it.
        notes: "Branch phone: 021 000 000\nIBAN: RO49 AAAA 1B31 0075 9384 0000\nAsk for Ioana at the desk.\n\nSafe deposit box: #142, key in the drawer.",
        category: "Banking",
        created_at: 1700049600000,
        updated_at: 1700049600000,
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000004",
        type: "card",
        service: "Personal Visa",
        username: "",
        password: "",
        url: "",
        notes: "",
        category: "Banking",
        created_at: 1700049600000,
        updated_at: 1700049600000,
        card_holder: "Sam Carter",
        card_brand: "Visa",
        card_number: "4111111111111111",
        card_exp_month: "09",
        card_exp_year: "2027",
        card_code: "123",
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000005",
        type: "identity",
        service: "Home address",
        username: "",
        password: "",
        url: "",
        notes: "",
        category: "General",
        created_at: 1700049600000,
        updated_at: 1700049600000,
        id_full_name: "Sam Carter",
        id_email: "alex@example.com",
        id_phone: "+40 700 000 000",
        id_address: "Str. Exemplu 1",
        id_city: "București",
        id_country: "România",
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000006",
        type: "ssh_key",
        service: "Work laptop key",
        username: "",
        password: "",
        url: "",
        notes: "",
        category: "Development",
        created_at: 1700049600000,
        updated_at: 1700049600000,
        ssh_private_key:
          "-----BEGIN OPENSSH PRIVATE KEY-----\nc2FtcGxlLW5vdC1hLXJlYWwta2V5\n-----END OPENSSH PRIVATE KEY-----",
        ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFake dev@mock",
        ssh_fingerprint: "SHA256:mockmockmockmockmockmockmockmockmockmockmoc",
      },
      {
        id: "aaaaaaaa-0000-0000-0000-000000000007",
        type: "note",
        service: "Wi-Fi at the cabin",
        username: "",
        password: "",
        url: "",
        notes: "SSID: CabinNet\nPassword on the router sticker.",
        category: "General",
        created_at: 1700049600000,
        updated_at: 1700049600000,
      },
    ]),
  ssh_generate_keypair: () => ({
    private_key:
      "-----BEGIN OPENSSH PRIVATE KEY-----\nZ2VuZXJhdGVkLWluLW1vY2s\n-----END OPENSSH PRIVATE KEY-----",
    public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedMock dev@mock",
    fingerprint: "SHA256:generatedgeneratedgeneratedgeneratedgenerate",
  }),
  vault_upsert_password: () => null,
  // Commands with nothing to show in a preview: they succeed and do nothing.
  app_quit: () => null,
  app_quit_hold: () => null,
  app_set_lock_notice: () => null,
  autostart_set: () => null,
  autostart_status: () => false,
  cancel_import: () => null,
  reset_import_cancel: () => null,
  tray_set_labels: () => null,
  vault_empty_trash: () => 0,
  vault_lock: () => null,
  vault_test_restore_stop: () => null,
  vault_trash_file: () => null,
  vault_trash_folder: () => null,
  recovery_disable: () => [],
  silo_rename: () => null,
  favicon_fetch: () => null,
  // A small KeePassXC database: a nested group, a field, a version in its
  // history, an attached file. "wrong" is the wrong password.
  passwords_read_kdbx: (args) =>
    args.password === "wrong"
      ? Promise.reject("That password or key file does not open this database.")
      : [
          {
            group: ["Work", "Servers"],
            tags: ["vpn"],
            created: 1700000000000,
            modified: 1710000000000,
            title: "Office VPN",
            username: "alex",
            password: "vpn-now-1234",
            url: "https://vpn.example.com",
            notes: "Ask IT for the profile.",
            otp: "otpauth://totp/VPN:alex?secret=JBSWY3DPEHPK3PXP",
            fields: [{ name: "Account number", value: "88-1200", protected: false }],
            attachments: [
              { blob_id: "bbbbbbbb-0000-0000-0000-00000000kd01", name: "vpn.ovpn", size_bytes: 2048, blob_key: "k" },
            ],
            history: [
              {
                title: "Office VPN",
                username: "alex",
                password: "vpn-before-0000",
                url: "https://vpn.example.com",
                notes: "",
                otp: null,
                fields: [],
                modified: 1705000000000,
              },
            ],
          },
          {
            group: [],
            tags: [],
            created: null,
            modified: null,
            title: "",
            username: "",
            password: "",
            url: "",
            notes: "",
            otp: null,
            fields: [],
            attachments: [],
            history: [],
          },
        ],
  passwords_write_kdbx: () => null,
  passwords_write_silentsilo: () => null,
  // An export from another silo: a card and a login, with a category.
  passwords_read_silentsilo: (args) =>
    args.password === "wrong-password"
      ? Promise.reject(
          "Wrong password, or the file was changed since it was made.err.export_wrong_password",
        )
      : {
          entries: [
            {
              id: "9a1c0e44-0d5e-4c8e-9a51-3f2b1c0d7e01",
              type: "card",
              service: "Travel card",
              username: "",
              password: "",
              url: "",
              notes: "",
              category: "Travel",
              card_holder: "A. Person",
              card_number: "4111111111111111",
              created_at: 0,
              updated_at: 0,
            },
            {
              id: "9a1c0e44-0d5e-4c8e-9a51-3f2b1c0d7e02",
              service: "Shared Wi-Fi",
              username: "guest",
              password: "velvet-orbit-mango-tundra",
              url: "",
              notes: "",
              category: "Travel",
              created_at: 0,
              updated_at: 0,
            },
          ],
          categories: [{ name: "Travel", color: "#0ea5e9" }],
          blobs: [],
        },
  vault_delete_password: () => null,
  // Two entries deleted in the last days, for the Recently deleted list.
  vault_password_trash: () => [
    {
      id: "7d9c3c61-8a0b-4c1e-9d7f-3b1f7a5e2c10",
      deleted_at: Math.floor(Date.now() / 1000) - 2 * 86400,
      service: "Old forum",
      username: "you@example.com",
      url: "https://forum.example.com",
      kind: "login",
    },
    {
      id: "0f6b8e2a-5c3d-4b9a-8e1f-6a2d4c7b9e31",
      deleted_at: Math.floor(Date.now() / 1000) - 9 * 86400,
      service: "Travel card",
      username: "",
      url: "",
      kind: "card",
    },
  ],
  vault_restore_password: () => null,
  copy_secret_to_clipboard: () => null,
  copy_private_to_clipboard: () => null,
  audit_note: () => null,
  audit_status: () => mockAudit,
  /// `?mock=unlocked&biglog` holds 1,000 events of every kind over a few
  /// weeks, from two devices, to page and filter through.
  audit_read: (args) => {
    // The copies answer a moment after the page from this computer.
    if ((args as { refresh?: boolean } | undefined)?.refresh) {
      setTimeout(() => emit("audit-copies-read", null), 1200);
    }
    const kinds: [number, string, string | undefined, Record<string, unknown>][] = [
      [1, "Unlocked", undefined, { key: "YubiKey 5C" }],
      [11, "Secret copied", "Bank", { field: "password" }],
      [10, "Entry shown", "dash.cloudflare.com", {}],
      [13, "Filled in the browser", "GitHub", { site: "github.com" }],
      [30, "File opened", "dji_fly_20260901_164936_0042_video.mp4", {}],
      [21, "Entry edited", "Mail", {}],
      [15, "Signed with an SSH key", "Deploy key", { host: "SHA256:uNiV…tD2s", program: "ssh.exe" }],
      [2, "Locked", undefined, {}],
      [51, "Key removed", "Old YubiKey", {}],
      [40, "Passwords imported", undefined, { count: 42, format: "kdbx" }],
    ];
    const all = flag("biglog")
      ? Array.from({ length: 1000 }, (_, k) => {
          const [c, what, l, x] = kinds[k % kinds.length]!;
          return {
            device: k % 7 === 0 ? "dev-2" : "dev-1",
            what,
            i: 999 - k,
            t: Date.now() - k * 47 * 60_000,
            c,
            ...(l ? { o: "e1", l } : {}),
            x,
          };
        })
      : ACTIVITY_SAMPLE();
    // `?logdoubts`: the second device's events are ones nothing proves, and
    // storage left two segments of the first that are refused.
    const doubts = flag("logdoubts");
    if (doubts) {
      for (const e of all) if (e.device !== all[0]?.device) Object.assign(e, { unproven: true });
    }
    const term = String(args.search ?? "").trim().toLowerCase();
    const codes = (args.kinds as number[] | null) ?? null;
    const hits = all
      .filter((e) => !codes || codes.includes(e.c))
      .filter((e) => !term || JSON.stringify(e).toLowerCase().includes(term));
    const offset = Number(args.offset ?? 0);
    const deviceIds = [...new Set(all.map((e) => e.device))];
    return {
      entries: hits.slice(offset, offset + Number(args.limit ?? 100)),
      matched: hits.length,
      total: all.length,
      devices: deviceIds.map((device) => ({
        device,
        events: all.filter((e) => e.device === device).length,
        missing_events: [],
        missing_segments: [],
        broken_segments: [],
        unproven_segments: doubts && device !== deviceIds[0] ? [0] : [],
        refused_segments: doubts && device === deviceIds[0] ? [2, 5] : [],
      })),
      unreadable: 0,
      copies_unread: [],
    };
  },
  audit_read_close: () => null,
  audit_export: () => 3,
  audit_org_start: (args) => {
    mockAudit = {
      ...mockAudit,
      enabled: true,
      kept: true,
      organisation: true,
      retention_days: (args.retentionDays as number | null) ?? null,
    };
    return mockAudit;
  },
  audit_org_retention: (args) => {
    mockAudit = { ...mockAudit, retention_days: (args.retentionDays as number | null) ?? null };
    return mockAudit;
  },
  audit_org_expire: () => 0,
  audit_set_enabled: (args) => {
    mockAudit = { ...mockAudit, enabled: Boolean(args.enabled), kept: true };
    return mockAudit;
  },
  browser_fill_pending: () => mockFillPrompt(),
  browser_fill_confirm: (args) => {
    fillAnswered = true;
    emit("browser-fill-ended", args.requestId);
    return null;
  },
  browser_fill_cancel: (args) => {
    fillAnswered = true;
    emit("browser-fill-ended", args.requestId);
    return null;
  },
  ssh_agent_status: () => sshAgent,
  ssh_agent_set: (args) => {
    const on = Boolean(args.enabled);
    const taken = flag("sshtaken");
    sshAgent = {
      ...sshAgent,
      enabled: on,
      running: on && !taken,
      problem:
        on && taken
          ? "Windows' own OpenSSH Authentication Agent is running and holds the agent's pipe. Stop it and set it to Disabled in Services (as an administrator), then turn this on again."
          : null,
    };
    return sshAgent;
  },
  // Told on every load; nothing to keep in the mock.
  app_set_auto_lock_default: () => null,
  passwords_read_bitwarden_zip: () => ({ json: JSON.stringify({ items: [] }), files: [] }),
  fido_pin_answer: () => null,
  ssh_key_check: (args) =>
    String(args.key).includes("ENCRYPTED-DEMO") ? "encrypted" : "ok",
  ssh_key_remove_passphrase: (args) => String(args.key).replace("ENCRYPTED-DEMO", ""),
  ssh_sign_pending: () => mockSignPrompt(),
  ssh_sign_confirm: (args) => {
    signAnswered = true;
    emit("ssh-sign-ended", args.requestId);
    return null;
  },
  ssh_sign_cancel: (args) => {
    signAnswered = true;
    emit("ssh-sign-ended", args.requestId);
    return null;
  },
  browser_save_pending: () => mockSavePrompt(),
  browser_save_done: (args) => {
    saveAnswered = true;
    emit("browser-save-ended", args.requestId);
    return null;
  },
  browser_save_cancel: (args) => {
    saveAnswered = true;
    emit("browser-save-ended", args.requestId);
    return null;
  },
  browser_extension_status: () => browserExtension,
  browser_extension_set: (args) => {
    const on = Boolean(args.enabled);
    browserExtension = { ...browserExtension, enabled: on, running: on };
    return browserExtension;
  },
  password_attach_file: (args) => ({
    blob_id: crypto.randomUUID(),
    name: String(args.path).split(/[\\/]/).pop() ?? "file",
    size_bytes: 48_128,
  }),
  password_open_attachment: () => null,
  password_delete_attachment: () => null,
  // Whole entries come back for the ids asked; the mock holds none back.
  fido_reverify: () => [],
  passwords_for_export: () => "[]",
  vault_arrange_password: () => null,
  health_ignore_key: () => "0".repeat(64),
  fido_rename_key: () => null,
  vault_paste_paths: () => ({ imported_files: 1, imported_folders: 1, failed: [] }),
  // Nothing in the folder by that name, unless the screen is opened with ?clash.
  vault_import_clashes: (args: { paths?: string[] }) =>
    new URLSearchParams(location.search).has("clash")
      ? (args.paths ?? []).map((p) => p.split(/[/\\]/).pop() ?? p)
      : [],
  shell_upload_queue_pending: () =>
    flag("dialogs")
      ? // A folder among the files, which is what the context menu hands
        // over when someone right-clicks one: the case that used to fail.
        ["C:\\Users\\alex\\Desktop\\report.pdf", "C:\\Users\\alex\\Desktop\\upload"]
      : [],
  shell_download_queue_pending: () => (flag("dialogs") ? "C:\\Users\\alex\\Desktop" : null),
  // Two keys, one portable and one built in, so the list, its labels and
  // the rename and remove actions are all reachable.
  // Rotation, with the two costs the panel has to state: a key that stops
  // working, and an append-only copy that cannot be re-sealed.
  vault_rotate_key: () => ({
    resealed: 1284,
    kept: [],
    retired: ["Backup key"],
    recovery_code: "MOCK-CODE-1111-2222-3333-4444-5555-6666",
    unchanged_targets: ["External disk, office"],
  }),
  // ?rotating models a key change that stopped half way, which otherwise
  // needs a crash at exactly the right moment to reproduce.
  vault_rotation_pending: () => flag("rotating"),
  // ?norestore shows the case that matters: a rebuild that does not match,
  // which needs a genuinely stale bucket to reproduce.
  vault_test_restore: () => ({
    matches: !flag("norestore"),
    records: 1284,
    entries: 318,
    differences: flag("norestore")
      ? ["only here: file /Invoices::March.pdf deleted=false fav=0 size=88123 hash=ab mime="]
      : [],
    checked_file: "/notes.txt",
    content_error: null,
  }),
  // ?rotten gives the report something to say. A sound silo and a damaged one
  // are different screens, and the damaged one needs a bucket that has
  // actually decayed to reproduce.
  vault_verify: (args) => [
    {
      id: "t1",
      label: "D:\\Backups\\SilentSilo",
      records_read: 1284,
      blobs_checked: 312,
      bytes_read: args.deep ? 2_411_724_800 : 0,
      missing: 0,
      damaged: [],
      unreferenced: 2,
      repaired: flag("rotten") && args.deep
        ? ["blobs/4e01.sslo: put back from External disk, office"]
        : [],
      never_delete: false,
      failed: null,
    },
    {
      id: "t2",
      label: "External disk, office",
      records_read: 1284,
      blobs_checked: 310,
      bytes_read: args.deep ? 2_400_000_000 : 0,
      missing: flag("rotten") ? 1 : 0,
      damaged: flag("rotten")
        ? ["blobs/9f2c.sslo: content does not match the hash recorded for it"]
        : [],
      unreferenced: 0,
      repaired: [],
      never_delete: false,
      failed: null,
    },
  ],
  vault_rotate_resume: () => 640,
  cancel_verify: () => null,
  cancel_seed: () => {
    seedCancelled = true;
    return null;
  },
  // `?helloonly` cuts this to the built-in key alone, which is the state a
  // real machine is in until someone enrols a portable one: one key, the
  // Remove action disabled because it is the last, and the warning that
  // everything opening this silo is sealed to this computer. The flag
  // already claimed to model that silo; the key list used to ignore it, so
  // the screen it describes could not be looked at.
  // `?orgsilo` models a silo a company provisioned: one escrow key carrying
  // the badge, whose Remove asks for an organisation key rather than being
  // refused. Reaching that state for real needs a second physical key and a
  // silo created as organisation-administered.
  fido_list_keys: () => [
    ...(flag("orgsilo")
      ? [
          {
            credential_id: "a91f4c7e2b8d40158e6a3c5b7d9f0246",
            public_key: "3059",
            key_slot: 0,
            rp_id: "silentsilo",
            label: "Company escrow",
            wrapped_dek: "ef",
            platform: false,
            policy: "org",
          },
        ]
      : []),
    ...(flag("helloonly")
      ? []
      : [
          {
            credential_id: "05c18a6ff87346cdc386528188695bb7",
            public_key: "3059",
            key_slot: 1,
            rp_id: "silentsilo",
            label: "YubiKey 5C",
            wrapped_dek: "ab",
            platform: false,
          },
        ]),
    {
      credential_id: "7b1d0e4a29c84f6bb0b2b1f3a9d7c012",
      public_key: "3059",
      key_slot: 2,
      rp_id: "silentsilo",
      label: flag("helloonly") ? "Primary" : "",
      wrapped_dek: "cd",
      platform: true,
    },
    // `?oldtouchid`: a Touch ID key from before the quantum protection.
    ...(flag("oldtouchid")
      ? [
          {
            kind: "secure-enclave",
            derivation: "ecdh-p256-hkdf-sha256-v1",
            credential_id: "6c".repeat(81),
            public_key: "04",
            key_slot: 4,
            rp_id: "silentsilo",
            label: "Touch ID",
            wrapped_dek: "ef",
            platform: true,
            usable: true,
            superseded: true,
          },
        ]
      : []),
    // `?phonekey`: a silo that also holds a phone's key, which this
    // computer lists but cannot use.
    ...(flag("phonekey")
      ? [
          {
            kind: "android-keystore",
            credential_id: "5a".repeat(76),
            public_key: "",
            key_slot: 3,
            rp_id: "silentsilo",
            label: "Galaxy S23 Ultra",
            wrapped_dek: "ef",
            platform: true,
            usable: false,
          },
        ]
      : []),
  ],
  // Opening a browser is the one thing a mock must not really do.
  "plugin:opener|open_url": () => null,

  // ── Saving a copy out of the silo ──────────────────────────────────
  //
  // The pickers answer with a fixed destination, and the clash commands
  // pretend that folder already holds some of what is about to be written.
  // Without these the whole save flow ended at the first picker, so the
  // overwrite question had nowhere to appear.
  "plugin:dialog|open": (args) =>
    args.options && (args.options as { directory?: boolean }).directory
      ? MOCK_SAVE_DIR
      : [`${MOCK_SAVE_DIR}\\something.txt`],
  pick_save_path: () => `${MOCK_SAVE_DIR}\\Passport scan.pdf`,
  export_clashes: (args) =>
    ((args.names as string[]) ?? []).filter((name) => MOCK_ALREADY_ON_DISK.has(name)),
  vault_export_folder_clashes: () => [
    "Invoices\\january.pdf",
    "Invoices\\february.pdf",
    "Invoices\\march.pdf",
    "Invoices\\april.pdf",
  ],
  vault_export_file: () => null,
  // Every file has two earlier versions, one of them from another device.
  file_versions: (args) => {
    const now = Math.floor(Date.now() / 1000);
    const id = String(args.fileId);
    return [
      { blob_id: `${id}-v3`, at: now - 3600, device: "Desk", is_this_device: true, size_bytes: 52_000, current: true, available: true },
      { blob_id: `${id}-v2`, at: now - 86_400 * 2, device: "Pixel 8", is_this_device: false, size_bytes: 48_500, current: false, available: true },
      { blob_id: `${id}-v1`, at: now - 86_400 * 9, device: "Desk", is_this_device: true, size_bytes: 31_200, current: false, available: true },
    ];
  },
  file_version_save: () => null,
  file_version_restore: () => null,
  versions_settings: () => ({ max_age_days: mockVersionsAge, kept: mockVersionsKept, bytes_per_copy: [["Home NAS", 18_400_000], ["S3", 18_400_000]] }),
  versions_set_max_age: (args) => {
    mockVersionsAge = (args.maxAgeDays as number | null) ?? null;
    return null;
  },
  versions_set_kept: (args) => {
    mockVersionsKept = args.kept as number;
    return null;
  },
  vault_export_folder: (args) => (args.skipExisting ? 3 : 7),
  "plugin:path|join": (args) => ((args.paths as string[]) ?? []).join("\\"),
  // `?mock=unlocked&update` offers the next minor version, for the update
  // badge and the card on the screens before a silo opens.
  update_latest_version: () => (flag("update") ? nextMinor(__APP_VERSION__) : __APP_VERSION__),

  // Event subscriptions: the app registers several at mount, and a
  // rejection there takes the whole tree down before anything renders.
  // The callback id is kept, so the fake long jobs above can report progress
  // the way the real pass does.
  "plugin:event|listen": (args) => {
    const event = String(args.event);
    const handler = args.handler as number;
    const set = listeners.get(event) ?? new Set<number>();
    set.add(handler);
    listeners.set(event, set);
    const id = nextListenerId++;
    subscriptions.set(id, { event, handler });
    return id;
  },
  "plugin:event|unlisten": (args) => {
    const id = args.eventId as number;
    const sub = subscriptions.get(id);
    if (sub) {
      listeners.get(sub.event)?.delete(sub.handler);
      subscriptions.delete(id);
    }
    return null;
  },
};

let nextListenerId = 1;

/** "1.4.0" to "1.5.0", for the offered update. */
function nextMinor(version: string): string {
  const [major, minor] = version.split(".").map(Number);
  return `${major}.${(minor ?? 0) + 1}.0`;
}

/** Auto-type's settings, as Rust keeps them. */
let mockAutoType = { enabled: false, enter: true };
let mockCaptureProtected = true;

/** When the first silo was last used, for `?locksoon`. */
let mockIdleSince = Date.now() - 250_000;

/** What a week of use looks like on the Activity page: two computers and a
 * phone, each event carrying the key its silo was open with. */
function ACTIVITY_SAMPLE() {
  const here = "d0000000-0000-0000-0000-000000000001";
  const laptop = "d0000000-0000-0000-0000-000000000002";
  const phone = "d0000000-0000-0000-0000-000000000005";
  const min = 60_000;
  const rows: [string, number, string, string | undefined, Record<string, unknown>][] = [
    [here, 11, "Secret copied", "Bank", { field: "password", via: "YubiKey 5C" }],
    [here, 36, "Moved", undefined, { name: "Invoice 2026-09.pdf", to: "/Invoices", via: "YubiKey 5C" }],
    [here, 32, "File added", undefined, { count: 3, names: ["scan-1.jpg", "scan-2.jpg", "scan-3.jpg"], folder: "/Photos", via: "YubiKey 5C" }],
    [here, 37, "Renamed", "Taxes 2026", { from: "Taxes", folder: true, via: "YubiKey 5C" }],
    [here, 1, "Unlocked", undefined, { key: "YubiKey 5C" }],
    [phone, 14, "Filled in an app", "GitHub", { via: "phone key" }],
    [phone, 1, "Unlocked", undefined, { by: "this phone" }],
    [laptop, 35, "Restored", "Passport scan.pdf", { via: "Windows Hello" }],
    [laptop, 38, "Folder created", "/Invoices", { via: "Windows Hello" }],
    [laptop, 1, "Unlocked", undefined, { key: "Windows Hello" }],
    [here, 52, "Recovery code used", undefined, { via: "recovery code" }],
    [here, 60, "Activity log started", undefined, {}],
  ];
  return rows.map(([device, c, what, l, x], k) => ({
    device,
    what,
    i: rows.length - k,
    t: Date.now() - (k + 1) * 37 * min,
    c,
    ...(l ? { o: `o${k}`, l } : {}),
    x,
  }));
}

export function installMockBackend() {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  w.__TAURI_INTERNALS__ = {
    // `getCurrentWebview()` reads this synchronously at import time, so
    // without it the module throws before any component mounts.
    metadata: {
      currentWebview: { label: "main", windowLabel: "main" },
      currentWindow: { label: "main" },
    },
    invoke: (cmd: string, args: Record<string, unknown> = {}) => {
      // The Playwright fixture sets this and collects the lines, so
      // `scripts/coverage-map.mjs` can see which commands a test reached.
      if ((w as { __SILENTSILO_RECORD_CALLS__?: boolean }).__SILENTSILO_RECORD_CALLS__) {
        console.debug(`[mock-call] ${cmd}`);
      }
      const handler = handlers[cmd];
      if (!handler) {
        // Loud rather than silent: a screen quietly rendering an empty state
        // because a command was unmocked is exactly the kind of thing that
        // makes a preview lie about the real layout.
        console.warn(`[mock] no handler for ${cmd}`);
        return Promise.reject(new Error(`[mock] ${cmd} is not mocked`));
      }
      return Promise.resolve(handler(args));
    },
    transformCallback: (cb: unknown) => {
      const id = nextListenerId++;
      (w as unknown as Record<string, unknown>)[`_${id}`] = cb;
      return id;
    },
  };
  // What `unlisten` calls when a component unmounts; nothing to remove here.
  (w as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };
  console.info(`[mock] backend stubbed, scenario "${scenario()}"`);
}
