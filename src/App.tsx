import type { MouseEvent, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { IconFilePlus } from "./ui/Icons";
import { join } from "@tauri-apps/api/path";
import { open, save } from "./lib/dialog";
import { savedWithKey } from "./lib/entrySave";
import { forgetFavicons } from "./hooks/useFavicons";
import { useEventSubscription } from "./hooks/useEventSubscription";
import { useToasts } from "./hooks/useToasts";
import { useJobs } from "./hooks/useJobs";
import { coalesceLatest } from "./lib/coalesce";
import { shouldWarnDiskOnce } from "./lib/diskEncryption";
import { mapPool, uploadConcurrency } from "./lib/pool";
import { mergePaths, withoutPaths } from "./lib/shellQueue";
import { breadcrumbSegments, formatBytes } from "./lib/format";
import type {
  Authenticator,
  BlobStatus,
  Bootstrap,
  AuditStatus,
  DeviceInfo,
  EntryChange,
  RecoveryStatus,
  SearchHit,
  SpaceReport,
  Silo,
  FileEntry,
  FolderEntry,
  NavMode,
  PasswordCategory,
  PasswordEntry,
  SecurityKeyInfo,
  SiloIdleStatus,
  TrashItem,
  VaultEntry,
  VaultMeta,
  View,
  SyncProgress,
} from "./lib/types";
import { AUTO_LOCK_OPTIONS_MINUTES } from "./lib/types";
import { moveItems, moveSummary, type MoveDestination, type MoveReport } from "./lib/moves";
import { withBaseFields, withHistory } from "./lib/entryHistory";
import { arrangedChanges, keepRevealed } from "./lib/passwordEntry";
import { loadHistoryPolicy } from "./lib/historySetting";
import { silosToLock } from "./lib/autoLock";
import { decideConfirmSlot } from "./lib/confirmSlot";
import { overwriteConfirmLabel, overwriteMessage } from "./lib/overwrite";
import { pathsToImport } from "./lib/importClash";
import { ImportClashDialog } from "./views/ImportClashDialog";
import { PasswordRefreshGate } from "./lib/passwordRefresh";
import {
  behindCopy,
  reachedNone,
  restingUntil,
  syncOutcome,
  type SyncReport,
} from "./lib/syncOutcome";
import { securityKeyDisplayName } from "./lib/keyName";
import { osOf, platformStrings } from "./lib/platformStrings";
import { runsOnOpen } from "./lib/executable";
import { checkForUpdate } from "./lib/updater";
import {
  isPostponed,
  pendingToShow,
  postpone,
  readPostponed,
  shouldCheckForUpdate,
  UPDATE_POLL_INTERVAL_MS,
} from "./lib/updateSchedule";
import { useTheme } from "./lib/theme";
import { AppShell, type SyncIndicator } from "./layout/AppShell";
import { SiloPickerView } from "./views/SiloPickerView";
import { AuthShell } from "./layout/AuthShell";
import { ToastHost } from "./ui/ToastHost";
import { OpenProgress, type Opening } from "./views/OpenProgress";
import { JoinView } from "./views/JoinView";
import { EnrollView } from "./views/EnrollView";
import { FilesExplorer } from "./views/FilesExplorer";
import { PasswordsPanel } from "./views/passwords/PasswordsPanel";
import type { TrashedEntry } from "./views/passwords/PasswordTrashDialog";
import {
  BREACHES_IDLE,
  BREACHES_KEY,
  breachedEntries,
  HealthPanel,
  type BreachState,
} from "./views/health/HealthPanel";
import { analyseHealth, type HealthFinding } from "./views/health/analysis";
import { fingerprint, loadIgnored, saveIgnored, splitIgnored } from "./views/health/ignored";
import { FavoritesPanel } from "./views/FavoritesPanel";
import { CATEGORIES_ROW_ID, isCategoriesRow } from "./views/passwords/util";
import { SettingsPanel, type SettingsSectionId } from "./views/SettingsPanel";
import { BackupPanel } from "./views/BackupPanel";
import { CopiesPanel } from "./views/CopiesPanel";
import { showBackupCheck, VerifyPanel } from "./views/VerifyPanel";
import { ConfirmDialog } from "./views/ConfirmDialog";
import { RejoinDialog } from "./views/RejoinDialog";
import { RecoveryCodeDialog } from "./views/RecoveryCodeDialog";
import { explorerKeysBlocked } from "./lib/explorerKeys";
import { ShellUploadDialog } from "./views/ShellUploadDialog";
import { SecurityKeyPinDialog } from "./views/SecurityKeyPinDialog";
import { ActivityView } from "./views/ActivityView";
import { BrowserFillDialog } from "./views/BrowserFillDialog";
import { AutoTypeDialog } from "./views/AutoTypeDialog";
import { BrowserSaveDialog } from "./views/BrowserSaveDialog";
import { SshSignDialog } from "./views/SshSignDialog";
import { ShellDownloadDialog } from "./views/ShellDownloadDialog";
import { TrashPanel } from "./views/TrashPanel";
import { describeFidoPrompt, type FidoPrompt } from "./lib/fidoPrompt";
import { t, translate, useLocale, type Key } from "./i18n";
import { UnlockView } from "./views/UnlockView";
import { AppSettingsDrawer } from "./views/settings/AppSettingsView";
import { FirstRunView } from "./views/FirstRunView";
import { forgetSiloStorage, lastDone } from "./lib/siloMemory";
import { decodeAppError, formatAppError, plainError } from "./lib/errors";
import { passwordEditorOpen } from "./lib/editorOpen";
import { AppSettingsContext, UpdateCardContext } from "./lib/appSettings";
import { UpdateCard } from "./views/UpdateCard";
import {
  forgetEverySilo,
  forgetLasting,
  LastingScope,
  useLastingValue,
  useRunningLasting,
} from "./lib/lasting";
import { secondsToLock, useLockNotice } from "./lib/lockNotice";
import { LockSoonBar } from "./views/LockSoonBar";
import { PasswordConfirmDialog } from "./views/PasswordConfirmDialog";
import { lastingTasks, syncTask, type BackgroundTask, type TaskPlace } from "./lib/backgroundTasks";

const AUTO_LOCK_KEY = "silentsilo.autoLockMinutes";
const DEFAULT_AUTO_LOCK_MINUTES = 30;

const AUTO_UPDATE_KEY = "silentsilo.update.auto";
const UPDATE_LAST_CHECK_KEY = "silentsilo.update.lastCheckAt";
const UPDATE_NOTIFIED_KEY = "silentsilo.update.lastNotifiedVersion";
/** The version the last check found, until a check finds none. */
const UPDATE_PENDING_KEY = "silentsilo.update.pendingVersion";
/** "Postpone 1 week" on the update card: which version, until when. */
const UPDATE_POSTPONED_KEY = "silentsilo.update.postponed";

/// A silo's id is its vault id, so the key can be removed with the silo.
function contentOfferKeyFor(siloId: string): string {
  return `silentsilo.content.offered.${siloId}`;
}

/// How long "Not now" holds the download offer back.
const CONTENT_OFFER_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

/// Whether "Not now" was pressed within the last week. The key once held
/// "true" for ever; that is read as pressed now, so it comes back in a week.
function contentOfferWaved(key: string): boolean {
  const saved = localStorage.getItem(key);
  if (saved === null) return false;
  if (saved === "true") {
    localStorage.setItem(key, String(Date.now()));
    return true;
  }
  const at = Number(saved);
  return Number.isFinite(at) && Date.now() - at < CONTENT_OFFER_QUIET_MS;
}

function loadAutoLockMinutes(): number {
  const saved = Number.parseInt(localStorage.getItem(AUTO_LOCK_KEY) ?? "", 10);
  return (AUTO_LOCK_OPTIONS_MINUTES as readonly number[]).includes(saved)
    ? saved
    : DEFAULT_AUTO_LOCK_MINUTES;
}

type ConfirmState = {
  /// Names the decision. "SilentSilo" as a heading told the user nothing
  /// they could not see from the window they were already looking at.
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  option?: { label: string; hint?: string };
  resolve: (value: ConfirmResult) => void;
};

/// `option` is false whenever the dialog carried no checkbox, and always
/// false when the user cancelled: a ticked box on a dialog that was declined
/// is not permission for anything.
type ConfirmResult = { ok: boolean; option: boolean };

/// Remembers that the user declined the recovery-code step, so it is offered
/// once rather than at every unlock. The nudge in Settings stays regardless.

/// Added to both delete-for-good dialogs. Three things "permanently" gets
/// wrong, and the dialog is the last moment any of them can be said.
///
/// The record goes at once, the content does not. A sweep deletes a blob
/// only when an earlier pass already saw it unreferenced and this device
/// first saw that 30 days ago, so a device that has been offline can still
/// move a file over content the others stopped referencing. Blobs left
/// behind by earlier content replacements wait the same 30 days.
///
/// And a purge keeps an edit its author could not have seen: a change made
/// on another device before the purge reached it comes back as a file of
/// its own, a copy of the one that was deleted.
const retentionNote = () => " " + t("trash.retention_note");

/// Added when the silo has a copy the app never deletes from, where
/// "permanently" is false in the one place it has to be true: the entry
/// leaves the index and every ordinary copy, and the bytes stay on the
/// append-only one until its retention lets them go. Worth saying before
/// the click, not after.
/// The button on those dialogs. "Permanently" beside a message explaining
/// that the bytes stay is the app contradicting itself in one box, so the
/// button says "for good" whether or not a never-delete copy exists.
function deleteForGoodLabel(): string {
  return t("trash.delete_for_good");
}

function archiveNote(archiveTargets: number): string {
  if (archiveTargets === 0) return "";
  return " " + t("trash.archive_note", { count: archiveTargets });
}

/// Added to anything that retires a way in (a recovery code, a key): a
/// never-delete copy keeps the old one, and it still opens what is stored
/// there. Said before the click.
function neverDeleteKeyNote(archiveTargets: number, what: "code" | "key"): string {
  if (archiveTargets === 0) return "";
  return " " + t(what === "code" ? "recovery.never_delete_code" : "recovery.never_delete_key");
}

/** What `vault_open_file` answers when the person cancelled it. */
const OPEN_CANCELLED = "Cancelled.";

export default function App() {
  // Re-renders on a language change, and keys the memos that hold text.
  const lang = useLocale();

  // The tray menu is drawn by the OS from Rust, so it is relabelled here.
  useEffect(() => {
    void invoke("tray_set_labels", { open: t("app.tray_open"), quit: t("app.tray_quit") }).catch(
      () => {},
    );
  }, [lang]);
  const { api: toasts, list: toastList } = useToasts();
  const [confirmDialog, setConfirmDialog] = useState<ConfirmState | null>(null);
  /// Copies the app never deletes from, so the delete-for-good dialogs can
  /// say what actually happens instead of promising "permanently".
  const [archiveTargets, setArchiveTargets] = useState(0);
  const askConfirmWith = useCallback(
    (
      title: string,
      message: string,
      opts?: {
        confirmLabel?: string;
        danger?: boolean;
        option?: { label: string; hint?: string };
      },
    ) =>
      new Promise<ConfirmResult>((resolve) => {
        setConfirmDialog((open) => {
          // The rule, and why it is what it is, live in `confirmSlot`.
          if (decideConfirmSlot(open !== null).action === "decline") {
            resolve({ ok: false, option: false });
            return open;
          }
          return { title, message, resolve, ...opts };
        });
      }),
    [],
  );
  /// Most questions are just yes or no.
  const askConfirm = useCallback(
    (
      title: string,
      message: string,
      opts?: { confirmLabel?: string; danger?: boolean },
    ) => askConfirmWith(title, message, opts).then((r) => r.ok),
    [askConfirmWith],
  );

  /// Asks before a view change would close the password editor and drop
  /// what is typed in it. Resolves to whether to go on.
  const leaveEditor = useCallback(
    async (next: View): Promise<boolean> => {
      if (next === "passwords" || !passwordEditorOpen.current) return true;
      return askConfirm(t("pw.leave_editing_title"), t("pw.leave_editing_body"), {
        confirmLabel: t("pw.leave_editing_go"),
        danger: true,
      });
    },
    [askConfirm],
  );
  /**
   * The one overwrite question a multi-file or folder save asks.
   *
   * Asked before the first write, once, with the harsher half as a box on
   * the same dialog: the same shape as removing a silo, and for the same
   * reason. Answering per file would interrupt a save already under way,
   * and a run of twenty files would be twenty dialogs.
   *
   * Returns null when the user backed out, otherwise whether the files
   * already on disk are to be replaced.
   */
  const askOverwrite = async (
    clashes: string[],
    total?: number,
  ): Promise<{ replace: boolean } | null> => {
    if (clashes.length === 0) return { replace: false };
    const { ok, option } = await askConfirmWith(
      clashes.length === 1 ? t("app.overwrite_title_one") : t("app.overwrite_title_many"),
      overwriteMessage(clashes, total),
      {
        confirmLabel: overwriteConfirmLabel(clashes.length, total),
        option: {
          label:
            clashes.length === 1 ? t("app.overwrite_replace_one") : t("app.overwrite_replace_many"),
          hint: t("app.overwrite_replace_hint"),
        },
      },
    );
    if (!ok) return null;
    return { replace: option };
  };

  /**
   * Asked before an import adds files under names the folder already holds:
   * replace or skip, per file. A replaced file keeps what it held as an
   * earlier version. Null when the user backed out, otherwise the paths to
   * import, the skipped files left out.
   */
  const [importClash, setImportClash] = useState<{
    names: string[];
    resolve: (skip: string[] | null) => void;
  } | null>(null);
  const askImportClashes = async (folderId: string, paths: string[]): Promise<string[] | null> => {
    let clashes: string[];
    try {
      clashes = await invoke<string[]>("vault_import_clashes", { folderId, paths });
    } catch {
      // Not knowing is not a clash: the import itself reports what fails.
      return paths;
    }
    if (clashes.length === 0) return paths;
    const skip = await new Promise<string[] | null>((resolve) => {
      setImportClash((open) => {
        // One question at a time; a second import asked meanwhile backs out.
        if (open) {
          resolve(null);
          return open;
        }
        return { names: clashes, resolve };
      });
    });
    if (!skip) return null;
    return pathsToImport(paths, skip);
  };

  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [meta, setMeta] = useState<VaultMeta | null>(null);
  const [currentFolder, setCurrentFolder] = useState<FolderEntry | null>(null);
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [trashEntries, setTrashEntries] = useState<TrashItem[]>([]);
  const [newFolderName, setNewFolderName] = useState("");
  // One flag for the whole app used to mean that stepping into a folder
  // greyed out every button on screen. See useJobs.
  const { begin, end, busy } = useJobs();
  const [joining, setJoining] = useState(false);
  const [silos, setSilos] = useState<Silo[]>([]);
  /// For the sync listener, which outlives a render: names the silo a
  /// notice is about.
  const silosRef = useRef(silos);
  silosRef.current = silos;
  const [silosLoaded, setSilosLoaded] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [sync, setSync] = useState<SyncIndicator>({
    configured: false,
    pending: 0,
    state: "idle",
    lastSyncAt: null,
    lastError: null,
  });
  /// Which blobs are on this disk and which still owe the backup an upload,
  /// plus what that occupies. Null until the first read, which is what tells
  /// the explorer to show no badges rather than wrong ones.
  const [blobStatus, setBlobStatus] = useState<BlobStatus | null>(null);
  /// Whether the open silo keeps an activity log, for the Activity page and
  /// the overview. Read when a silo opens and whenever the switch moves.
  const [auditLog, setAuditLog] = useState<AuditStatus | null>(null);
  /// A download-everything pass in flight, counted in blobs. Null when none
  /// is running.
  const [contentFetch, setContentFetch] = useState<{ done: number; total: number } | null>(null);
  /// Which Settings section is open, held here so the sidebar's storage
  /// figure can send the user straight to Backup.
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>("overview");
  const [globalResults, setGlobalResults] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  // Whether the post-unlock recovery step is on screen. Only ever shown when
  // the silo has no code and the user hasn't already declined.
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  /// The file being made ready to open, from the click until it is handed on.
  const [opening, setOpening] = useState<Opening | null>(null);
  const [uploadCancelable, setUploadCancelable] = useState(false);
  const [uploadCancelling, setUploadCancelling] = useState(false);
  const uploadCancelRef = useRef(false);
  const contentFetchCancelRef = useRef(false);
  /// Whether a download-everything pass is in flight. A ref rather than the
  /// state below, because the guard has to hold between two clicks that land
  /// in the same render.
  const contentFetchRunningRef = useRef(false);
  // Held by ThemeProvider above this component, so the screens shown before
  // a silo opens, each of which returns early below, reach it too.
  const themeControl = useTheme();
  const theme = themeControl?.theme ?? "dark";

  const [autoUpdateEnabled, setAutoUpdateEnabledState] = useState(
    () => localStorage.getItem(AUTO_UPDATE_KEY) !== "off",
  );
  const setAutoUpdateEnabled = (on: boolean) => {
    setAutoUpdateEnabledState(on);
    localStorage.setItem(AUTO_UPDATE_KEY, on ? "on" : "off");
  };
  /// An update the scheduled check found, held so Settings can show it
  /// without asking a second time.
  const [backgroundUpdate, setBackgroundUpdate] = useState<{ version: string } | null>(null);
  /// What the sidebar badges. Only while automatic checks are on: someone
  /// who turned them off asked not to be told, and a manual check shows its
  /// answer inside Settings.
  const pendingUpdate = autoUpdateEnabled ? (backgroundUpdate?.version ?? null) : null;
  /// "Postpone 1 week" on the first screen's card: that version, for a week.
  const [updatePostponed, setUpdatePostponed] = useState(() =>
    readPostponed(localStorage.getItem(UPDATE_POSTPONED_KEY)),
  );
  const postponeUpdate = (version: string) => {
    const held = postpone(version, Date.now());
    localStorage.setItem(UPDATE_POSTPONED_KEY, JSON.stringify(held));
    setUpdatePostponed(held);
  };

  /// The fallback a silo without its own timeout follows. Set under
  /// General, which belongs to the app rather than to one silo.
  const [autoLockMinutes, setAutoLockMinutesState] = useState(loadAutoLockMinutes);
  const setAutoLockMinutes = (minutes: number) => {
    setAutoLockMinutesState(minutes);
    try {
      localStorage.setItem(AUTO_LOCK_KEY, String(minutes));
    } catch {
      // Kept for this session; the next start falls back to the default.
    }
  };
  // Rust's idle backstop follows the same default, and has no window of its
  // own to read it from.
  useEffect(() => {
    void invoke("app_set_auto_lock_default", { minutes: autoLockMinutes }).catch(() => {});
  }, [autoLockMinutes]);
  /// The focused silo's own timeout. Null means it follows the default,
  /// which is a different statement from "never".
  const [siloAutoLockMinutes, setSiloAutoLockMinutes] = useState<number | null>(null);
  /// When the silo on screen locks, once that is under a minute away and the
  /// window shows it. See LockSoonBar.
  const [lockSoon, setLockSoon] = useState<{ deadline: number } | null>(null);
  const lockSoonRef = useRef(lockSoon);
  lockSoonRef.current = lockSoon;
  /// Rust sends the system notification a minute before, when the window is
  /// not in front (hidden, its timers run late); it gets the words from here.
  const lockNotice = useLockNotice();
  useEffect(() => {
    const words = lockNotice
      ? { title: t("app.lock_notice_title"), body: t("app.lock_notice_body", { name: "{name}" }) }
      : { title: null, body: null };
    void invoke("app_set_lock_notice", words).catch(() => {});
  }, [lockNotice, lang]);


  const [view, setView] = useState<View>("files");
  /// The app's own settings, opened from a screen before a silo is
  /// unlocked. Inside a silo they are part of Settings.
  const [appSettingsOpen, setAppSettingsOpen] = useState(false);
  const openAppSettings = useCallback(() => setAppSettingsOpen(true), []);
  /// A silo that just got its first key: the recovery code and backup
  /// steps come before the files.
  const [firstRun, setFirstRun] = useState(false);
  const [fidoProgress, setFidoProgress] = useState<string | null>(null);
  /// For the live key instructions, which arrive outside any render.
  const builtInRef = useRef("Windows Hello");
  builtInRef.current = platformStrings(osOf(bootstrap)).builtIn;
  const [navHistory, setNavHistory] = useState<string[]>([]);
  const [navIndex, setNavIndex] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [securityKeys, setSecurityKeys] = useState<SecurityKeyInfo[]>([]);
  const [recovery, setRecovery] = useState<RecoveryStatus>({
    enabled: false,
    created_at: null,
    required: false,
  });
  // Held in memory only, and only until the user says they've written it
  // down: nothing anywhere else can produce it again.
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  /// A code minted by a key change. Kept apart from `recoveryCode`, which a
  /// lock clears: a key change locks every silo before it returns, and this
  /// code is the only way back in once the old one stopped working.
  const [mintedCode, setMintedCode] = useState<{ code: string; siloName: string | null } | null>(
    null,
  );
  const [newKeyLabel, setNewKeyLabel] = useState("");
  const [keyAddSuccess, setKeyAddSuccess] = useState<string | null>(null);
  const [passwordEntries, setPasswordEntries] = useState<PasswordEntry[]>([]);
  /// The entries as last rendered, for a save that needs the stored version
  /// before its own state update runs.
  const passwordEntriesRef = useRef(passwordEntries);
  passwordEntriesRef.current = passwordEntries;
  /// The stored category list, or null when the silo never saved one; the
  /// panel derives a starting list from the entries in that case.
  const [passwordCategories, setPasswordCategories] = useState<PasswordCategory[] | null>(null);
  const [passwordsLoaded, setPasswordsLoaded] = useState(false);
  /// Whether the key list and the recovery status have been read for this
  /// silo. Health must not judge a silo it has not finished reading.
  const [siloFactsLoaded, setSiloFactsLoaded] = useState(false);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  /// Starred files and folders. Held here rather than inside the Favourites
  /// panel because starring happens in the explorer, which has to be able to
  /// keep the list current.
  const [favoriteHits, setFavoriteHits] = useState<SearchHit[]>([]);
  /// The entry Health sent the user to. Cleared on leaving Credentials, so
  /// the view does not jump back to it later, and so returning to Health and
  /// picking the same entry again is a change the panel notices.
  const [focusEntryId, setFocusEntryId] = useState<string | null>(null);
  const [pendingShellUploadPaths, setPendingShellUploadPaths] = useState<string[] | null>(null);
  /// While the Explorer upload dialog is up it may focus another silo, and a
  /// "vault-changed" read then loaded that silo's entries over this one's.
  /// Changes wait until it closes.
  const shellUploadOpen = useRef(false);
  useEffect(() => {
    const open = pendingShellUploadPaths !== null;
    const wasOpen = shellUploadOpen.current;
    shellUploadOpen.current = open;
    if (wasOpen && !open && unlockedRef.current) {
      void refreshCurrentFolderRef.current?.();
      void refreshPasswordsRef.current?.();
    }
  }, [pendingShellUploadPaths]);
  const [shellUploadBusy, setShellUploadBusy] = useState(false);
  const [passwordImport, setPasswordImport] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [shellUploadProgress, setShellUploadProgress] = useState<string | null>(null);
  const [shellUploadStopping, setShellUploadStopping] = useState(false);
  const [pendingShellDownloadTarget, setPendingShellDownloadTarget] = useState<string | null>(null);
  const [shellDownloadBusy, setShellDownloadBusy] = useState(false);
  const unlockedRef = useRef(false);
  /// Moves on every lock and switch. A read started before one and answered
  /// after it belongs to a silo no longer on screen, and for the credential
  /// store would put decrypted passwords back into memory after the lock.
  const sessionEpoch = useRef(0);
  const searchSeq = useRef(0);
  const viewRef = useRef<View>("files");
  /// Read inside the auto-lock sweep, which must not restart every time
  /// bootstrap changes, a re-created interval would keep pushing the next
  /// sweep further out.
  const focusedSiloRef = useRef<string | null>(null);
  /// Whether an import or an export is running. Read by the OS drop handler,
  /// which is registered once and cannot see React state.
  const transferInFlightRef = useRef(false);
  // Taken before the first await of an import, and released when it ends:
  // two drops, or Ctrl+V held down, each passed the busy check while the
  // other was still measuring the disk, and every file went up twice.
  const importClaimRef = useRef(false);
  // An import while the Explorer upload dialog is open would land in the
  // silo that dialog has focused, under a folder of the one on screen.
  const claimImport = () => {
    if (importClaimRef.current || transferInFlightRef.current || shellUploadOpen.current) {
      toasts.info(t("app.drop_busy"));
      return false;
    }
    importClaimRef.current = true;
    return true;
  };
  const importPathsRef = useRef<
    ((paths: string[], verb: "Pasted" | "Added") => Promise<void>) | null
  >(null);

  const refreshBootstrap = useCallback(async () => {
    const b = await invoke<Bootstrap>("app_bootstrap");
    setBootstrap(b);
    return b;
  }, []);

  const checkPendingShellUploads = useCallback(async () => {
    try {
      const paths = await invoke<string[]>("shell_upload_queue_pending");
      if (paths.length === 0) return;
      // Added to what the dialog already holds: Explorer starts one process
      // per selected file, and each drains the queue, so replacing the list
      // kept only the last of them.
      setPendingShellUploadPaths((held) => mergePaths(held, paths));
    } catch {
      // Silo isn't actually unlocked yet, the queue stays on disk and this
      // gets retried right after the next successful unlock.
    }
  }, []);

  const checkPendingShellDownloads = useCallback(async () => {
    try {
      const targetDir = await invoke<string | null>("shell_download_queue_pending");
      if (!targetDir) return;
      setPendingShellDownloadTarget(targetDir);
    } catch {
      // Silo isn't actually unlocked yet, the queue stays on disk and this
      // gets retried right after the next successful unlock.
    }
  }, []);

  useEventSubscription(
    () =>
      listen<FidoPrompt>("fido-progress", (event) => {
        setFidoProgress(describeFidoPrompt(event.payload, builtInRef.current));
      }),
    [],
  );

  // Each step of a file being made ready to open, for the card that shows it.
  useEventSubscription(
    () =>
      listen<{ file_id: string; phase: Opening["phase"]; done: number; total: number }>(
        "open-progress",
        (event) => {
          const { file_id, phase, done, total } = event.payload;
          setOpening((now) =>
            now && now.fileId === file_id ? { ...now, phase, done, total } : now,
          );
        },
      ),
    [],
  );

  // What a running sync pass is moving, for the status bar and the row it
  // concerns. The pass's report clears it.
  //
  // Coalesced to one update per frame: this sets state on the whole app, and
  // a pass over a large silo reports often enough that a render per event is
  // the window spending its frames on a line of text. Only the newest
  // counts, since every earlier one is already wrong.
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  /// Work the pages keep in lib/lasting, for the sidebar's list of what runs.
  const lastingRunning = useRunningLasting(bootstrap?.silo?.id ?? "");
  const syncTicker = useMemo(() => coalesceLatest<SyncProgress>(setSyncProgress), []);
  useEffect(() => syncTicker.stop, [syncTicker]);
  useEventSubscription(
    () =>
      listen<SyncProgress>("sync-progress", (event) => {
        // Every open silo syncs in the background; only the one on screen
        // drives the status bar.
        if (event.payload.silo_id !== focusedSiloRef.current) return;
        syncTicker.push(event.payload);
      }),
    [syncTicker],
  );

  // Rust locks every silo when the workstation locks or suspends. The screen
  // behind that has to follow, or the user comes back to an explorer full of
  // file names belonging to a silo that is no longer open.
  //
  // Whatever the pages kept for a silo goes with it, as when Lock is pressed
  // here: an import waiting to be filed holds passwords in clear, and a
  // breach check still running stops.
  useEventSubscription(
    () =>
      listen("silos-locked", () => {
        forgetEverySilo();
        resetExplorer();
        void refreshBootstrap();
        // The picker marks which silos open without a key.
        void refreshSilos();
      }),
    [],
  );

  // Rust locks a silo idle well past its limit when this window's own sweep
  // did not (the window hung, or sat throttled while hidden). Only the silo
  // on screen changes what is on screen.
  useEventSubscription(
    () =>
      listen<string>("silo-idle-locked", (event) => {
        forgetLasting(event.payload);
        if (event.payload === focusedSiloRef.current) {
          resetExplorer();
          void refreshBootstrap();
        }
        void refreshSilos();
      }),
    [],
  );

  // An organisation's silo whose activity log could not be written locks
  // itself rather than go on unrecorded. Said here: the action that tried
  // may have no place of its own to show an error.
  useEventSubscription(
    () =>
      listen<string>("silo-audit-locked", (event) => {
        forgetLasting(event.payload);
        toasts.errorText(t("app.audit_locked"));
        if (event.payload === focusedSiloRef.current) {
          resetExplorer();
          void refreshBootstrap();
        }
        void refreshSilos();
      }),
    [],
  );

  // The key this session was opened with was removed on another device, and
  // a sync pass here just learned it: Rust locked the silo.
  useEventSubscription(
    () =>
      listen<{ id: string; name: string }>("silo-key-removed-locked", (event) => {
        const { id, name } = event.payload;
        forgetLasting(id);
        toasts.info(t("app.key_removed_locked", { name }));
        if (id === focusedSiloRef.current) {
          resetExplorer();
          void refreshBootstrap();
        }
        void refreshSilos();
      }),
    [toasts],
  );

  // Opening a silo can close the one unused the longest, when too many are
  // open at once. That one was not on screen, so nothing else says so.
  useEventSubscription(
    () =>
      listen<{ name: string; id?: string }>("silo-auto-locked", (event) => {
        if (event.payload.id) forgetLasting(event.payload.id);
        const name = event.payload.name;
        toasts.info(
          name ? t("app.auto_locked_named", { name }) : t("app.auto_locked_other"),
        );
        void refreshSilos();
      }),
    [toasts],
  );

  // Items from the Explorer menu that could not be added go back in the
  // queue, so the next unlock tries them again; this says which and why.
  useEventSubscription(
    () =>
      listen<string[]>("shell-upload-failed", (event) => {
        const failed = event.payload;
        if (failed.length === 0) return;
        const first = failed.slice(0, 3).join("; ");
        const more =
          failed.length > 3
            ? " " + t("app.shell_upload_failed_more", { count: failed.length - 3 })
            : "";
        toasts.error(t("app.shell_upload_failed", { count: failed.length, list: first }) + more);
      }),
    [toasts],
  );

  // "clipboard-cleared" has no listener on purpose. It fires shortly after
  // every copied secret and at every lock, so a toast for it would follow
  // nearly every copy and teach people to ignore toasts.

  // A file opened from a silo is still open in another app, so its
  // decrypted copy stayed on disk after the lock.
  useEventSubscription(
    () =>
      listen("scratch-still-open", () => {
        toasts.errorText(t("app.scratch_still_open"));
      }),
    [toasts],
  );

  // Only keys tied to this computer and no recovery code: allowed by
  // releases before 1.5.1, and one fingerprint change or TPM reset from
  // losing the silo. Kept on screen until closed, once per run.
  const warnedWayBack = useRef(false);
  /// Silos already told this run that a removal left their password here.
  const keptPasswordTold = useRef(new Set<string>());
  useEventSubscription(
    () =>
      listen<boolean>("silo-without-way-back", (event) => {
        if (warnedWayBack.current) return;
        warnedWayBack.current = true;
        toasts.push(
          "error",
          t(event.payload ? "app.silo_without_way_back_password" : "app.silo_without_way_back"),
          0,
        );
      }),
    [toasts],
  );

  // Opened with the secret a security key gave before it had a PIN, which
  // Windows can no longer reach: worth fixing while the key is at hand.
  useEventSubscription(
    () =>
      listen("key-added-without-pin", () => {
        toasts.errorText(t("app.key_added_without_pin"));
      }),
    [toasts],
  );

  // Opened with a Touch ID key from before the quantum protection: worth
  // replacing while the Mac is at hand. Kept until closed.
  useEventSubscription(
    () =>
      listen("touch-id-superseded", () => {
        toasts.push("error", t("app.touch_id_superseded"), 0);
      }),
    [toasts],
  );

  // Suppress the native WebView right-click menu everywhere by default,
  // only the file explorer wires up a real context menu (folder/file
  // actions); other screens have no use for a right-click menu at all.
  useEffect(() => {
    const handler = (e: globalThis.MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", handler);
    return () => document.removeEventListener("contextmenu", handler);
  }, []);

  useEventSubscription(
    () =>
      listen("shell-upload-pending", () => {
        // Only safe to drain the queue once we know a session is open,
        // otherwise vault_list_all_folders would fail and the paths would be
        // lost rather than left for the post-unlock check to pick up.
        if (unlockedRef.current) {
          void checkPendingShellUploads();
        }
      }),
    [checkPendingShellUploads],
  );

  useEventSubscription(
    () =>
      listen("shell-download-pending", () => {
        if (unlockedRef.current) {
          void checkPendingShellDownloads();
        }
      }),
    [checkPendingShellDownloads],
  );

  // Dropping files on the window is the first thing anyone tries in a file
  // manager. Registered once and reading through a ref, because re-binding
  // the OS-level handler on every navigation would drop events mid-drag.
  useEventSubscription(
    () =>
      getCurrentWebview().onDragDropEvent((event) => {
        // Only `drop` imports. Tauri sends the paths with `enter` too, as the
        // drag crosses into the window: importing on it uploaded every
        // dropped file twice, and a file dragged across without a drop.
        if (event.payload.type !== "drop") {
          setDropActive(
            event.payload.type !== "leave" && unlockedRef.current && viewRef.current === "files",
          );
          return;
        }
        setDropActive(false);
        // Only the file browser has somewhere to put them; dropping onto
        // Settings or Passwords should do nothing rather than something
        // surprising.
        if (!unlockedRef.current || viewRef.current !== "files") return;
        // The toolbar buttons are disabled during a transfer and Ctrl+V
        // checks the same thing, but a drop arrives from the OS and used to
        // walk past all of it. Two imports at once share one cancel flag,
        // one progress line and one set of progress events: Cancel hit both,
        // the text jumped between them, and whichever finished first tore
        // down the other's progress bar.
        // The import itself refuses a second one at once (`claimImport`).
        void importPathsRef.current?.(event.payload.paths, "Added");
      }),
    [],
  );

  // Changes made on another device arrive between renders, so the list on
  // screen is stale the moment a pass applies anything.
  useEventSubscription(
    () =>
      listen("vault-changed", () => {
        if (unlockedRef.current && !shellUploadOpen.current) {
          void refreshCurrentFolderRef.current?.();
          // Credentials are read into memory and were never re-read, so a
          // login changed on another device stayed stale on this one until
          // the silo was reopened.
          void refreshPasswordsRef.current?.();
        }
      }),
    [],
  );

  /// refreshSync, for the report listener below, which subscribes once.
  const refreshSyncRef = useRef<() => Promise<void>>(async () => {});

  // Every pass reports, including the ones that gave up before touching a
  // target, so the indicator has to read the report rather than treat the
  // event's arrival as good news. A pass where no target would even open
  // produces the same zeroes as one with nothing to do.
  //
  // A rename forced by another device's changes is the one thing here worth
  // interrupting for: a file the user knows by name is now called something
  // else, and nothing else on screen would say so.
  useEventSubscription(
    () =>
      listen<SyncReport>("sync-report", (event) => {
        const report = event.payload;
        // Every open silo syncs in the background. A background silo's pass
        // says nothing about the one on screen: its error is not this silo's
        // error, and its success is not this silo's timestamp. Only the
        // rebuild question is raised for any silo, by id.
        const onScreen = !report.silo_id || report.silo_id === focusedSiloRef.current;
        const rebuildId = report.silo_id ?? focusedSiloRef.current;
        if (report.needs_rebuild && rebuildId) {
          setNeedsRebuild((prev) => new Set(prev).add(rebuildId));
        }
        if (report.needs_rejoin && rebuildId) {
          setNeedsRejoin((prev) => new Set(prev).add(rebuildId));
        }
        // Said for any silo, and once: the next pass finds nothing more.
        // Named, since it may not be the one on screen.
        const siloName = silosRef.current.find((s) => s.id === report.silo_id)?.name;
        const about = (text: string) => (siloName ? `${siloName}: ${text}` : text);
        if (report.password === "added") {
          toasts.push("info", about(t("app.password_added")), 0);
        } else if (report.password === "adopted") {
          toasts.push("info", about(t("app.password_adopted")), 0);
        } else if (report.password === "removed-elsewhere") {
          toasts.push("info", about(t("app.password_removed_elsewhere")), 0);
        } else if (report.password === "dropped-after-rotation") {
          toasts.push("info", about(t("app.password_dropped_rotation")), 0);
        } else if (report.password === "kept-after-removal") {
          // Every pass says it until the user acts: once per silo per run.
          const told = keptPasswordTold.current;
          const id = report.silo_id ?? "";
          if (!told.has(id)) {
            told.add(id);
            toasts.push("info", about(t("app.password_kept_after_removal")), 0);
          }
        }
        if (report.password && report.password !== "none" && onScreen) {
          void refreshRecovery();
        }
        if (report.password && report.password !== "none" && report.password !== "kept-after-removal" && onScreen) {
          void refreshBootstrap();
        }
        // Said for any silo, and once: the next pass finds no code to drop.
        if (report.recovery_turned_off) {
          toasts.push("info", t("app.recovery_turned_off"), 0);
          if (onScreen) {
            void invoke<RecoveryStatus>("recovery_status")
              .then(setRecovery)
              .catch(() => {});
          }
        }
        if (!onScreen) return;
        // A pass may have started the log (on by default) or brought a
        // change to it from another device.
        void invoke<AuditStatus>("audit_status")
          .then(setAuditLog)
          .catch(() => {});
        // Ahead of the clear, or a frame still holding the last step would
        // land after the pass ended and put the progress line back.
        syncTicker.stop();
        setSyncProgress(null);
        if (report.needs_rebuild) {
          setSync((prev) => ({ ...prev, state: "idle" }));
          return;
        }
        // Stood down for a pass already running. It reached nothing, so the
        // spinner has to stop but the timestamp must not move: stamping it
        // would claim the copies were current as of now on the strength of
        // work this pass did not do.
        if (report.skipped) {
          setSync((prev) => ({ ...prev, state: "ok" }));
          return;
        }
        // The count in the status bar now, not at the next 20 s poll.
        void refreshSyncRef.current();

        // Only a pass that reached a copy and finished moves the timestamp.
        // Offline, the old one stays and the line says when it tries again.
        const outcome = syncOutcome(report, "");
        const retryAt = restingUntil(report, Date.now());
        setSync((prev) =>
          outcome.kind === "error"
            ? {
                ...prev,
                state: "error",
                lastError: outcome.message,
                retryAt,
                needsUpdate: !!report.needs_update && !report.error,
                behind: null,
              }
            : {
                ...prev,
                state: "ok",
                lastSyncAt: reachedNone(report) || report.error ? prev.lastSyncAt : Date.now(),
                lastError: null,
                retryAt: null,
                needsUpdate: false,
                behind: behindCopy(report),
              },
        );

        // One message however many were renamed: a pass that resolves
        // twenty clashes is one event to report, not twenty.
        const renamed = report.renamed;
        if (renamed.length === 1) {
          toasts.info(t("app.renamed_one", { name: renamed[0]! }));
        } else if (renamed.length > 1) {
          toasts.info(
            t("app.renamed_many", { count: renamed.length, names: renamed.slice(0, 3).join(", ") }),
          );
        }
      }),
    [toasts, syncTicker],
  );

  /// This device was away long enough that the changes it is missing have
  /// been compacted out of the silo. Asked as a dialog rather than a toast:
  /// nothing syncs until it is answered, in either direction.
  /// The silo that asked to be rebuilt, by id, rather than a bare flag.
  ///
  /// The prompt outlives the screen that raised it: a background pass can
  /// discover this about a silo the user then steps away from, and the
  /// dialog is drawn above every screen including the picker. With a
  /// boolean, answering it after switching rebuilt whichever silo happened
  /// to be focused, throwing away that silo's unpushed changes and giving
  /// it a new device identity.
  ///
  /// A set, and kept across switching: a background silo's prompt waits
  /// until that silo is on screen, where it used to be cleared on the way.
  const [needsRebuild, setNeedsRebuild] = useState<ReadonlySet<string>>(() => new Set());
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildProgress, setRebuildProgress] = useState<string | null>(null);
  // Silos whose key was replaced on another device: set up again in place,
  // keeping what this computer had not sent.
  const [needsRejoin, setNeedsRejoin] = useState<ReadonlySet<string>>(() => new Set());
  const [rejoining, setRejoining] = useState(false);
  // A long history takes minutes to come down and as long again to build.
  useEventSubscription(
    () =>
      listen<{ fetched: number; total: number; building: boolean }>(
        "rebuild-progress",
        ({ payload }) => {
          setRebuildProgress(
            payload.building
              ? t("start.join_building")
              : t("start.join_downloading", { done: payload.fetched, total: payload.total }),
          );
        },
      ),
    [],
  );
  const dropRebuild = useCallback((siloId: string) => {
    setNeedsRebuild((prev) => {
      if (!prev.has(siloId)) return prev;
      const next = new Set(prev);
      next.delete(siloId);
      return next;
    });
  }, []);

  const dropRejoin = useCallback((siloId: string) => {
    setNeedsRejoin((prev) => {
      if (!prev.has(siloId)) return prev;
      const next = new Set(prev);
      next.delete(siloId);
      return next;
    });
  }, []);

  const rejoinHere = async (code: string | null) => {
    const siloId = bootstrap?.silo?.id;
    if (!siloId || !needsRejoin.has(siloId)) return;
    setRejoining(true);
    try {
      const kept = await invoke<number>("vault_rejoin_here", { siloId, code });
      dropRejoin(siloId);
      await refreshBootstrap();
      await refreshCurrentFolder();
      await refreshSync();
      toasts.success(kept > 0 ? t("app.rejoined_kept", { count: kept }) : t("app.rejoined_nothing"));
    } catch (e) {
      toasts.error(e);
    } finally {
      setRejoining(false);
    }
  };

  const rebuildFromSnapshot = async () => {
    const siloId = bootstrap?.silo?.id;
    if (!siloId || !needsRebuild.has(siloId)) return;
    setRebuilding(true);
    setRebuildProgress(null);
    try {
      await invoke("vault_rebuild_from_snapshot", { siloId });
      dropRebuild(siloId);
      await refreshCurrentFolder();
      await refreshSync();
      toasts.success(t("app.rebuilt_in_step"));
    } catch (e) {
      toasts.error(e);
    } finally {
      setRebuilding(false);
    }
  };

  useEffect(() => {
    importPathsRef.current = importPaths;
  });

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  // Mirrored into a ref for the OS drop handler, which is registered once at
  // mount and so never sees a later render's state.
  const transferBusy = busy("transfer");
  useEffect(() => {
    transferInFlightRef.current = transferBusy;
  }, [transferBusy]);

  /**
   * Recovers an explorer that is open on nothing. Every action reads the
   * current folder and returns quietly if there isn't one, so that state
   * looks normal and does nothing at all: no error, no clue. Making it
   * self-correcting beats a dead window the user can only escape by
   * restarting.
   */
  useEffect(() => {
    if (!meta || currentFolder) return;
    void (async () => {
      try {
        const root = await invoke<FolderEntry>("vault_root_folder");
        setCurrentFolder(root);
        setEntries(await invoke<VaultEntry[]>("vault_list_folder", { folderId: root.id }));
        setNavHistory([root.id]);
        setNavIndex(0);
      } catch {
        // Locked or mid-teardown; the screens that own those states handle it.
      }
    })();
  }, [meta, currentFolder]);

  useEffect(() => {
    focusedSiloRef.current = bootstrap?.silo?.id ?? null;
    void refreshSiloAutoLock(bootstrap?.silo?.id ?? null);
    unlockedRef.current = Boolean(
      bootstrap?.provisioned &&
        !bootstrap.locked &&
        meta !== null &&
        (bootstrap.fido_enrolled || bootstrap.password_set === true),
    );
    // refreshSiloAutoLock is a useCallback([]) declared further down, so it
    // never changes identity; naming it here would read it before its
    // declaration and throw.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrap, meta]);

  const auditSiloOpen =
    bootstrap?.provisioned && !bootstrap.locked && meta !== null ? bootstrap?.silo?.id : null;
  useEffect(() => {
    if (!auditSiloOpen) {
      setAuditLog(null);
      return;
    }
    let live = true;
    invoke<AuditStatus>("audit_status")
      .then((status) => live && setAuditLog(status))
      .catch(() => live && setAuditLog(null));
    return () => {
      live = false;
    };
  }, [auditSiloOpen]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setAnchorIndex(null);
    setRenamingId(null);
  }, []);

  /**
   * Everything on screen that belonged to the silo being left.
   *
   * Called from every path that changes or closes the focused silo: the
   * lock button, the idle sweep, the OS saying the user left, switching,
   * creating, joining, forgetting.
   *
   * It used to name a handful of things and leave the rest, which is the
   * wrong default: state added later lands in the "kept" pile by accident.
   * The worst of those was the recovery code, shown once and never cleared,
   * so switching silos put silo A's code on screen under silo B's name, and
   * the emergency kit would print that pair. Everything below is scoped to
   * one silo. **Anything silo-scoped added later belongs here.**
   */
  const resetExplorer = useCallback(() => {
    sessionEpoch.current += 1;
    setMeta(null);
    setEntries([]);
    setCurrentFolder(null);
    setNavHistory([]);
    setNavIndex(0);
    clearSelection();
    setSecurityKeys([]);

    // Secrets and one-time reveals first: these must never appear next to
    // another silo's name.
    setRecoveryCode(null);
    setRecovery({ enabled: false, created_at: null, required: false });
    setKeyAddSuccess(null);

    // The credential store, which is read per silo.
    setPasswordEntries([]);
    setPasswordCategories(null);
    setPasswordsLoaded(false);
    setSiloFactsLoaded(false);
    // The icons name the sites the silo has logins for.
    forgetFavicons();

    // Listings and counters that would otherwise describe the previous silo
    // until their own refresh happened to run.
    setTrashEntries([]);
    setFavoriteHits([]);
    setDevices([]);
    setBlobStatus(null);
    setDiskSpace(null);
    setFullCopy(false);
    setArchiveTargets(0);
    setSync({
      configured: false,
      pending: 0,
      state: "idle",
      lastSyncAt: null,
      lastError: null,
    });

    // Anything mid-flight that names the old silo. The fetch pool checks its
    // cancel flag between blobs, so setting it is what actually stops it.
    contentFetchCancelRef.current = true;
    setContentFetch(null);
    setGlobalResults(null);
    setSearching(false);
    setFocusEntryId(null);
    setRotationPending(false);
    setNewFolderName("");
    setNewKeyLabel("");
  }, [clearSelection]);

  /// Whether this device is meant to hold every blob rather than an index of
  /// them. Read with the rest of the silo's facts and after any change, since
  /// it decides whether "this computer is one of my copies" is true.
  const [fullCopy, setFullCopy] = useState(false);
  const refreshFullCopy = useCallback(async () => {
    try {
      const status = await invoke<{ enabled: boolean }>("full_copy_status");
      setFullCopy(status.enabled);
    } catch {
      setFullCopy(false);
    }
  }, []);

  const setFullCopyEnabled = async (on: boolean) => {
    try {
      await invoke("set_full_copy", { enabled: on });
      setFullCopy(on);
      if (on) {
        // Fetching happens on the sync pass, so say what will happen rather
        // than letting a checkbox tick and nothing visibly follow.
        toasts.info(t("app.full_copy_on"));
        await refreshSync();
      }
    } catch (e) {
      toasts.error(e);
      await refreshFullCopy();
    }
  };

  /// Room left where the silo lives. Read when the silo opens and after an
  /// import, the only moments it changes by anything worth saying.
  const [diskSpace, setDiskSpace] = useState<SpaceReport | null>(null);
  const refreshDiskSpace = useCallback(async () => {
    try {
      setDiskSpace(await invoke<SpaceReport>("vault_disk_space", { paths: [] }));
    } catch {
      // An unplugged drive answers this way, and it is not news: the silo
      // being unreachable is already visible everywhere else.
      setDiskSpace(null);
    }
  }, []);

  const retryFidoDetection = async () => {
    begin("keys");
    try {
      await refreshBootstrap();
    } catch (e) {
      toasts.error(e);
    } finally {
      end("keys");
    }
  };

  const refreshTrash = useCallback(async () => {
    const epoch = sessionEpoch.current;
    try {
      const list = await invoke<TrashItem[]>("vault_list_trash");
      if (epoch === sessionEpoch.current) setTrashEntries(list);
    } catch {
      // Silent, this also runs opportunistically right after unlock (to
      // populate the sidebar badge) and on every trash/restore action, so a
      // toast here would be noisy; the Trash view's own visit still surfaces
      // failures loudly enough to matter.
    }
  }, []);

  useEffect(() => {
    void refreshBootstrap();
  }, [refreshBootstrap]);

  /**
   * A silo the backend still holds open is stepped into, not asked about:
   * on launch, bootstrap reported the session as unlocked while `meta` was
   * still null, so the key prompt appeared for a silo that needed no key.
   * Guarded on `meta === null` so it fires only outside a silo; every other
   * bootstrap refresh happens with meta set, and re-running would throw the
   * user back to the root folder.
   */
  /// A key change left half done, which makes syncing fail until it is
  /// finished. Held here rather than beside the rotation handlers because
  /// the check below runs long before them, on the silo opening.
  const [rotationPending, setRotationPending] = useState(false);

  /// Asks the silo folder whether a key change is staged. Cheap and local.
  const refreshRotationPending = useCallback(async () => {
    try {
      const pending = await invoke<boolean>("vault_rotation_pending");
      setRotationPending(pending);
      return pending;
    } catch {
      setRotationPending(false);
      return false;
    }
  }, []);

  /// A key change left half done makes every sync pass fail against storage
  /// that is part-way converted, and the only way out is forward. Keyed on
  /// the silo being open rather than on the unlock command, because joining,
  /// recovery and stepping into a silo left unlocked all arrive here too.
  const rotationCheckedRef = useRef<string | null>(null);

  /// Another silo opens on its own first page. Staying where the last one
  /// was left meant someone on Advanced in one silo landed on Advanced in
  /// the next, one click from removing the wrong one. Before the check
  /// below, so a half-done key change can still send the user to it.
  const shownSiloRef = useRef<string | null>(null);
  useEffect(() => {
    const siloId = bootstrap?.silo?.id ?? null;
    if (siloId === shownSiloRef.current) return;
    shownSiloRef.current = siloId;
    setView("files");
    setSettingsSection("overview");
    setFirstRun(false);
  }, [bootstrap?.silo?.id]);

  // The app's settings screen closes when the screen under it changes, so a
  // silo that opens or locks is what the user sees next.
  useEffect(() => {
    setAppSettingsOpen(false);
  }, [bootstrap?.silo?.id, bootstrap?.locked]);

  useEffect(() => {
    const siloId = bootstrap?.silo?.id ?? null;
    if (!siloId || bootstrap?.locked) {
      rotationCheckedRef.current = null;
      return;
    }
    if (rotationCheckedRef.current === siloId) return;
    rotationCheckedRef.current = siloId;
    void (async () => {
      if (await refreshRotationPending()) {
        setView("settings");
        setSettingsSection("advanced");
        toasts.info(t("app.rotation_pending"));
      }
    })();
  }, [bootstrap?.silo?.id, bootstrap?.locked, refreshRotationPending, toasts]);

  const steppingInRef = useRef(false);
  useEffect(() => {
    if (steppingInRef.current) return;
    if (
      !bootstrap?.silo ||
      bootstrap.locked ||
      !(bootstrap.fido_enrolled || bootstrap.password_set === true)
    )
      return;
    if (meta !== null) return;
    steppingInRef.current = true;
    void (async () => {
      try {
        await finishOpeningSilo(await invoke<VaultMeta>("vault_meta"));
      } catch {
        // The session went away between the two calls; the key prompt is
        // then the right screen after all.
      } finally {
        steppingInRef.current = false;
      }
    })();
  });

  useEffect(() => {
    if (view === "trash" && meta) {
      void refreshTrash();
    }
  }, [view, meta, refreshTrash]);

  const refreshSilos = useCallback(async () => {
    try {
      setSilos(await invoke<Silo[]>("silo_list"));
    } catch {
      setSilos([]);
    } finally {
      setSilosLoaded(true);
    }
  }, []);

  /// Reads the focused silo's own timeout out of the idle report, which is
  /// where the backend already publishes it.
  const refreshSiloAutoLock = useCallback(async (siloId: string | null) => {
    if (!siloId) {
      setSiloAutoLockMinutes(null);
      return;
    }
    try {
      const idle = await invoke<SiloIdleStatus[]>("silo_idle_status");
      setSiloAutoLockMinutes(idle.find((s) => s.id === siloId)?.auto_lock_minutes ?? null);
    } catch {
      setSiloAutoLockMinutes(null);
    }
  }, []);

  const setSiloAutoLock = async (minutes: number | null) => {
    const id = focusedSiloRef.current;
    if (!id) return;
    try {
      await invoke("silo_set_auto_lock", { id, minutes });
      setSiloAutoLockMinutes(minutes);
    } catch (e) {
      toasts.error(e);
    }
  };

  // The registry is read once at launch, alongside the bootstrap: which
  // silos exist and which one is open are two halves of the same answer.
  useEffect(() => {
    void refreshSilos();
  }, [refreshSilos]);

  /**
   * Scheduled update check: at most one successful request per day,
   * evaluated hourly, because the app is left running for days and a
   * launch-only check would go quiet on the machines that need patches
   * most. The timestamp is written only after a completed request, so an
   * offline laptop does not lose its daily window to a failed attempt.
   * Failures are silent; the manual button in Settings bypasses this.
   *
   * 1.0.0 and 1.1.0 sent 2-4 requests per check: the effect restarted on
   * every render while the first request was still out. The in-flight flag
   * keeps any restart from sending another.
   */
  const updateCheckInFlight = useRef(false);
  const updateInHand = useRef(false);
  useEffect(() => {
    if (!autoUpdateEnabled) return;
    let cancelled = false;

    const runIfDue = async () => {
      if (updateCheckInFlight.current) return;
      const raw = localStorage.getItem(UPDATE_LAST_CHECK_KEY);
      const last = raw === null ? null : Number.parseInt(raw, 10);
      // Found by an earlier run: shown again from what that check left, so a
      // restart inside the day asks the server nothing.
      if (!updateInHand.current) {
        const pending = pendingToShow(localStorage.getItem(UPDATE_PENDING_KEY), __APP_VERSION__);
        if (pending) setBackgroundUpdate((held) => held ?? { version: pending });
        else localStorage.removeItem(UPDATE_PENDING_KEY);
      }
      if (!shouldCheckForUpdate(last, Date.now())) return;
      updateCheckInFlight.current = true;
      try {
        const result = await checkForUpdate();
        localStorage.setItem(UPDATE_LAST_CHECK_KEY, String(Date.now()));
        if (!result.available) {
          localStorage.removeItem(UPDATE_PENDING_KEY);
          return;
        }
        localStorage.setItem(UPDATE_PENDING_KEY, result.version);
        // Kept even when this run of the effect was cancelled meanwhile: the
        // run that replaced it found the request in flight and sent none.
        updateInHand.current = true;
        setBackgroundUpdate({ version: result.version });
        if (cancelled) return;
        // Said once per version, not once per day: the same toast every
        // morning trains people to dismiss it unread. Not for a version the
        // user postponed.
        const postponed = readPostponed(localStorage.getItem(UPDATE_POSTPONED_KEY));
        if (
          localStorage.getItem(UPDATE_NOTIFIED_KEY) !== result.version &&
          !isPostponed(postponed, result.version, Date.now())
        ) {
          localStorage.setItem(UPDATE_NOTIFIED_KEY, result.version);
          toasts.info(t("app.update_available", { version: result.version }));
        }
      } catch {
        // Offline or endpoint unreachable. The next hourly pass retries.
      } finally {
        updateCheckInFlight.current = false;
      }
    };

    void runIfDue();
    const timer = window.setInterval(() => void runIfDue(), UPDATE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [autoUpdateEnabled, toasts]);

  const createSilo = async (name: string, location: string | null) => {
    begin("silo");
    try {
      await invoke("silo_create", { name, location });
      await refreshSilos();
      setBootstrap(await invoke<Bootstrap>("app_bootstrap"));
      resetExplorer();
      toasts.success(t("app.silo_created", { name }));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  const renameSilo = async (name: string) => {
    if (!bootstrap?.silo) return;
    begin("silo");
    try {
      await invoke("silo_rename", { id: bootstrap.silo.id, name });
      await refreshSilos();
      setBootstrap(await invoke<Bootstrap>("app_bootstrap"));
      toasts.success(t("app.renamed"));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  const forgetSilo = async (target?: Silo) => {
    const silo = target ?? bootstrap?.silo;
    if (!silo) return;
    // One question, not two: deleting the files is a box on the same
    // dialog. Asking afterwards meant committing to "Remove" before
    // learning there was a harsher half. The box appears only when the
    // folder is reachable and the silo unlocked: the backend deletes the
    // files of an unlocked silo only, and a locked one says how.
    const unlocked = target ? target.unlocked : bootstrap?.locked === false;
    const canDelete = silo.present && unlocked;
    const { ok, option: alsoDelete } = await askConfirmWith(
      t("app.forget_title"),
      silo.present
        ? t("app.forget_present", { name: silo.name, path: silo.path }) +
            (unlocked ? "" : ` ${t("app.forget_delete_locked")}`)
        : t("app.forget_absent", { name: silo.name }),
      {
        confirmLabel: t("app.forget_button"),
        danger: true,
        option: canDelete
          ? {
              label: t("app.forget_delete_files"),
              hint: t("app.forget_delete_files_hint", { path: silo.path }),
            }
          : undefined,
      },
    );
    if (!ok) return;

    begin("silo");
    try {
      await invoke("silo_forget", { id: silo.id, deleteFiles: alsoDelete });
      forgetLasting(silo.id);
      forgetSiloStorage(silo.id);
      dropRebuild(silo.id);
      setMeta(null);
      unlockedRef.current = false;
      await refreshSilos();
      setBootstrap(await invoke<Bootstrap>("app_bootstrap"));
      resetExplorer();
      toasts.success(alsoDelete ? t("app.forget_done_deleted") : t("app.forget_done"));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  const openSilo = async (id: string) => {
    begin("silo");
    try {
      await invoke("silo_open", { id });
      await refreshSilos();
      resetExplorer();
      const next = await invoke<Bootstrap>("app_bootstrap");
      setBootstrap(next);
      // A silo left unlocked is stepped straight into; only a locked one
      // sends the user to the key prompt, or switching back and forth would
      // ask for a key each way. Through the same path the key prompt ends
      // in, not just `setMeta`: opening a silo means landing in its root
      // folder, and metadata alone leaves the explorer with no current
      // folder, which every action reads before doing anything.
      if (next.locked) {
        setMeta(null);
      } else {
        await finishOpeningSilo(await invoke<VaultMeta>("vault_meta"));
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  // Back to the picker, with the silo left as it was. Stepping out to
  // reach another silo is not a decision to lock this one; each silo's own
  // timeout handles walking away.
  const closeSilo = async () => {
    begin("silo");
    try {
      await invoke("silo_blur");
      setMeta(null);
      unlockedRef.current = false;
      await refreshSilos();
      setBootstrap(await invoke<Bootstrap>("app_bootstrap"));
      resetExplorer();
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  /// Everything opening a silo does, whether it took a key, a code, a join
  /// or only a switch to a silo left unlocked. Switching used to stop at the
  /// root folder, so the trash, the Explorer queue, the auto-import scan and
  /// the disk space check waited for the next real unlock.
  const finishOpeningSilo = async (m: VaultMeta) => {
    const epoch = sessionEpoch.current;
    setMeta(m);
    const root = await invoke<FolderEntry>("vault_root_folder");
    const list = await invoke<VaultEntry[]>("vault_list_folder", { folderId: root.id });
    if (epoch !== sessionEpoch.current) return;
    setCurrentFolder(root);
    setEntries(list);
    setNavHistory([root.id]);
    setNavIndex(0);
    clearSelection();

    // Protected folders are scanned here rather than by a watcher, because
    // this is the moment the vault is open and the user is present. Not
    // awaited: a folder with thousands of files would otherwise hold the
    // explorer closed while it worked, and nothing on screen depends on it.
    void refreshTrash();
    void refreshDiskSpace();
    void refreshFullCopy();
    void invoke<{ imported: number }>("protected_folders_scan")
      .then((report) => {
        if (report.imported > 0) void refreshCurrentFolderRef.current?.();
      })
      .catch(() => {
        // A folder on an unplugged drive is the ordinary case, not an error
        // worth interrupting someone who just opened their silo.
      });
    void drainShellQueues();
  };

  const joinSilo = async (meta: unknown) => {
    await refreshSilos();
    setBootstrap(await invoke<Bootstrap>("app_bootstrap"));
    setJoining(false);
    await finishOpeningSilo(meta as VaultMeta);
    toasts.success(t("app.joined"));
  };

  /// The silo's first way in as an unlock password instead of a key. The
  /// recovery code that follows cannot be skipped.
  const setFirstPassword = async (password: string, confirmedWeak: boolean) => {
    begin("keys");
    try {
      await invoke("password_set", { password, confirmedWeak });
      const b = await invoke<Bootstrap>("app_bootstrap");
      setBootstrap(b);
      resetExplorer();
      // The first-run steps make the recovery code: a silo that already has
      // one (opened with it to get here) keeps it, and skips them.
      if (b.recovery_set !== true) setFirstRun(true);
      toasts.success(t("settings.password_done_set"));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("keys");
    }
  };

  const enrollPrimaryKey = async (authenticator: Authenticator, organisation = false) => {
    const platform = platformStrings(osOf(bootstrap));
    setFidoProgress(null);
    begin("keys");
    try {
      await invoke("fido_enroll_primary", { authenticator, organisation });
      const b = await invoke<Bootstrap>("app_bootstrap");
      setBootstrap(b);
      resetExplorer();
      setFirstRun(true);
      toasts.success(
        authenticator === "this-device"
          ? t("app.enrolled_builtin", { name: platform.builtIn })
          : authenticator === "phone"
            ? t("app.enrolled_phone")
            : t("app.enrolled_key"),
      );
    } catch (e) {
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  /// A silo whose local copy the key found damaged, and which the user
  /// agreed to rebuild. The rebuild needs the recovery code, so the unlock
  /// screen asks for it and the next code unlock rebuilds first.
  const [repairWithCode, setRepairWithCode] = useState<string | null>(null);
  // The repair downloads the whole history and builds from it, which for a
  // large silo is minutes: its steps go on the unlock screen.
  const repairingRef = useRef(false);
  useEventSubscription(
    () =>
      listen<{ fetched: number; total: number; building: boolean }>(
        "join-progress",
        ({ payload }) => {
          if (!repairingRef.current) return;
          setFidoProgress(
            payload.building
              ? t("start.join_building")
              : t("start.join_downloading", { done: payload.fetched, total: payload.total }),
          );
        },
      ),
    [],
  );
  const repairFromStorage = async (siloId: string, code: string) => {
    repairingRef.current = true;
    try {
      try {
        await invoke("vault_repair_from_storage", { siloId, code });
      } catch (e) {
        // The code opened a key a rotation retired. Only the user knows
        // whether a key change was left unfinished, so asked, not refused.
        if (decodeAppError(e).code !== "err.join_retired_key") throw e;
        const go = await askConfirm(t("app.join_retired_title"), formatAppError(e), {
          confirmLabel: t("start.join_retired_go"),
          danger: true,
        });
        if (!go) throw e;
        await invoke("vault_repair_from_storage", { siloId, code, allowRetired: true });
      }
    } finally {
      repairingRef.current = false;
      setFidoProgress(null);
    }
  };

  const unlockSilo = async (recoveryCodeUsed?: string, passwordUsed?: string): Promise<void> => {
    setFidoProgress(null);
    let reopenAfterRepair = false;
    let repairedNow = false;
    begin("silo");
    try {
      const siloId = bootstrap?.silo?.id;
      if (recoveryCodeUsed && siloId && repairWithCode === siloId) {
        await repairFromStorage(siloId, recoveryCodeUsed);
        repairedNow = true;
        setRepairWithCode(null);
        toasts.info(t("app.repaired"));
      }
      // Same session either way: a code and a key both end up handing the
      // silo its data encryption key, and nothing downstream can tell which.
      const m = passwordUsed
        ? await invoke<VaultMeta>("vault_unlock_with_password", { password: passwordUsed })
        : recoveryCodeUsed
          ? await invoke<VaultMeta>("vault_unlock_with_recovery", { code: recoveryCodeUsed })
          : await invoke<VaultMeta>("vault_unlock");
      await finishOpeningSilo(m);
      const after = await refreshBootstrap();
      // A password is typed rarely when the built-in authenticator does it:
      // offered once per unlock where it can be added and no key is here.
      if (passwordUsed && after?.platform_authenticator && !after.key_usable_here) {
        toasts.info(
          t("app.password_nudge", { builtIn: platformStrings(osOf(after)).builtIn }),
        );
      }
      try {
        const keys = await invoke<SecurityKeyInfo[]>("fido_list_keys");
        setSecurityKeys(keys);
      } catch {
        setSecurityKeys([]);
      }

      unlockedRef.current = true;

      // Read, not acted on. A silo without a recovery code is reported by
      // Health, which links to the one screen where setting one up sits
      // beside printing it, so the choice reads as a decision rather than
      // something that happened to the user on the way in.
      try {
        setRecovery(await invoke<RecoveryStatus>("recovery_status"));
      } catch {
        // A silo that cannot report its recovery state is not a reason to
        // block the unlock the user actually asked for.
      }
    } catch (e) {
      // Both encrypted snapshots of the local index are damaged: nothing on
      // this disk opens, and the way back is rebuilding from the backup.
      // The rebuild needs the recovery code, so after a key the user is
      // asked for it; with the code already in hand it runs at once.
      const corrupted = decodeAppError(e).message.includes("database corrupted");
      if (corrupted && !recoveryCodeUsed && bootstrap?.silo?.id) {
        const rebuild = await askConfirm(
          t("app.repair_title"),
          t("app.repair_with_code"),
          { confirmLabel: t("app.repair_enter_code") },
        );
        if (rebuild) {
          setRepairWithCode(bootstrap.silo.id);
          return;
        }
      }
      if (corrupted && recoveryCodeUsed && !repairedNow && bootstrap?.silo?.id) {
        const rebuild = await askConfirm(
          t("app.repair_title"),
          t("app.repair_with_entered_code"),
          { confirmLabel: t("app.repair_button") },
        );
        if (rebuild) {
          // The outer finally still runs after this return.
          try {
            await repairFromStorage(bootstrap.silo.id, recoveryCodeUsed);
            toasts.info(t("app.repaired"));
            // Opened again the ordinary way once this attempt has wound
            // down. Opening it here skipped the bootstrap refresh, so the
            // unlock screen stayed up over an open silo, with no trash,
            // keys or recovery state read. No return here: one skipped the
            // reopen after `finally` and left the code screen up.
            reopenAfterRepair = true;
          } catch (repairError) {
            toasts.error(repairError);
            return;
          }
        }
      }
      if (!reopenAfterRepair) toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("silo");
    }
    if (reopenAfterRepair) await unlockSilo(recoveryCodeUsed);
  };

  /// Paths queued by the Explorer verbs while the app was locked. Deferred
  /// until the silo is actually usable, and until the recovery step (which
  /// can sit in front of it) is out of the way.
  const drainShellQueues = async () => {
    await checkPendingShellUploads();
    await checkPendingShellDownloads();
  };

  /// Everything running in the background, for the sidebar: what this
  /// component drives itself, then what the pages keep in lib/lasting.
  const backgroundTasks = (): BackgroundTask[] => {
    const tasks: BackgroundTask[] = [];
    const syncing = syncTask(syncProgress, sync.state === "syncing");
    if (syncing) tasks.push(syncing);
    if (contentFetch) {
      tasks.push({
        id: "fetch",
        label: t("nav.task_download_all"),
        detail: `${contentFetch.done} / ${contentFetch.total}`,
        place: { section: "backup" },
      });
    }
    if (uploadProgress) {
      tasks.push({ id: "transfer", label: uploadProgress, detail: null, place: { view: "files" } });
    }
    // A large import writes one entry at a time, for minutes.
    if (passwordImport) {
      tasks.push({
        id: "pw-import",
        label: t("nav.task_passwords"),
        detail: `${passwordImport.done} / ${passwordImport.total}`,
        place: { view: "passwords" },
      });
    }
    if (opening) {
      tasks.push({
        id: "open",
        label: t("nav.task_opening", { name: opening.name }),
        detail: opening.total > 0 ? `${Math.floor((opening.done / opening.total) * 100)}%` : null,
        place: { view: "files" },
      });
    }
    const kept = lastingTasks(lastingRunning);
    // A sync started on the Backup page is the same pass: listed once.
    const shown = syncing ? kept.filter((task) => task.id !== "backup") : kept;
    return [...tasks, ...shown];
  };

  // Quit from the tray. Work that would be cut off is named first; a sync
  // pass is not, since the next start carries on from where it stopped.
  const runningWorkRef = useRef<() => string[]>(() => []);
  runningWorkRef.current = () => {
    const names = backgroundTasks()
      .filter((task) => task.id !== "sync")
      .map((task) => task.label);
    if (rebuilding) names.push(t("app.out_of_step_title"));
    if (shellUploadBusy) names.push(t("dlg.adding"));
    return names;
  };
  useEventSubscription(
    () =>
      listen("quit-requested", () => {
        const running = runningWorkRef.current();
        if (running.length === 0) {
          void invoke("app_quit");
          return;
        }
        void (async () => {
          await invoke("app_quit_hold");
          const quit = await askConfirm(
            t("app.quit_busy_title"),
            t("app.quit_busy", { list: running.join(", ") }),
            { confirmLabel: t("app.quit_busy_button"), danger: true },
          );
          if (quit) await invoke("app_quit");
        })();
      }),
    [askConfirm],
  );

  const lockSilo = useCallback(async () => {
    // This silo, not every open one. The button lives in one silo's
    // sidebar, so it reads as a statement about that silo, locking the
    // others too is a decision the user did not make here. Quitting and
    // the per-silo timeouts are what close the rest.
    const id = focusedSiloRef.current;
    await invoke("vault_lock", { id });
    if (id) forgetLasting(id);
    resetExplorer();
    await refreshBootstrap();
  }, [refreshBootstrap, resetExplorer]);

  /// Backing out of enrolment. The silo was created moments ago and holds
  /// nothing, so discarding it outright is both what the user means and the
  /// only outcome that doesn't leave an unopenable entry in the list, a
  /// silo with no enrolled key cannot be opened again.
  const discardUnenrolledSilo = async () => {
    const silo = bootstrap?.silo;
    if (!silo) return;
    // Taken off the list, never deleted. This screen shows whenever the key
    // file is missing, and that is also what a silo full of files looks like
    // after a sync client or an antivirus took that one file away. Deleting
    // the folder here erased such a silo on the strength of a sentence
    // saying it was empty.
    const confirmed = await askConfirm(
      t("app.discard_unenrolled_title"),
      t("app.discard_unenrolled", { name: silo.name, path: silo.path }),
      { confirmLabel: t("app.discard_unenrolled_button"), danger: true },
    );
    if (!confirmed) return;
    begin("silo");
    try {
      await invoke("silo_forget", { id: silo.id, deleteFiles: false });
      forgetLasting(silo.id);
      forgetSiloStorage(silo.id);
      setMeta(null);
      unlockedRef.current = false;
      await refreshSilos();
      await refreshBootstrap();
      resetExplorer();
    } catch (e) {
      toasts.error(e);
    } finally {
      end("silo");
    }
  };

  /**
   * Auto-lock, once per open silo. Each carries its own timeout, which
   * only works if the clock measures time since *that silo* was used
   * rather than since the window saw a mouse: otherwise a silo sitting
   * open behind the one being worked in never reaches its limit. Rust
   * keeps the elapsed time, and this side contributes the one thing it
   * cannot see, that someone is reading the screen.
   *
   * Runs for the whole life of the app, not only while a silo is on screen.
   * Stepping back to the picker does not lock anything, deliberately, so
   * "no silo focused" is precisely the state in which one or more are
   * sitting open with nobody watching them. Tied to `meta`, the sweep was
   * torn down at that exact moment and the silos it was there to close
   * stayed open until the app quit. Nothing here needs a silo of its own:
   * `silo_idle_status` answers about every open one, and `silo_touch` is a
   * no-op when there is nothing in focus.
   */
  useEffect(() => {
    // Throttled: the point is to say "still here", and saying it on every
    // mouse move would be thousands of calls to communicate one bit.
    let lastTouch = 0;
    const touch = () => {
      const now = Date.now();
      // With the countdown up, at once: that use is what it asks for.
      const warned = lockSoonRef.current !== null;
      if (!warned && now - lastTouch < 10_000) return;
      lastTouch = now;
      if (warned) setLockSoon(null);
      void invoke("silo_touch").catch(() => {});
    };
    window.addEventListener("mousemove", touch);
    window.addEventListener("keydown", touch);
    window.addEventListener("click", touch);

    const sweep = async () => {
      let idle: SiloIdleStatus[];
      try {
        idle = await invoke<SiloIdleStatus[]>("silo_idle_status");
      } catch {
        return;
      }
      const focused = focusedSiloRef.current;
      const mine = focused ? idle.find((silo) => silo.id === focused) : undefined;
      const left = mine
        ? secondsToLock(mine.idle_seconds, mine.auto_lock_minutes, autoLockMinutes)
        : null;
      setLockSoon(
        left !== null && left > 0 && left <= 60 && !document.hidden
          ? { deadline: Date.now() + left * 1000 }
          : null,
      );
      let lockedAny = false;
      for (const silo of silosToLock(idle, autoLockMinutes)) {
        try {
          await invoke("vault_lock", { id: silo.id });
        } catch {
          continue;
        }
        forgetLasting(silo.id);
        lockedAny = true;
        // Only the silo on screen changes what is on screen; the others
        // lock quietly, which is what "in the background" means.
        if (silo.id === focusedSiloRef.current) {
          resetExplorer();
          await refreshBootstrap();
        }
      }
      // The picker marks which silos open without a key, and one that just
      // locked itself while the user was looking at that list would go on
      // claiming it does.
      if (lockedAny && !focusedSiloRef.current) {
        await refreshSilos();
      }
    };
    // Every five seconds, so the last minute's countdown starts on time and
    // a silo locks within seconds of its limit. The call reads a timer.
    const interval = window.setInterval(() => void sweep(), 5_000);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("mousemove", touch);
      window.removeEventListener("keydown", touch);
      window.removeEventListener("click", touch);
    };
  }, [autoLockMinutes, refreshBootstrap, resetExplorer, refreshSilos]);

  const navigateTo = useCallback(
    async (folderId: string, mode: NavMode = "push") => {
      const epoch = sessionEpoch.current;
      const folder = await invoke<FolderEntry>("vault_get_folder", { folderId });
      const list = await invoke<VaultEntry[]>("vault_list_folder", { folderId });
      if (epoch !== sessionEpoch.current) return;
      setCurrentFolder(folder);
      setEntries(list);
      clearSelection();
      if (mode === "push") {
        const base = navHistory.slice(0, navIndex + 1);
        const next = base[base.length - 1] === folderId ? base : [...base, folderId];
        setNavHistory(next);
        setNavIndex(next.length - 1);
      } else if (mode === "replace") {
        setNavHistory([folderId]);
        setNavIndex(0);
      }
    },
    [navHistory, navIndex, clearSelection],
  );

  const refreshCurrentFolderRef = useRef<(() => Promise<void>) | null>(null);
  /// Read by the "vault-changed" listener, which is registered once and so
  /// always needs the current closure.
  const refreshPasswordsRef = useRef<(() => Promise<void>) | null>(null);
  /// Decides when the credential store may be re-read. The rule, and the
  /// reasoning behind it, live in `passwordRefresh` next to its tests.
  const passwordGate = useRef(new PasswordRefreshGate());

  const refreshCurrentFolder = useCallback(async () => {
    if (!currentFolder) return;
    const epoch = sessionEpoch.current;
    const asked = currentFolder.id;
    const list = await invoke<VaultEntry[]>("vault_list_folder", {
      folderId: asked,
    });
    if (epoch !== sessionEpoch.current) return;
    // A slow listing that lands after another folder was opened showed the
    // first folder's contents under the second one's name.
    if (shownFolderId.current !== asked) return;
    setEntries(list);
    // The badges belong to these rows, so they are read with them rather
    // than on a timer that would leave a new file unlabelled for seconds.
    try {
      const status = await invoke<BlobStatus>("vault_blob_status");
      if (epoch === sessionEpoch.current) setBlobStatus(status);
    } catch {
      /* Locked or mid-teardown; the existing labels stay until the next read. */
    }
  }, [currentFolder]);

  // Kept in a ref so the "vault-changed" listener, which is registered once,
  // always calls the closure holding the folder currently on screen.
  useEffect(() => {
    refreshCurrentFolderRef.current = refreshCurrentFolder;
  }, [refreshCurrentFolder]);
  /// The folder on screen now, for a listing that comes back late.
  const shownFolderId = useRef<string | null>(null);
  useEffect(() => {
    shownFolderId.current = currentFolder?.id ?? null;
  }, [currentFolder]);

  const goBack = useCallback(async () => {
    if (navIndex <= 0) return;
    const nextIndex = navIndex - 1;
    const folderId = navHistory[nextIndex];
    if (!folderId) return;
    setNavIndex(nextIndex);
    begin("navigate");
    try {
      await navigateTo(folderId, "index");
    } catch (e) {
      toasts.error(e);
    } finally {
      end("navigate");
    }
  }, [begin, end, navHistory, navIndex, navigateTo, toasts]);

  const goForward = useCallback(async () => {
    if (navIndex >= navHistory.length - 1) return;
    const nextIndex = navIndex + 1;
    const folderId = navHistory[nextIndex];
    if (!folderId) return;
    setNavIndex(nextIndex);
    begin("navigate");
    try {
      await navigateTo(folderId, "index");
    } catch (e) {
      toasts.error(e);
    } finally {
      end("navigate");
    }
  }, [begin, end, navHistory, navIndex, navigateTo, toasts]);

  const goUp = useCallback(async () => {
    if (!currentFolder?.parent_id) return;
    begin("navigate");
    try {
      await navigateTo(currentFolder.parent_id, "push");
    } catch (e) {
      toasts.error(e);
    } finally {
      end("navigate");
    }
  }, [begin, end, currentFolder, navigateTo, toasts]);

  const jumpToPath = useCallback(
    async (path: string) => {
      begin("navigate");
      try {
        const folder = await invoke<FolderEntry>("vault_folder_by_path", { path });
        await navigateTo(folder.id, "push");
      } catch (e) {
        toasts.error(e);
      } finally {
        end("navigate");
      }
    },
    [begin, end, navigateTo, toasts],
  );

  const openFolder = useCallback(
    async (folder: Extract<VaultEntry, { kind: "folder" }>) => {
      begin("navigate");
      try {
        await navigateTo(folder.id, "push");
      } catch (e) {
        toasts.error(e);
      } finally {
        end("navigate");
      }
    },
    [begin, end, navigateTo, toasts],
  );

  /// Indexes are into `visible`, the order on screen. They used to be into
  /// the unsorted list, so with the view sorted a shift-click selected a
  /// different set from the one between the two clicks, and Delete then
  /// acted on files the user never picked.
  const handleSelectClick = useCallback(
    (entry: VaultEntry, e: MouseEvent, visible: VaultEntry[]) => {
      const idx = visible.findIndex((x) => x.id === entry.id);
      if (e.shiftKey && anchorIndex !== null && idx >= 0 && anchorIndex < visible.length) {
        const [a, b] = anchorIndex < idx ? [anchorIndex, idx] : [idx, anchorIndex];
        const next = new Set<string>();
        for (let i = a; i <= b; i++) next.add(visible[i]!.id);
        setSelectedIds(next);
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(entry.id)) next.delete(entry.id);
          else next.add(entry.id);
          return next;
        });
        setAnchorIndex(idx >= 0 ? idx : null);
        return;
      }
      setSelectedIds(new Set([entry.id]));
      setAnchorIndex(idx >= 0 ? idx : null);
    },
    [anchorIndex],
  );

  const handleCreateFolder = async () => {
    if (!currentFolder || !newFolderName.trim()) return;
    begin("entry");
    try {
      await invoke("vault_create_folder", {
        parentId: currentFolder.id,
        name: newFolderName.trim(),
      });
      setNewFolderName("");
      await refreshCurrentFolder();
      toasts.success(t("app.folder_created"));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  /// A large file's bytes while it is encrypted, on the progress line: one
  /// file of several gigabytes otherwise sat on "1 of 1" for minutes.
  const listenImportBytes = (show: (text: string) => void) =>
    listen<{ name: string; done: number; total: number }>("import-bytes", ({ payload }) =>
      show(
        t("app.progress_encrypting_bytes", {
          name: payload.name,
          done: formatBytes(payload.done),
          total: formatBytes(payload.total),
        }),
      ),
    );

  const handleAddFiles = async () => {
    if (!claimImport()) return;
    try {
      await addFilesClaimed();
    } finally {
      importClaimRef.current = false;
    }
  };

  const addFilesClaimed = async () => {
    if (!currentFolder) return;
    const picked = await open({ multiple: true });
    if (!picked) return;
    const chosen = Array.isArray(picked) ? picked : [picked];
    if (chosen.length === 0) return;
    if (!(await roomFor(chosen))) return;

    const folderId = currentFolder.id;
    const paths = await askImportClashes(folderId, chosen);
    if (!paths || paths.length === 0) return;
    // Each file is its own call: pinned, so a silo switch part way does not
    // send the rest of them elsewhere.
    const siloId = focusedSiloRef.current;
    const concurrency = uploadConcurrency();
    const total = paths.length;
    const counters = { imported: 0, failed: 0 };
    const failed: string[] = [];

    const refreshProgress = () => {
      setUploadProgress(
        t("app.progress_encrypting", { done: counters.imported + counters.failed, total }),
      );
    };

    // Files should appear as they land, but not at the cost of a folder
    // listing and a blob-status walk per file: with four workers in the
    // pool that was eight round trips through the sessions lock for every
    // file imported, and a folder of a thousand made the window crawl.
    // Throttled to something a person reads as "immediately".
    let lastListing = 0;
    const showLanded = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastListing < 700) return;
      lastListing = now;
      await refreshCurrentFolder();
    };

    uploadCancelRef.current = false;
    // Stop now also reaches inside a large file, through this flag, so one
    // left set by an earlier stop would end this import before it starts.
    await invoke("reset_import_cancel").catch(() => {});
    setUploadCancelable(true);
    setUploadCancelling(false);
    begin("transfer");
    refreshProgress();
    // One file at a time is the case that sat still: its bytes are shown.
    const unlistenBytes = total === 1 ? await listenImportBytes(setUploadProgress) : () => {};
    try {
      await mapPool(
        paths,
        concurrency,
        async (sourcePath) => {
        const name = sourcePath.replace(/^.*[/\\]/, "");
        try {
          // A name the folder holds replaces that file: asked above.
          await invoke<FileEntry>("vault_import_file", { folderId, sourcePath, siloId });
          counters.imported += 1;
          await showLanded();
          refreshProgress();
        } catch (e) {
          // Stopped part way through: not a failure, and not added.
          if (uploadCancelRef.current && String(e) === "cancelled") return;
          counters.failed += 1;
          failed.push(`${name}: ${formatAppError(e)}`);
          refreshProgress();
        }
        },
        () => uploadCancelRef.current,
      );

      await showLanded(true);
      const wasCancelled = uploadCancelRef.current && counters.imported + counters.failed < total;
      if (wasCancelled) {
        // toasts.info (not .error), .error runs the message through
        // formatAppError, which rewrites anything containing "cancelled"
        // into a FIDO-prompt message unrelated to this import.
        toasts.info(
          t("app.add_stopped", {
            added: counters.imported,
            skipped: total - counters.imported - counters.failed,
          }),
        );
      } else if (failed.length === 0) {
        toasts.success(t("app.added_files", { count: counters.imported }));
      } else {
        toasts.errorText(
          t("app.added_some_failed", {
            added: counters.imported,
            total,
            failures: failed.slice(0, 3).join("; ") + (failed.length > 3 ? "…" : ""),
          }),
        );
      }
    } finally {
      unlistenBytes();
      setUploadProgress(null);
      end("transfer");
      setUploadCancelable(false);
      setUploadCancelling(false);
    }
  };

  // Covers both cancellation mechanisms in play: the JS-side ref (checked by
  // mapPool for handleAddFiles's per-file loop) and the Rust-side flag
  // (checked between items by the folder-import/paste commands, which run
  // as one blocking invoke so a JS ref alone can't reach them). Only one of
  // the two is ever actually driving the current operation; the other is a
  // harmless no-op.
  const cancelUpload = () => {
    uploadCancelRef.current = true;
    setUploadCancelling(true);
    void invoke("cancel_import").catch((e) => {
      // Not swallowed silently: if this rejects (e.g. a stale build that
      // predates this command), the Rust-side flows would otherwise just
      // run to completion with no visible sign the click did nothing.
      console.error("cancel_import failed, Rust-side cancellation may not have registered:", e);
    });
  };

  const handleAddFolder = async () => {
    if (!currentFolder) return;
    const picked = await open({ directory: true, multiple: false });
    if (!picked) return;
    const sourcePath = typeof picked === "string" ? picked : picked[0];
    if (!sourcePath) return;
    // Measured by walking the tree, which is the only honest estimate for a
    // folder and still far cheaper than encrypting it to find out.
    if (!(await roomFor([sourcePath]))) return;

    await invoke("reset_import_cancel").catch(() => {});
    setUploadCancelable(true);
    setUploadCancelling(false);
    begin("transfer");
    setUploadProgress(t("app.progress_scanning_folder"));

    let skipped = 0;
    const unlistenBytes = await listenImportBytes(setUploadProgress);
    const unlisten = await listen<{
      phase: string;
      current: number;
      total: number;
      name: string;
      skipped?: number;
    }>("import-progress", (event) => {
      skipped = event.payload.skipped ?? skipped;
      const { phase, current, total, name } = event.payload;
      if (phase === "scanning") {
        setUploadProgress(
          total > 0
            ? t("app.progress_scanning_found", { count: total })
            : t("app.progress_scanning_folder"),
        );
      } else if (phase === "folders") {
        setUploadProgress(t("app.progress_creating_folders", { name }));
      } else if (phase === "encrypting") {
        setUploadProgress(
          total > 0
            ? t("app.progress_encrypting_name", { done: current, total, name })
            : t("app.progress_encrypting_one", { name }),
        );
      } else if (phase === "done") {
        setUploadProgress(
          total > 0
            ? t("app.progress_imported", { done: current, total })
            : t("app.progress_import_complete"),
        );
      }
    });

    try {
      await invoke("vault_import_folder", {
        folderId: currentFolder.id,
        sourcePath,
      });
      await refreshCurrentFolder();

      if (skipped > 0) {
        toasts.info(t("app.folder_imported_skipped", { count: skipped }));
      } else {
        toasts.success(t("app.folder_imported"));
      }
    } catch (e) {
      if (String(e) === "cancelled") {
        await refreshCurrentFolder();
        // toasts.info, not .error, see the comment on the equivalent
        // branch in handleAddFiles for why.
        toasts.info(t("app.folder_stopped"));
      } else {
        toasts.error(e);
      }
    } finally {
      unlisten();
      unlistenBytes();
      setUploadProgress(null);
      end("transfer");
      setUploadCancelable(false);
      setUploadCancelling(false);
    }
  };

  // Ctrl+V in the file explorer: paste whatever files/folders are on the OS
  // clipboard (e.g. copied with Ctrl+C in Windows Explorer). A no-op if the
  // clipboard doesn't hold any files, this must never fight with normal
  // Ctrl+V text-paste elsewhere in the app.
  const handlePasteFiles = async () => {
    const paths = await invoke<string[]>("clipboard_file_paths").catch(() => []);
    if (paths.length === 0) return;
    await importPaths(paths, "Pasted");
  };

  /// Asks the disk whether what is about to be imported fits, measured
  /// before the first byte is encrypted: an import that fills the disk
  /// leaves a half-written blob and no room to fix it. The number is a
  /// snapshot, so this warns and asks rather than refusing outright.
  /// `ask` is false where a dialog is already on screen, because stacked
  /// modals leave the one underneath still taking clicks. A refusal is
  /// still a refusal either way.
  const roomFor = async (paths: string[], ask = true): Promise<boolean> => {
    const platform = platformStrings(osOf(bootstrap));
    let report: SpaceReport;
    try {
      report = await invoke<SpaceReport>("vault_disk_space", { paths });
    } catch {
      // A disk that cannot be asked is not a disk that is full. Blocking an
      // import on a failed query would be the app inventing a problem.
      return true;
    }
    setDiskSpace(report);

    if (report.verdict === "insufficient") {
      const short = report.wanted_bytes - (report.available_bytes ?? 0);
      toasts.errorText(
        t("app.room_insufficient", {
          wanted: formatBytes(report.wanted_bytes),
          available: formatBytes(report.available_bytes ?? 0),
          short: formatBytes(short),
        }),
      );
      return false;
    }

    if (report.verdict === "tight") {
      if (!ask) {
        toasts.info(t("app.room_tight_info"));
        return true;
      }
      const ok = await askConfirm(
        t("app.room_tight_title"),
        t("app.room_tight", { free: formatBytes(report.headroom_bytes), os: platform.osName }),
        { confirmLabel: t("app.room_add_anyway") },
      );
      if (!ok) return false;
    }

    return true;
  };

  /// Shared by clipboard paste and window drop: the same set of OS paths,
  /// landing in the folder on screen, with the same progress and the same
  /// per-item failure reporting.
  const importPaths = async (paths: string[], verb: "Pasted" | "Added") => {
    if (!claimImport()) return;
    try {
      await importPathsClaimed(paths, verb);
    } finally {
      importClaimRef.current = false;
    }
  };

  const importPathsClaimed = async (dropped: string[], verb: "Pasted" | "Added") => {
    if (!currentFolder || dropped.length === 0) return;
    if (!(await roomFor(dropped))) return;

    const folderId = currentFolder.id;
    const paths = await askImportClashes(folderId, dropped);
    if (!paths || paths.length === 0) return;
    await invoke("reset_import_cancel").catch(() => {});
    setUploadCancelable(true);
    setUploadCancelling(false);
    begin("transfer");
    setUploadProgress(verb === "Pasted" ? t("app.progress_pasting") : t("app.progress_adding"));

    let skipped = 0;
    const unlistenBytes = await listenImportBytes(setUploadProgress);
    const unlisten = await listen<{
      phase: string;
      current: number;
      total: number;
      name: string;
      skipped?: number;
    }>("import-progress", (event) => {
      skipped = event.payload.skipped ?? skipped;
      const { phase, current, total, name } = event.payload;
      if (phase === "scanning") {
        setUploadProgress(
          total > 0
            ? t("app.progress_scanning_found", { count: total })
            : t("app.progress_scanning"),
        );
      } else if (phase === "folders") {
        setUploadProgress(t("app.progress_creating_folders", { name }));
      } else if (phase === "encrypting") {
        setUploadProgress(
          total > 0
            ? t("app.progress_encrypting_name", { done: current, total, name })
            : t("app.progress_encrypting_one", { name }),
        );
      } else if (phase === "done") {
        setUploadProgress(
          total > 0
            ? t("app.progress_imported", { done: current, total })
            : t("app.progress_import_complete"),
        );
      }
    });
    try {
      const result = await invoke<{
        imported_files: number;
        imported_folders: number;
        failed: string[];
      }>("vault_paste_paths", { folderId, paths });
      await refreshCurrentFolder();

      const totalImported = result.imported_files + result.imported_folders;
      if (result.failed.length > 0) {
        const failures =
          result.failed.slice(0, 3).map(plainError).join("; ") +
          (result.failed.length > 3 ? "…" : "");
        toasts.errorText(
          t(verb === "Pasted" ? "app.pasted_some_failed" : "app.added_items_some_failed", {
            count: totalImported,
            failures,
          }),
        );
      } else if (totalImported > 0) {
        toasts.success(
          t(verb === "Pasted" ? "app.pasted_items" : "app.added_items", { count: totalImported }),
        );
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      unlisten();
      unlistenBytes();
      setUploadProgress(null);
      end("transfer");
      setUploadCancelable(false);
      setUploadCancelling(false);
    }
  };

  /// `returnTo` is set when the dialog imported into another open silo. That
  /// choice moved the backend's focus, and nothing on screen followed it: the
  /// window kept showing one silo while every command reached the other, so a
  /// password saved from the screen landed in the wrong silo. Focus goes back
  /// once the import is over, whatever its outcome.
  const confirmShellUpload = async (
    folderId: string,
    returnTo: string | null,
    skip: string[],
  ) => {
    // The paths asked about: more that arrive meanwhile wait in the dialog.
    const asked = pendingShellUploadPaths;
    if (!asked) return;
    const batch = pathsToImport(asked, skip);
    if (batch.length === 0) {
      // Every item skipped: nothing to import, only the focus to put back.
      if (returnTo) {
        await invoke("silo_open", { id: returnTo }).catch(() => {});
        await refreshBootstrap();
      }
      setPendingShellUploadPaths((held) => withoutPaths(held, asked));
      return;
    }
    if (!(await roomFor(batch, false))) return;
    setShellUploadBusy(true);
    setShellUploadProgress(null);
    setShellUploadStopping(false);
    const unlistenBytes = await listenImportBytes(setShellUploadProgress);
    // Closed only once the silo on screen has focus again: closing lets the
    // held changes be read, and before that they would be the other silo's.
    let done = false;
    const unlisten = await listen<{ phase: string; current: number; total: number; name: string }>(
      "import-progress",
      ({ payload: { phase, current, total, name } }) => {
        if (phase === "scanning") {
          setShellUploadProgress(
            total > 0 ? t("app.progress_scanning_found", { count: total }) : t("app.progress_scanning"),
          );
        } else if (phase === "folders") {
          setShellUploadProgress(t("app.progress_creating_folders", { name }));
        } else if (phase === "encrypting") {
          setShellUploadProgress(
            total > 0
              ? t("app.progress_encrypting_name", { done: current, total, name })
              : t("app.progress_encrypting_one", { name }),
          );
        }
      },
    );
    try {
      // The same command paste and drop use, because the shell hands over
      // whatever was right-clicked and that is as often a folder as a file.
      // This used to import files only, so choosing a folder from the
      // context menu got as far as asking where to put it and then said
      // "not a file", after a security key touch.
      await invoke("reset_import_cancel").catch(() => {});
      const result = await invoke<{
        imported_files: number;
        imported_folders: number;
        failed: string[];
      }>("vault_paste_paths", {
        folderId,
        // The window asked about clashing names itself: no dialog over a
        // dialog. A name the folder holds replaces that file.
        paths: batch,
      });
      if (currentFolder?.id === folderId) {
        await refreshCurrentFolder();
      }
      done = true;

      const total = result.imported_files + result.imported_folders;
      if (total > 0) {
        toasts.success(t("app.added_items", { count: total }));
      }
      // Named rather than folded into a count: an item that did not arrive
      // is the one thing the user needs to know about. Only the first few,
      // because fifty of them are one problem, not fifty.
      if (result.failed.length > 0) {
        const named = result.failed.slice(0, 3).map(plainError).join(", ");
        toasts.errorText(
          result.failed.length > 3
            ? t("app.not_added_many", { count: result.failed.length, names: named })
            : named,
        );
      }
      if (total === 0 && result.failed.length === 0) {
        toasts.info(t("app.nothing_added"));
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      unlisten();
      unlistenBytes();
      if (returnTo) {
        await invoke("silo_open", { id: returnTo }).catch(() => {});
        await refreshBootstrap();
      }
      // Everything asked about, the skipped files included, or the window
      // would come back asking about those.
      if (done) setPendingShellUploadPaths((held) => withoutPaths(held, asked));
      setShellUploadBusy(false);
      setShellUploadProgress(null);
    }
  };

  const cancelShellUpload = () => {
    const count = pendingShellUploadPaths?.length ?? 0;
    setPendingShellUploadPaths(null);
    if (count > 0) {
      toasts.info(t("app.shell_upload_cancelled", { count }));
    }
  };

  const confirmShellDownload = async (selection: VaultEntry[]) => {
    if (!pendingShellDownloadTarget || selection.length === 0) return;
    const destDir = pendingShellDownloadTarget;

    // The same question the in-app save asks, for the same reason: this
    // writes into a folder the user was already standing in, so a name that
    // matches is more likely here than anywhere else.
    let replace: boolean;
    let skipFiles = new Set<string>();
    try {
      const fileClashes = await invoke<string[]>("export_clashes", {
        destDir,
        names: selection.filter((e) => e.kind === "file").map((e) => e.name),
      });
      const clashes = [...fileClashes];
      for (const entry of selection) {
        if (entry.kind !== "folder") continue;
        clashes.push(
          ...(await invoke<string[]>("vault_export_folder_clashes", {
            folderId: entry.id,
            destDir,
          })),
        );
      }
      const answer = await askOverwrite(clashes);
      if (!answer) {
        setPendingShellDownloadTarget(null);
        return;
      }
      replace = answer.replace;
      if (!replace) skipFiles = new Set(fileClashes);
    } catch (e) {
      toasts.error(e);
      setPendingShellDownloadTarget(null);
      return;
    }

    setShellDownloadBusy(true);
    // The card shows the rest, with a way to stop it.
    setPendingShellDownloadTarget(null);
    try {
      let count = 0;
      const failed: string[] = [];
      for (const entry of selection) {
        try {
          if (entry.kind === "folder") {
            count += await onCard(entry.id, entry.name, () =>
              invoke<number>("vault_export_folder", {
                folderId: entry.id,
                destDir,
                skipExisting: !replace,
              }),
            );
          } else {
            if (skipFiles.has(entry.name)) continue;
            const destPath = await join(destDir, entry.name);
            await onCard(entry.id, entry.name, () =>
              invoke("vault_export_file", { fileId: entry.id, destPath }),
            );
            count += 1;
          }
        } catch (e) {
          if (String(e) === OPEN_CANCELLED) break;
          failed.push(`${entry.name}: ${formatAppError(e)}`);
        }
      }
      setPendingShellDownloadTarget(null);
      if (failed.length > 0) {
        toasts.errorText(
          t("app.saved_some_failed", {
            count,
            failures: failed.slice(0, 3).join("; ") + (failed.length > 3 ? "…" : ""),
          }),
        );
      } else {
        toasts.success(t("app.saved_items", { count }));
      }
    } finally {
      setShellDownloadBusy(false);
    }
  };

  const cancelShellDownload = () => {
    setPendingShellDownloadTarget(null);
  };

  const selectedEntries = useMemo(
    () => entries.filter((e) => selectedIds.has(e.id)),
    [entries, selectedIds],
  );

  /**
   * Moves the selection to the trash, without asking first. Nothing is
   * destroyed: Restore puts it back. A dialog in front of a reversible
   * action buys no safety and trains the user to dismiss dialogs, which is
   * what makes the irreversible one less safe. Empty trash still asks.
   */
  const trashEntries_ = async (targets: VaultEntry[]) => {
    if (targets.length === 0) return;
    begin("entry");
    let trashed = 0;
    try {
      for (const entry of targets) {
        if (entry.kind === "folder") {
          await invoke("vault_trash_folder", { folderId: entry.id });
        } else {
          await invoke("vault_trash_file", { fileId: entry.id });
        }
        trashed += 1;
      }
      toasts.info(
        targets.length === 1
          ? t("app.trashed_one", { name: targets[0]!.name })
          : t("app.trashed_many", { count: targets.length }),
      );
    } catch (e) {
      toasts.error(e);
    } finally {
      // Also after a failure part way: what went to the trash before it
      // stayed listed and selected, as if nothing had happened.
      if (trashed > 0) {
        clearSelection();
        await refreshCurrentFolder().catch(() => undefined);
        await refreshTrash().catch(() => undefined);
      }
      end("entry");
    }
  };

  const handleTrash = async () => {
    if (!currentFolder) return;
    await trashEntries_(selectedEntries);
  };

  // Context-menu variant: acts on a single entry directly rather than the
  // current left-click selection, so right-clicking an unselected item
  // doesn't select it or pop the selection toolbar.
  const handleTrashEntry = async (entry: VaultEntry) => {
    await trashEntries_([entry]);
  };

  // Context-menu variant of startRename, same reasoning as handleTrashEntry.
  const startRenameEntry = (entry: VaultEntry) => {
    setRenamingId(entry.id);
    setRenameValue(entry.name);
  };

  const handleRestore = async (entry: VaultEntry) => {
    begin("entry");
    try {
      if (entry.kind === "folder") {
        await invoke("vault_restore_folder", { folderId: entry.id });
      } else {
        await invoke("vault_restore_file", { fileId: entry.id });
      }
      await refreshTrash();
      // It may land in the folder the explorer is showing.
      await refreshCurrentFolder().catch(() => {});
      toasts.success(t("app.restored_one", { name: entry.name }));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  /// Restoring several is one report, not one toast per item: a batch is
  /// what the user asked for, so a batch is what they should be told about.
  const handleRestoreMany = async (items: TrashItem[]) => {
    begin("entry");
    let failed = 0;
    try {
      for (const entry of items) {
        try {
          if (entry.kind === "folder") {
            await invoke("vault_restore_folder", { folderId: entry.id });
          } else {
            await invoke("vault_restore_file", { fileId: entry.id });
          }
        } catch {
          failed += 1;
        }
      }
      await refreshTrash();
      await refreshCurrentFolder().catch(() => {});
      const done = items.length - failed;
      if (failed > 0) {
        toasts.errorText(t("app.restored_some_failed", { done, total: items.length }));
      } else {
        toasts.success(t("app.restored_items", { count: done }));
      }
    } finally {
      end("entry");
    }
  };

  /// Permanent deletion of a selection rather than the whole trash. The
  /// confirmation names the count and says it cannot be undone, which is
  /// the only warning there is: nothing here goes to a second bin.
  const handleDeleteForever = async (items: TrashItem[]) => {
    if (items.length === 0) return;
    const what =
      items.length === 1
        ? t("trash.confirm_one", { name: items[0]!.name })
        : t("trash.confirm_count", { count: items.length });
    const folders = items.filter((e) => e.kind === "folder").length;
    const foldersNote = folders > 0 ? " " + t("trash.folders_note", { count: folders }) : "";
    const confirmed = await askConfirm(
      t("trash.confirm_title"),
      `${what}${foldersNote}${sync.configured ? retentionNote() : ""}${archiveNote(archiveTargets)}`,
      { confirmLabel: deleteForGoodLabel(), danger: true },
    );
    if (!confirmed) return;

    begin("entry");
    try {
      await invoke<number>("vault_purge_items", { ids: items.map((e) => e.id) });
      await refreshTrash();
      await refreshBlobStatus();
      toasts.success(t("trash.deleted", { count: items.length }));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  const handleEmptyTrash = async () => {
    // What the question lists: another device's trash arriving while it is
    // open is not deleted unseen.
    const shown = trashEntries.map((e) => e.id);
    if (shown.length === 0) return;
    const confirmed = await askConfirm(
      t("trash.empty_confirm_title"),
      `${t("trash.confirm_count", { count: shown.length })}${sync.configured ? retentionNote() : ""}${archiveNote(archiveTargets)}`,
      { confirmLabel: deleteForGoodLabel(), danger: true },
    );
    if (!confirmed) return;
    begin("entry");
    try {
      const removed = await invoke<number>("vault_empty_trash", { shown });
      await refreshTrash();
      // The badges in the sidebar count what is on this disk, and emptying
      // the trash is the largest single change to that figure there is.
      await refreshBlobStatus();
      toasts.success(t("trash.deleted", { count: removed }));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  const startRename = () => {
    if (selectedEntries.length !== 1) return;
    const entry = selectedEntries[0]!;
    setRenamingId(entry.id);
    setRenameValue(entry.name);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue("");
  };

  const commitRename = async () => {
    if (!renamingId) return;
    const entry = entries.find((e) => e.id === renamingId);
    const next = renameValue.trim();
    if (!entry || !next || next === entry.name) {
      cancelRename();
      return;
    }
    begin("entry");
    try {
      if (entry.kind === "folder") {
        await invoke("vault_rename_folder", { folderId: entry.id, newName: next });
      } else {
        await invoke("vault_rename_file", { fileId: entry.id, newName: next });
      }
      cancelRename();
      await refreshCurrentFolder();
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  /// Moves entries into another folder of this silo. A name the destination
  /// has already is asked about once for all of them: kept beside (core
  /// shows it as "name (2)") unless the box says to leave those where they
  /// are. Nothing is ever replaced.
  const moveEntries = async (moving: VaultEntry[], destination: MoveDestination) => {
    if (moving.length === 0) return;
    begin("entry");
    try {
      const folderId =
        destination.id ??
        (await invoke<FolderEntry>("vault_folder_by_path", { path: destination.path })).id;
      const items = moveItems(moving);
      const clashes = await invoke<string[]>("vault_move_clashes", { items, folderId });
      let skipClashes = false;
      if (clashes.length > 0) {
        const { ok, option } = await askConfirmWith(
          clashes.length === 1
            ? t("app.move_clash_title_one", { folder: destination.label, name: clashes[0]! })
            : t("app.move_clash_title_many", { folder: destination.label, count: clashes.length }),
          clashes.length === 1
            ? t("app.move_clash_one")
            : t("app.move_clash_many", {
                names: clashes.slice(0, 3).join(", ") + (clashes.length > 3 ? ", …" : ""),
              }),
          {
            confirmLabel: t("app.move_button"),
            option: {
              label:
                clashes.length === 1 ? t("app.move_leave_one") : t("app.move_leave_many"),
              hint: moving.length > clashes.length ? t("app.move_others_still_move") : undefined,
            },
          },
        );
        if (!ok) return;
        skipClashes = option;
      }
      const report = await invoke<MoveReport>("vault_move_entries", {
        items,
        folderId,
        skipClashes,
      });
      const summary = moveSummary(report, destination.label);
      if (summary.error) toasts.errorText(summary.text);
      else toasts.info(summary.text);
      setSelectedIds(new Set());
      await refreshCurrentFolder();
    } catch (e) {
      toasts.error(e);
    } finally {
      end("entry");
    }
  };

  // Writing a decrypted copy out to the computer. Never called a download:
  // the file has been on this machine all along, and the only thing that
  // changes here is that a plaintext copy leaves the silo.
  const handleSaveCopy = async (file: Extract<VaultEntry, { kind: "file" }>) => {
    const dest = await save({ defaultPath: file.name });
    if (!dest) return;
    begin("transfer");
    try {
      await onCard(file.id, file.name, () =>
        invoke("vault_export_file", { fileId: file.id, destPath: dest }),
      );
      toasts.success(t("app.saved_copy"));
    } catch (e) {
      if (String(e) !== OPEN_CANCELLED) toasts.error(e);
    } finally {
      end("transfer");
    }
  };

  /// Saving out shows on the card opening a file uses: a file only in
  /// backup storage downloads first, which for a large one takes minutes,
  /// and the card says how far it got and can stop it.
  const onCard = async <T,>(id: string, name: string, work: () => Promise<T>): Promise<T> => {
    setOpening({ fileId: id, name, phase: "preparing", done: 0, total: 0 });
    try {
      return await work();
    } finally {
      setOpening(null);
    }
  };

  const handleSaveCopies = async (files: Extract<VaultEntry, { kind: "file" }>[]) => {
    const destDir = await open({ directory: true, multiple: false });
    if (!destDir) return;
    const dest = typeof destDir === "string" ? destDir : destDir[0];
    if (!dest) return;

    let skip = new Set<string>();
    try {
      const clashes = await invoke<string[]>("export_clashes", {
        destDir: dest,
        names: files.map((f) => f.name),
      });
      const answer = await askOverwrite(clashes, files.length);
      if (!answer) return;
      if (!answer.replace) skip = new Set(clashes);
    } catch (e) {
      toasts.error(e);
      return;
    }

    begin("transfer");
    let saved = 0;
    let failure: unknown = null;
    try {
      for (const file of files) {
        if (skip.has(file.name)) continue;
        const destPath = await join(dest, file.name);
        try {
          await onCard(file.id, file.name, () =>
            invoke("vault_export_file", { fileId: file.id, destPath }),
          );
          saved++;
        } catch (e) {
          // Stopped from the card: the rest were not asked for either.
          if (String(e) === OPEN_CANCELLED) break;
          // The first failure ends the run. A silo that locked while the
          // destination picker was open fails every remaining file for the
          // same reason, and reporting it once is the whole of the news.
          failure = e;
          break;
        }
      }
      if (saved > 0) {
        toasts.success(t("app.saved_files", { count: saved }));
      } else if (!failure) {
        toasts.info(t("app.nothing_saved"));
      }
      if (failure) {
        toasts.error(failure);
      }
    } finally {
      end("transfer");
    }
  };

  const handleSaveFolder = async (folder: Extract<VaultEntry, { kind: "folder" }>) => {
    const destDir = await open({ directory: true, multiple: false });
    if (!destDir) return;
    const dest = typeof destDir === "string" ? destDir : destDir[0];
    if (!dest) return;

    let replace: boolean;
    try {
      const clashes = await invoke<string[]>("vault_export_folder_clashes", {
        folderId: folder.id,
        destDir: dest,
      });
      const answer = await askOverwrite(clashes);
      if (!answer) return;
      replace = answer.replace;
    } catch (e) {
      toasts.error(e);
      return;
    }

    begin("transfer");
    try {
      const count = await onCard(folder.id, folder.name, () =>
        invoke<number>("vault_export_folder", {
          folderId: folder.id,
          destDir: dest,
          skipExisting: !replace,
        }),
      );
      if (count === 0) {
        toasts.info(t("app.nothing_saved"));
      } else {
        toasts.success(t("app.saved_files", { count }));
      }
    } catch (e) {
      if (String(e) !== OPEN_CANCELLED) toasts.error(e);
    } finally {
      end("transfer");
    }
  };

  // Debounced, because every keystroke would otherwise be a query. 180ms is
  // below the threshold where typing feels laggy and well above the interval
  // between characters, so a normal word costs one query rather than five.
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runSearch = (query: string) => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    // Only the newest query in the silo on screen may answer. An older one
    // finishing late, or one from the silo just left, used to replace it.
    const seq = ++searchSeq.current;
    const epoch = sessionEpoch.current;
    const current = () => seq === searchSeq.current && epoch === sessionEpoch.current;
    if (!query.trim()) {
      setGlobalResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimer.current = setTimeout(() => {
      void invoke<SearchHit[]>("vault_search", { query })
        .then((hits) => {
          if (current()) setGlobalResults(hits);
        })
        .catch(() => {
          if (current()) setGlobalResults([]);
        })
        .finally(() => {
          if (current()) setSearching(false);
        });
    }, 180);
  };

  // Jumping to a hit ends the search: the user found what they wanted, and
  // leaving results on screen would hide the folder they just navigated to.
  const jumpToHit = async (hit: SearchHit) => {
    searchSeq.current += 1;
    setGlobalResults(null);
    setSearching(false);
    const folderId = hit.kind === "folder" ? hit.id : hit.folder_id;
    await navigateTo(folderId, "push");
    if (hit.kind === "file") setSelectedIds(new Set([hit.id]));
  };

  /// Starred files and folders, read from the index rather than derived from
  /// what happens to be on screen: a favourite in a folder nobody has opened
  /// this session still belongs in the list.
  const refreshFavorites = useCallback(async () => {
    const epoch = sessionEpoch.current;
    try {
      const hits = await invoke<SearchHit[]>("vault_list_favorites");
      if (epoch === sessionEpoch.current) setFavoriteHits(hits);
    } catch (e) {
      if (epoch === sessionEpoch.current) toasts.error(e);
    }
  }, [toasts]);

  /// Read from the operation log, so it is only as complete as the last
  /// sync: a device whose records have not arrived here yet is not in it.
  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await invoke<DeviceInfo[]>("vault_list_devices"));
    } catch {
      // Locked or mid-teardown. The page shows what it last read.
    }
  }, []);

  const renameDevice = useCallback(
    async (deviceId: string, label: string) => {
      begin("entry");
      try {
        await invoke("vault_set_device_label", { deviceId, label });
        await refreshDevices();
      } catch (e) {
        toasts.error(e);
      } finally {
        end("entry");
      }
    },
    [begin, end, refreshDevices, toasts],
  );

  const toggleFavorite = useCallback(
    async (entry: VaultEntry) => {
      begin("entry");
      try {
        await invoke("vault_set_favorite", {
          id: entry.id,
          kind: entry.kind,
          favorite: !entry.favorite,
        });
        await Promise.all([refreshCurrentFolder(), refreshFavorites()]);
      } catch (e) {
        toasts.error(e);
      } finally {
        end("entry");
      }
    },
    [begin, end, refreshCurrentFolder, refreshFavorites, toasts],
  );

  /**
   * Opening a file from the silo hands it to the system handler, exactly as
   * Explorer would. The difference is where it came from: a silo syncs, so a
   * file can arrive from another device, and someone double-clicking an item
   * in a list of their own documents is not thinking about what its extension
   * does. Asked rather than refused, because these are the user's own files.
   */
  const confirmRun = useCallback(
    (name: string) =>
      askConfirm(
        t("app.run_title"),
        t("app.run_message", { name }),
        { confirmLabel: t("app.run_button"), danger: true },
      ),
    [askConfirm],
  );

  const openFile = async (file: Extract<VaultEntry, { kind: "file" }>) => {
    if (runsOnOpen(file.name) && !(await confirmRun(file.name))) return;
    begin("transfer");
    // On screen from the click: fetching and decrypting a large file takes
    // seconds, which with nothing shown reads as a click that did nothing.
    setOpening({ fileId: file.id, name: file.name, phase: "preparing", done: 0, total: 0 });
    try {
      await invoke("vault_open_file", { fileId: file.id });
      // Once ever, on a computer whose disk is not encrypted: the copy just
      // opened sits on that disk while it is open.
      if (await shouldWarnDiskOnce()) toasts.push("info", t("app.disk_not_encrypted"), 0);
    } catch (e) {
      if (String(e) !== OPEN_CANCELLED) toasts.error(e);
    } finally {
      setOpening(null);
      end("transfer");
    }
  };

  /// Read on the same beat as the sync status, because the two describe one
  /// thing: the sync counters say what the log still owes, this says what
  /// the blobs still owe and what they cost on disk.
  /// Sets, so the explorer can ask about one file without scanning an array
  /// per row. Rebuilt only when the status itself changes.
  const localBlobIds = useMemo(
    () => new Set(blobStatus?.local ?? []),
    [blobStatus],
  );
  const absentBlobIds = useMemo(
    () => new Set(blobStatus?.absent ?? []),
    [blobStatus],
  );
  const unsyncedBlobIds = useMemo(
    () => new Set(blobStatus?.unsynced ?? []),
    [blobStatus],
  );

  const refreshBlobStatus = useCallback(async () => {
    try {
      setBlobStatus(await invoke<BlobStatus>("vault_blob_status"));
    } catch {
      setBlobStatus(null);
    }
  }, []);

  /// Downloads every piece of content the silo has and this disk does not.
  /// A sync pass moves the index, never the content, so a device that
  /// joined or recovered has the whole tree and none of the bytes: the
  /// right default on a laptop and the wrong one for someone who has just
  /// lost a machine, so it is offered rather than assumed. One blob at a
  /// time in a small pool, so stopping part way keeps what landed.
  const fetchAllContent = useCallback(async () => {
    const ids = blobStatus?.missing ?? [];
    const siloId = focusedSiloRef.current;
    if (ids.length === 0 || !siloId) return;
    // A ref, not the state above: two clicks inside one render frame both
    // read the same `contentFetch` and both started a pool. The counters
    // then interleaved and Stop cancelled both.
    if (contentFetchRunningRef.current) return;
    contentFetchRunningRef.current = true;

    contentFetchCancelRef.current = false;
    setContentFetch({ done: 0, total: ids.length });
    let failed = 0;
    try {
      await mapPool(
        ids,
        uploadConcurrency(),
        async (blobId) => {
          try {
            // The silo is named rather than looked up per call: this loop
            // runs for hundreds of blobs, and switching silos half way sent
            // the rest at the new silo's storage.
            await invoke("sync_fetch_blob", { siloId, blobId });
          } catch {
            // One unreachable object should not abandon the rest: the
            // missing ones are still missing next time, and this is a pass
            // that can simply be run again.
            failed += 1;
          }
          setContentFetch((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
        },
        () => contentFetchCancelRef.current,
      );

      if (contentFetchCancelRef.current) {
        toasts.info(t("app.fetch_stopped"));
      } else if (failed > 0) {
        toasts.errorText(
          t("app.fetch_some_failed", { done: ids.length - failed, total: ids.length }),
        );
      } else {
        toasts.success(t("app.fetch_done", { count: ids.length }));
      }
    } finally {
      contentFetchRunningRef.current = false;
      setContentFetch(null);
      await refreshBlobStatus();
    }
  }, [blobStatus, refreshBlobStatus, toasts]);

  const cancelFetchAllContent = useCallback(() => {
    contentFetchCancelRef.current = true;
  }, []);

  /// Whether the explorer's offer to download everything has been waved
  /// away for this silo. Per silo and remembered for a week, because the
  /// answer is about this machine's relationship with this silo, not this
  /// session. The Backup page carries the offer permanently either way.
  const contentOfferKey = meta ? contentOfferKeyFor(meta.vault_id) : null;
  const [contentOfferDismissed, setContentOfferDismissed] = useState(false);
  useEffect(() => {
    setContentOfferDismissed(contentOfferKey ? contentOfferWaved(contentOfferKey) : false);
  }, [contentOfferKey]);

  const dismissContentOffer = useCallback(() => {
    if (contentOfferKey) localStorage.setItem(contentOfferKey, String(Date.now()));
    setContentOfferDismissed(true);
  }, [contentOfferKey]);


  const refreshSync = useCallback(async () => {
    try {
      const status = await invoke<{
        configured: boolean;
        pending_ops: number;
        archive_targets: number;
      }>("sync_status");
      setSync((prev) => ({
        ...prev,
        configured: status.configured,
        pending: status.pending_ops,
      }));
      setArchiveTargets(status.archive_targets);
    } catch {
      setSync((prev) => ({ ...prev, configured: false }));
    }
    await refreshBlobStatus();
  }, [refreshBlobStatus]);
  refreshSyncRef.current = refreshSync;

  const syncNow = async () => {
    setSync((prev) => ({ ...prev, state: "syncing", lastError: null }));
    try {
      // The pass publishes its own report, and the listener above turns it
      // into the indicator: whether a pass went well is one judgement, and
      // duplicating it here is how the button and the background pass came
      // to disagree about the same event.
      const report = await invoke<SyncReport>("sync_now");
      // A stood-down pass sends no event, so the spinner stops here.
      if (report.skipped) {
        setSync((prev) => ({ ...prev, state: "ok" }));
        toasts.info(t("app.sync_already_running"));
        return;
      }
      if (report.needs_rebuild) return;
      await refreshSync();
      await refreshCurrentFolder();
    } catch (e) {
      setSync((prev) => ({ ...prev, state: "error", lastError: formatAppError(e) }));
      toasts.error(e);
    }
  };

  const refreshRecovery = useCallback(async () => {
    try {
      setRecovery(await invoke<RecoveryStatus>("recovery_status"));
    } catch {
      setRecovery({ enabled: false, created_at: null, required: false });
    }
  }, []);

  /// Through the clipboard that clears itself. Reported once the copy has
  /// happened, not before: taking the clipboard can wait on whoever holds
  /// it, and can fail.
  const copyRecoveryCode = async (code: string) => {
    try {
      await invoke("copy_secret_to_clipboard", { text: code });
      toasts.success(t("recovery.copied"));
    } catch (e) {
      toasts.errorText(t("recovery.not_copied", { error: formatAppError(e) }));
    }
  };

  const generateRecoveryCode = async () => {
    if (recovery.enabled) {
      const ok = await askConfirm(
        t("recovery.replace_confirm_title"),
        `${t("recovery.replace_confirm")}${neverDeleteKeyNote(archiveTargets, "code")}`,
        { confirmLabel: t("recovery.replace") },
      );
      if (!ok) return;
    }
    begin("keys");
    const epoch = sessionEpoch.current;
    const siloName = bootstrap?.silo?.name ?? null;
    try {
      const generated = await invoke<{ code: string; unchanged_targets: string[] }>(
        "recovery_generate",
      );
      // Locked or switched meanwhile. The old code already stopped working,
      // so this one is shown in its own window, named for its silo, rather
      // than under whichever silo is on screen now.
      if (epoch !== sessionEpoch.current) {
        setMintedCode({ code: generated.code, siloName });
        return;
      }
      setRecoveryCode(generated.code);
      await refreshRecovery();
      if (generated.unchanged_targets.length > 0) {
        // The new code works here and on anything that took the new
        // envelope. Where it did not land, the old code is still what opens
        // the silo, and someone about to throw away the old piece of paper
        // needs to hear that before they do.
        toasts.info(
          t("recovery.unchanged", { names: generated.unchanged_targets.join(", ") }),
        );
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  const disableRecovery = async () => {
    const ok = await askConfirm(
      t("recovery.off_confirm_title"),
      `${t("recovery.off_confirm")}${neverDeleteKeyNote(archiveTargets, "code")}`,
      { confirmLabel: t("recovery.off_confirm_button"), danger: true },
    );
    if (!ok) return;
    begin("keys");
    try {
      const withheld = await invoke<string[]>("recovery_disable");
      await refreshRecovery();
      if (withheld.length > 0) {
        // The envelope is gone from every copy the app deletes from, and
        // still readable on the ones it never deletes from. Someone turning
        // recovery off is doing it because a piece of paper is somewhere it
        // should not be, so this is the moment to be exact.
        toasts.info(t("recovery.off_withheld", { names: withheld.join(", ") }));
      } else {
        toasts.success(t("recovery.off_done"));
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  /// Carries an interrupted key change to the end. Forward only: once
  /// objects in storage have been re-sealed, going back is not possible.
  const resumeRotation = async (credential: string | null, password?: string) => {
    begin("keys");
    try {
      const outcome = await invoke<{
        resealed: number;
        recovery_code: string;
        unchanged_targets: string[];
      }>("vault_rotate_resume", {
        credential,
        password: password ?? null,
        dropPassword: password === undefined && credential !== null,
      });
      setRotationPending(false);

      // Finishing mints a new code, because the old one unwraps the key
      // that just stopped being current. Shown the same way a rotation
      // started here shows it, and the screen moves to where it is
      // displayed: a code shown once must not be shown on a page nobody is
      // looking at.
      setMintedCode({ code: outcome.recovery_code, siloName: bootstrap?.silo?.name ?? null });

      const parts = [t("rotate.done_resume")];
      if (outcome.unchanged_targets.length > 0) {
        parts.push(t("rotate.old_code_kept", { names: outcome.unchanged_targets.join(", ") }));
      }
      toasts.success(parts.join(" "));
    } catch (e) {
      toasts.error(e);
    } finally {
      // The last live line was the move to the new key, done now.
      setFidoProgress(null);
      end("keys");
    }
  };

  /// Changes the key the whole silo is encrypted under.
  ///
  /// Every key kept has to be touched, so this runs for as long as that takes
  /// and the live instruction names which one. Afterwards the silo locks: the
  /// open session holds the key that just stopped being current.
  const rotateVaultKey = async (keep: string[], password?: string) => {
    const ok = await askConfirm(
      t("rotate.confirm_title"),
      t("rotate.confirm"),
      { confirmLabel: t("rotate.title"), danger: true },
    );
    if (!ok) return;

    begin("keys");
    try {
      const outcome = await invoke<{
        resealed: number;
        retired: string[];
        recovery_code: string;
        unchanged_targets: string[];
      }>("vault_rotate_key", { keep, password: password ?? null });

      // Shown the way a freshly generated one is, because it is one: the old
      // code unwrapped the old key and stopped working just now. The screen
      // moves to where it is displayed, or a code shown once would be shown
      // on a page the user is not looking at.
      setMintedCode({ code: outcome.recovery_code, siloName: bootstrap?.silo?.name ?? null });
      setRotationPending(false);

      const parts = [t("rotate.done")];
      if (outcome.retired.length > 0) {
        parts.push(t("rotate.retired", { names: outcome.retired.join(", ") }));
      }
      if (outcome.unchanged_targets.length > 0) {
        // The one case where rotation does not finish the job, and it has to
        // be said: an append-only copy cannot be overwritten, so what is
        // already there stays readable with the old key.
        parts.push(t("rotate.archive_done", { names: outcome.unchanged_targets.join(", ") }));
      }
      toasts.success(parts.join(" "));
    } catch (e) {
      // A rotation that fails has usually already staged the new key and
      // moved some of storage onto it, so the screen has to switch to the
      // finish-it form. Leaving it on the start form is how someone begins a
      // second rotation over the objects the first one already converted,
      // which strands them under a key that no longer exists.
      await refreshRotationPending();
      setSettingsSection("advanced");
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  const addSecurityKey = async (authenticator: Authenticator, organisation = false) => {
    const platform = platformStrings(osOf(bootstrap));
    const label = newKeyLabel.trim();
    if (
      label &&
      securityKeys.some((k) => (k.label || "").toLowerCase() === label.toLowerCase())
    ) {
      const ok = await askConfirm(
        t("app.key_label_twice_title"),
        t("app.key_label_twice", { label }),
        { confirmLabel: t("app.room_add_anyway") },
      );
      if (!ok) return;
    }

    setKeyAddSuccess(null);
    setFidoProgress(
      authenticator === "this-device"
        ? t("app.key_add_progress_builtin", { os: platform.osName, name: platform.builtIn })
        : authenticator === "phone"
          ? t("app.key_add_progress_phone", { os: platform.osName })
          : t("app.key_add_progress_key", { os: platform.osName }),
    );
    begin("keys");
    try {
      const added = await invoke<SecurityKeyInfo>("fido_add_key", {
        label: label || null,
        authenticator,
        organisation,
      });
      setNewKeyLabel("");
      const keys = await invoke<SecurityKeyInfo[]>("fido_list_keys");
      setSecurityKeys(keys);
      const b = await invoke<Bootstrap>("app_bootstrap");
      setBootstrap(b);
      setKeyAddSuccess(t("app.key_added_detail", { name: securityKeyDisplayName(added, osOf(b)) }));
      toasts.success(
        authenticator === "this-device"
          ? t("app.key_added_builtin", { name: platform.builtIn })
          : authenticator === "phone"
            ? t("app.key_added_phone")
            : t("app.key_added_key"),
      );
    } catch (e) {
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  /// Renaming is local to this device until the next sync pass, which
  /// republishes the key envelopes with the label on them.
  const renameSecurityKey = async (credentialId: string, label: string) => {
    begin("keys");
    try {
      await invoke("fido_rename_key", { credentialId, label });
      setSecurityKeys(await invoke<SecurityKeyInfo[]>("fido_list_keys"));
      toasts.success(t("app.key_renamed"));
    } catch (e) {
      toasts.error(e);
    } finally {
      end("keys");
    }
  };

  const removeSecurityKey = async (credentialId: string) => {
    const ok = await askConfirm(
      t("app.key_remove_title"),
      `${t("app.key_remove")}${neverDeleteKeyNote(archiveTargets, "key")}`,
      { confirmLabel: t("app.forget_button"), danger: true },
    );
    if (!ok) return;
    begin("keys");
    try {
      const outcome = await invoke<{ published: boolean; withheld: string[] }>("fido_remove_key", {
        credentialId,
      });
      const keys = await invoke<SecurityKeyInfo[]>("fido_list_keys");
      setSecurityKeys(keys);
      const b = await invoke<Bootstrap>("app_bootstrap");
      setBootstrap(b);
      if (outcome.published && outcome.withheld.length > 0) {
        // Removed everywhere the app deletes from. On an append-only copy
        // the envelope stays, and it is what lets that key unlock the silo,
        // so calling this revocation would be false.
        toasts.info(t("app.key_removed_withheld", { names: outcome.withheld.join(", ") }));
      } else if (outcome.published) {
        toasts.success(t("app.key_removed"));
      } else {
        // Removed here, but the copy in the bucket is what lets that key open
        // the silo from another computer, and it is still there.
        toasts.info(t("app.key_removed_local"));
      }
    } catch (e) {
      toasts.error(e);
    } finally {
      setFidoProgress(null);
      end("keys");
    }
  };

  /// The last breach check, kept by the Health page until the silo locks.
  const breachCheck = useLastingValue<BreachState>(
    bootstrap?.silo?.id ?? "",
    BREACHES_KEY,
    BREACHES_IDLE,
  );

  /// The key ignored findings are kept under, from the silo, so what is in
  /// this computer's web storage names no entry. Fetched at each unlock;
  /// when the silo cannot give it, one for this session only, and what was
  /// ignored shows again until it can.
  const [healthKey, setHealthKey] = useState<string | null>(null);
  useEffect(() => {
    setHealthKey(null);
    if (!meta?.vault_id) return;
    let current = true;
    invoke<string>("health_ignore_key")
      .catch(() => crypto.randomUUID())
      .then((key) => {
        if (current) setHealthKey(key);
      });
    return () => {
      current = false;
    };
  }, [meta?.vault_id]);

  /// What is wrong with this silo, computed once for both the page and the
  /// count on its tab. Waits for everything it judges to have been read:
  /// analysing half-loaded state reports problems that are not there, and a
  /// badge that corrects itself a second later is worse than a late one.
  const healthFindings = useMemo(
    () =>
      passwordsLoaded && siloFactsLoaded && healthKey !== null
        ? analyseHealth(
            passwordEntries,
            {
              backupConfigured: sync.configured,
              backupFailing: sync.state === "error",
              backupError: sync.lastError ? formatAppError(sync.lastError) : null,
              lastTestedAt:
                Math.max(
                  lastDone(bootstrap?.silo?.id ?? "", "verified") ?? 0,
                  lastDone(bootstrap?.silo?.id ?? "", "restore-tested") ?? 0,
                ) || null,
              securityKeyCount: securityKeys.length,
              recoveryCodeSet: recovery.enabled,
              passwordSet: bootstrap?.password_set === true,
              freeBytes: diskSpace?.available_bytes ?? null,
              headroomBytes: diskSpace?.headroom_bytes ?? 0,
            },
            Date.now(),
            breachedEntries(breachCheck, passwordEntries),
          )
        : [],
    [
      breachCheck,
      passwordsLoaded,
      siloFactsLoaded,
      healthKey,
      passwordEntries,
      sync.configured,
      sync.state,
      sync.lastError,
      bootstrap?.silo?.id,
      securityKeys.length,
      recovery.enabled,
      bootstrap?.password_set,
      diskSpace?.available_bytes,
      diskSpace?.headroom_bytes,
    ],
  );

  /// Findings set aside with Ignore, per silo and on this computer only.
  const healthSiloId = bootstrap?.silo?.id ?? "";
  const [healthIgnored, setHealthIgnored] = useState<{ silo: string; set: Set<string> }>({
    silo: "",
    set: new Set(),
  });
  useEffect(() => {
    setHealthIgnored({ silo: healthSiloId, set: healthSiloId ? loadIgnored(healthSiloId) : new Set() });
  }, [healthSiloId]);
  const health = useMemo(
    () =>
      splitIgnored(
        healthFindings,
        healthIgnored.silo === healthSiloId ? healthIgnored.set : new Set<string>(),
        healthKey ?? "",
      ),
    [healthFindings, healthIgnored, healthSiloId, healthKey],
  );
  const setIgnored = (finding: HealthFinding, ignore: boolean) => {
    if (!healthSiloId || healthKey === null) return;
    const next = new Set(healthIgnored.silo === healthSiloId ? healthIgnored.set : []);
    if (ignore) next.add(fingerprint(finding, healthKey));
    else next.delete(fingerprint(finding, healthKey));
    // Drop what no longer matches a finding, so the list does not grow forever.
    const live = new Set(healthFindings.map((f) => fingerprint(f, healthKey)));
    for (const key of next) if (!live.has(key)) next.delete(key);
    saveIgnored(healthSiloId, next);
    setHealthIgnored({ silo: healthSiloId, set: next });
  };

  /// Only what asks to be acted on. The informational findings (duplicates,
  /// a login without a second factor) are worth a line on the page and not
  /// worth a number that never goes away; nor is what was ignored.
  const healthCount = useMemo(
    () => health.active.filter((f) => f.severity !== "info").length,
    [health],
  );

  /// The right-hand end of the status bar. Names what the current view is
  /// showing, which is what turns a lone sync label into a status bar.
  const statusSummary = useMemo(() => {
    // Written in the language on screen, which is why it is a dependency.
    const tl = (key: Key, params?: Record<string, number>) => translate(lang, key, params);
    if (view === "files") {
      if (!currentFolder) return undefined;
      const folders = entries.filter((e) => e.kind === "folder").length;
      const files = entries.length - folders;
      const parts: string[] = [];
      if (folders > 0) parts.push(tl("app.status_folders", { count: folders }));
      if (files > 0) parts.push(tl("app.status_files", { count: files }));
      if (parts.length === 0) parts.push(tl("app.status_empty_folder"));
      if (selectedIds.size > 0) parts.push(tl("app.status_selected", { count: selectedIds.size }));
      return parts.join(" · ");
    }
    if (view === "trash") {
      return tl("app.status_items", { count: trashEntries.length });
    }
    if (view === "passwords") {
      return tl("app.status_entries", { count: passwordEntries.length });
    }
    return undefined;
  }, [
    view,
    currentFolder,
    entries,
    selectedIds,
    trashEntries.length,
    passwordEntries.length,
    lang,
  ]);

  /// The silo-level facts Health judges: which keys can open it, and whether
  /// a recovery code exists. Both used to be read only on entering Settings,
  /// which meant the Health tab counted "no security key is enrolled" and
  /// "no recovery code" against every silo until the user went looking.
  useEffect(() => {
    setSiloFactsLoaded(false);
  }, [meta?.vault_id]);

  useEffect(() => {
    if (!meta || siloFactsLoaded) return;
    void (async () => {
      try {
        setSecurityKeys(await invoke<SecurityKeyInfo[]>("fido_list_keys"));
      } catch {
        setSecurityKeys([]);
      }
      await refreshRecovery();
      setSiloFactsLoaded(true);
    })();
  }, [meta, siloFactsLoaded, refreshRecovery]);

  /// Re-read on entering Health rather than polling: a key added on this
  /// device already refreshes the list, one added on another device would
  /// otherwise never show up here.
  useEffect(() => {
    if (view !== "health" || !meta) return;
    void invoke<SecurityKeyInfo[]>("fido_list_keys")
      .then(setSecurityKeys)
      .catch(() => {});
    void refreshRecovery();
    // Read here as well as at unlock: a disk fills up while the app is open,
    // usually because of something else entirely, and this page is where
    // someone comes to ask what is wrong.
    void refreshDiskSpace();
  }, [view, meta, refreshRecovery, refreshDiskSpace]);

  useEffect(() => {
    if (view !== "passwords") setFocusEntryId(null);
  }, [view]);

  /// Favourites are read on entering the view, and again after any starring,
  /// so a star set on another device shows up the next time the list is
  /// looked at rather than only after a restart.
  useEffect(() => {
    if (view !== "favorites" || !meta) return;
    void refreshFavorites();
  }, [view, meta, refreshFavorites]);

  const rootLabel = bootstrap?.silo?.name ?? t("app.crumb_silo");
  const crumbs = useMemo(
    () => (currentFolder ? breadcrumbSegments(currentFolder.path, rootLabel) : []),
    [currentFolder, rootLabel],
  );
  const canGoBack = navIndex > 0;
  const canGoForward = navIndex < navHistory.length - 1;
  const canGoUp = Boolean(currentFolder?.parent_id);
  const singleSelected =
    selectedEntries.length === 1 ? selectedEntries[0]! : null;

  useEffect(() => {
    if (!meta || view !== "files") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (explorerKeysBlocked(e)) return;
      if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) {
        e.preventDefault();
        void goUp();
        return;
      }
      if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        void goBack();
        return;
      }
      if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        void goForward();
        return;
      }
      if (e.key === "Enter" && singleSelected) {
        e.preventDefault();
        // The same double-click contract: a folder opens here, a file opens
        // in whatever the system uses for it.
        if (singleSelected.kind === "folder") void openFolder(singleSelected);
        else void openFile(singleSelected);
        return;
      }
      if (e.key === "Delete" && selectedEntries.length > 0) {
        e.preventDefault();
        void handleTrash();
        return;
      }
      if (e.key === "F2" && selectedEntries.length === 1) {
        e.preventDefault();
        startRename();
        return;
      }
      if (e.key === "F5") {
        e.preventDefault();
        void refreshCurrentFolder();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && !transferBusy) {
        e.preventDefault();
        void handlePasteFiles();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handlers stable enough for session
  }, [
    meta,
    view,
    goUp,
    goBack,
    goForward,
    openFolder,
    singleSelected,
    selectedEntries,
    refreshCurrentFolder,
    busy,
    handlePasteFiles,
  ]);

  // The background pass runs on its own every two minutes; this only picks
  // up what it did, plus any local edits queued since.
  useEffect(() => {
    if (!meta) return;
    void refreshSync();
    const timer = setInterval(() => void refreshSync(), 20_000);
    return () => clearInterval(timer);
  }, [meta, refreshSync]);

  // Someone came back to the window, or the network came back: copies
  // resting after a failure are tried now. Rust takes a focus once a minute,
  // and the network coming back every time.
  useEffect(() => {
    const ask = () => void invoke("sync_user_here", { network: false }).catch(() => {});
    const online = () => void invoke("sync_user_here", { network: true }).catch(() => {});
    const shown = () => {
      if (document.visibilityState === "visible") ask();
    };
    window.addEventListener("focus", ask);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("focus", ask);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", shown);
    };
  }, []);

  useEffect(() => {
    if (view === "activity" && meta) {
      void refreshDevices();
      return;
    }
    if (view !== "settings" || !meta) return;
    void invoke<SecurityKeyInfo[]>("fido_list_keys")
      .then(setSecurityKeys)
      .catch(() => setSecurityKeys([]));
    void refreshRecovery();
    void refreshDevices();
  }, [view, meta, refreshRecovery, refreshDevices]);

  /// Entries in memory belong to the silo they were read from, so opening
  /// another one drops them. Without this the panel loaded once per app
  /// launch: a second silo showed the first one's logins, and saving an
  /// edit would have written one silo's entry into another.
  useEffect(() => {
    setPasswordEntries([]);
    setPasswordCategories(null);
    setPasswordsLoaded(false);
  }, [meta?.vault_id]);

  /// Read once the silo is open rather than when Credentials is first
  /// visited. Three things depend on these rows now: the panel, Favourites,
  /// and the count on the Health tab, and a badge that only becomes correct
  /// after the user happens to open a page is worse than no badge.
  /// Reads the credential store into memory.
  ///
  /// Run at unlock and again whenever a sync pass applies anything. It used
  /// to run once per silo and never again, so the panel showed the store as
  /// it stood at unlock for as long as the app stayed open. Two
  /// consequences, both silent: copying a password changed on another
  /// device handed over the old one, and editing any field of such an entry
  /// wrote the whole stale copy back, undoing the other device's change
  /// with nothing on screen to say so.
  const refreshPasswords = useCallback(async () => {
    // A local write is in flight, so the store is mid-change and reading it
    // now would race the optimistic update the panel already made. The
    // writer settles this on its way out.
    if (!passwordGate.current.requestRefresh()) return;
    const epoch = sessionEpoch.current;
    const token = passwordGate.current.startRead();
    try {
      const json = await invoke<string>("vault_read_passwords");
      // Read before a lock or a switch and answered after it: dropped, or
      // the locked silo's passwords would be back in memory.
      if (epoch !== sessionEpoch.current) return;
      // A write began while this read ran: its answer may be from before.
      const verdict = passwordGate.current.finishRead(token);
      if (verdict === "later") return;
      if (verdict === "again") {
        void refreshPasswordsRef.current?.();
        return;
      }
      // The store holds one reserved row alongside the logins: the category
      // list. Partitioned here so the panel's entry list never sees it.
      const rows = JSON.parse(json) as unknown[];
      const meta_row = rows.find(isCategoriesRow);
      setPasswordCategories(meta_row ? meta_row.categories : null);
      const fresh = (rows.filter((r) => !isCategoriesRow(r)) as PasswordEntry[]).map(
        withBaseFields,
      );
      setPasswordEntries((held) => keepRevealed(fresh, held));
      setPasswordsLoaded(true);
    } catch (e) {
      if (epoch !== sessionEpoch.current) return;
      // Never quietly: a store that refuses to open looks exactly like an
      // empty one, and for a password manager those are opposite answers.
      toasts.error(e);
      setPasswordEntries([]);
      setPasswordCategories(null);
      setPasswordsLoaded(true);
    }
  }, [toasts]);

  useEffect(() => {
    refreshPasswordsRef.current = refreshPasswords;
  }, [refreshPasswords]);

  useEffect(() => {
    if (!meta || passwordsLoaded) return;
    void refreshPasswords();
  }, [meta, passwordsLoaded, refreshPasswords]);

  /// Runs a credential write while the refresh above stands aside, then
  /// settles any refresh that was asked for meanwhile.
  ///
  /// The panel updates its list optimistically and the store is written
  /// after, so a reload landing between the two would show the old row and
  /// read as the edit having been lost.
  const withPasswordWrite = useCallback(async (write: () => Promise<unknown>) => {
    passwordGate.current.beginWrite();
    try {
      await write();
    } finally {
      if (passwordGate.current.endWrite()) {
        void refreshPasswordsRef.current?.();
      }
    }
  }, []);

  /// The whole list as one row, unlike entries, which save one at a time.
  /// The list is small and edited rarely, and per-name rows would leave
  /// no place to record an order.
  const savePasswordCategories = useCallback(
    async (categories: PasswordCategory[]) => {
      let before: PasswordCategory[] | null = null;
      setPasswordCategories((prev) => {
        before = prev;
        return categories;
      });
      begin("entries");
      try {
        await withPasswordWrite(() =>
          invoke("vault_upsert_password", {
            id: CATEGORIES_ROW_ID,
            json: JSON.stringify({
              id: CATEGORIES_ROW_ID,
              type: "meta:categories",
              categories,
            }),
          }),
        );
      } catch (e) {
        // Taken back, like a failed entry save.
        setPasswordCategories(before);
        toasts.error(e);
      } finally {
        end("entries");
      }
    },
    [begin, end, toasts, withPasswordWrite],
  );

  /// A move or a star: only what changed goes, applied by the backend to
  /// the entry as stored. The whole copy this window holds may be older
  /// than one another device saved since, or held without its secrets.
  const arrangePasswordEntry = useCallback(
    async (previous: PasswordEntry, edited: PasswordEntry): Promise<boolean> => {
      const changes = arrangedChanges(previous, edited);
      if (changes.category === undefined && changes.favorite === undefined) return true;
      setPasswordEntries((prev) => prev.map((x) => (x.id === edited.id ? { ...x, ...changes } : x)));
      begin("entries");
      try {
        await withPasswordWrite(() =>
          invoke("vault_arrange_password", {
            id: edited.id,
            category: changes.category ?? null,
            favorite: changes.favorite ?? null,
          }),
        );
        return true;
      } catch (e) {
        setPasswordEntries((prev) => prev.map((x) => (x.id === edited.id ? previous : x)));
        toasts.error(e);
        return false;
      } finally {
        end("entries");
      }
    },
    [begin, end, toasts, withPasswordWrite],
  );

  /// Protected entries a key touch let through, whole, in place of the
  /// copies read without their secrets.
  const holdRevealed = useCallback((whole: PasswordEntry[]) => {
    const byId = new Map(whole.map((e) => [e.id, e]));
    setPasswordEntries((prev) => prev.map((e) => byId.get(e.id) ?? e));
  }, []);

  /// One entry at a time, because that is what the user changed: rewriting
  /// the whole store meant two devices could not both add a login offline,
  /// the later writer replacing the other's work wholesale. Silent on
  /// success, or a toast per edit trains the user to ignore toasts.
  /// Resolves to whether the entry was stored. Shown at once and taken back
  /// on failure: a save that failed used to stay on screen as if it had
  /// worked, and the editor then deleted the content of any attachment it
  /// had removed.
  const savePasswordEntry = useCallback(
    async (edited: PasswordEntry, change?: EntryChange, whole?: PasswordEntry): Promise<boolean> => {
      // Every save from this window goes through here, so this is where a
      // changed entry keeps its previous version. Read from the ref: the
      // state update below has not run yet when the entry is sent. `whole`
      // is a protected entry the caller just read with the key, which the
      // list still holds without its secrets.
      const previous = whole ?? passwordEntriesRef.current.find((e) => e.id === edited.id);
      if (change === "arranged" && previous) return arrangePasswordEntry(previous, edited);
      // A copy read without its secrets is no version to keep.
      const entry = withHistory(
        previous?.withheld ? undefined : previous,
        edited,
        loadHistoryPolicy(),
      );
      let before: PasswordEntry | undefined;
      setPasswordEntries((prev) => {
        const idx = prev.findIndex((e) => e.id === entry.id);
        before = idx < 0 ? undefined : prev[idx];
        if (idx < 0) return [...prev, entry];
        const next = [...prev];
        next[idx] = entry;
        return next;
      });
      begin("entries");
      try {
        // A protected entry edited past its key check asks for the key
        // again here, rather than losing the edit.
        await withPasswordWrite(() =>
          savedWithKey(
            () =>
              invoke("vault_upsert_password", {
                id: entry.id,
                json: JSON.stringify(entry),
                change: change ?? (previous ? "edited" : "created"),
              }),
            () => invoke("fido_reverify", { purpose: "change", entries: [entry.id] }),
          ),
        );
        return true;
      } catch (e) {
        setPasswordEntries((prev) =>
          before
            ? prev.map((x) => (x.id === entry.id ? before! : x))
            : prev.filter((x) => x.id !== entry.id),
        );
        toasts.error(e);
        return false;
      } finally {
        end("entries");
      }
    },
    [arrangePasswordEntry, begin, end, toasts, withPasswordWrite],
  );

  const deletePasswordEntry = useCallback(
    async (entry: PasswordEntry) => {
      // The attachments stay: the entry waits in the password trash for 30
      // days, and the sweep clears their content once nothing refers to it.
      const id = entry.id;
      const removed = passwordEntries.find((e) => e.id === id) ?? entry;
      setPasswordEntries((prev) => prev.filter((e) => e.id !== id));
      begin("entries");
      try {
        await withPasswordWrite(() =>
          invoke("vault_delete_password", { id, label: removed?.service ?? null }),
        );
      } catch (e) {
        // Put back: a delete that failed used to leave the entry gone from
        // the screen while it was still in the silo.
        if (removed) {
          setPasswordEntries((prev) => (prev.some((x) => x.id === id) ? prev : [...prev, removed]));
        }
        toasts.error(e);
      } finally {
        end("entries");
      }
    },
    [begin, end, passwordEntries, toasts, withPasswordWrite],
  );

  /// Puts an entry back from the password trash, then reads the list again
  /// so it shows as stored. Errors go back to the trash dialog.
  const restorePasswordEntry = useCallback(
    async (entry: TrashedEntry) => {
      await invoke("vault_restore_password", { id: entry.id, label: entry.service || null });
      await refreshPasswordsRef.current?.();
      toasts.info(t("pw.trash_restored", { name: entry.service || t("pw.trash_unnamed") }));
    },
    [toasts],
  );

  /// Import writes many entries; each is its own operation, so a failure
  /// part way through leaves the ones already stored rather than nothing.
  /// One entry refused (too large, say) no longer stops the rest; the ones
  /// stored are returned, so the notice counts what actually landed.
  const importPasswordEntries = useCallback(
    async (entries: PasswordEntry[], source: string): Promise<PasswordEntry[]> => {
      begin("entries");
      let stored = 0;
      const landed: PasswordEntry[] = [];
      let failed = 0;
      let firstError: unknown = null;
      setPasswordImport({ done: 0, total: entries.length });
      try {
        await withPasswordWrite(async () => {
          for (const entry of entries) {
            try {
              await invoke("vault_upsert_password", {
                id: entry.id,
                json: JSON.stringify(entry),
                change: "imported",
              });
            } catch (e) {
              failed += 1;
              firstError ??= e;
              continue;
            }
            stored += 1;
            landed.push(entry);
            setPasswordImport({ done: stored, total: entries.length });
            // Upsert on the store side, so the list has to be an upsert too.
            // Appending blindly put two rows under one id, which React then
            // rendered with a duplicate key.
            setPasswordEntries((prev) => {
              const idx = prev.findIndex((e) => e.id === entry.id);
              if (idx < 0) return [...prev, entry];
              const next = [...prev];
              next[idx] = entry;
              return next;
            });
          }
        });
      } catch (e) {
        toasts.error(e);
      } finally {
        setPasswordImport(null);
        end("entries");
        // Once for the whole import, with what actually landed.
        if (stored > 0) {
          void invoke("audit_note", {
            note: "passwords_imported",
            count: stored,
            format: source,
          }).catch(() => undefined);
        }
      }
      if (failed > 0) {
        toasts.error(
          t("pw.import_some_failed", {
            failed,
            total: entries.length,
            reason: formatAppError(firstError),
          }),
        );
      }
      return landed;
    },
    [begin, end, toasts, withPasswordWrite],
  );

  // With the toasts because every screen shows them: a key's PIN can be
  // asked at unlock, at enrolment and anywhere a key is touched.
  const toastHost = (
    <>
      <ToastHost toasts={toastList} onDismiss={toasts.dismiss}>
        {opening && (
          <OpenProgress
            opening={opening}
            onCancel={() =>
              void invoke("vault_open_cancel", { fileId: opening.fileId }).catch(() => {})
            }
          />
        )}
      </ToastHost>
      <SecurityKeyPinDialog />
    </>
  );
  // Rendered alongside the confirmation host, so it reaches whichever screen
  // the user is on when a background pass discovers it.
  // Only above the silo it is about. A prompt raised for one silo and
  // answered after switching used to rebuild the one on screen.
  const rebuildSiloId = bootstrap?.silo?.id;
  const rebuildHost = rebuildSiloId !== undefined && needsRebuild.has(rebuildSiloId) && (
    <ConfirmDialog
      title={t("app.out_of_step_title")}
      message={t("app.out_of_step")}
      confirmLabel={t("app.out_of_step_button")}
      cancelLabel={t("app.not_now")}
      busy={rebuilding}
      progress={rebuildProgress}
      onConfirm={() => void rebuildFromSnapshot()}
      onCancel={() => dropRebuild(rebuildSiloId)}
    />
  );
  const rejoinHost = rebuildSiloId !== undefined && needsRejoin.has(rebuildSiloId) && (
    <RejoinDialog
      siloName={bootstrap?.silo?.name ?? ""}
      busy={rejoining}
      onRejoin={(code) => void rejoinHere(code)}
      onCancel={() => dropRejoin(rebuildSiloId)}
    />
  );
  const mintedCodeHost = mintedCode && (
    <RecoveryCodeDialog
      code={mintedCode.code}
      siloName={mintedCode.siloName}
      onDone={() => setMintedCode(null)}
    />
  );
  const confirmHost = confirmDialog && (
    <ConfirmDialog
      title={confirmDialog.title}
      message={confirmDialog.message}
      confirmLabel={confirmDialog.confirmLabel}
      danger={confirmDialog.danger}
      option={confirmDialog.option}
      onConfirm={(option) => {
        confirmDialog.resolve({ ok: true, option });
        setConfirmDialog(null);
      }}
      onCancel={() => {
        confirmDialog.resolve({ ok: false, option: false });
        setConfirmDialog(null);
      }}
    />
  );
  // Beside every confirmation host, as they are: a lock while it is open
  // must not strand the import waiting on it.
  const importClashHost = importClash && (
    <ImportClashDialog
      names={importClash.names}
      onDone={(skip) => {
        importClash.resolve(skip);
        setImportClash(null);
      }}
      onCancel={() => {
        importClash.resolve(null);
        setImportClash(null);
      }}
    />
  );

  if (!bootstrap) {
    return (
      <AuthShell title="SilentSilo">
        {toastHost}
        {confirmHost}
        {importClashHost}
        {mintedCodeHost}
        {rebuildHost}
        {rejoinHost}
        <p className="hint auth-loading" role="status">
          <span className="spinner" aria-hidden /> {t("app.starting")}
        </p>
      </AuthShell>
    );
  }

  // A key or an unlock password: either is a way in.
  const hasWayIn = bootstrap.fido_enrolled || bootstrap.password_set === true;
  const unlocked = bootstrap.provisioned && !bootstrap.locked && meta !== null && hasWayIn;
  // Locked with neither, but with a recovery code: the code opens it, and
  // the enrolment screen would be a dead end there.
  // A locked silo nothing on this computer opens but its recovery code goes
  // to the code; one its device secret still opens goes to enrolment.
  const needsEnrollment =
    bootstrap.provisioned &&
    !hasWayIn &&
    !(bootstrap.locked && bootstrap.recovery_set === true && bootstrap.device_secret !== true);

  /// The screens before a silo is unlocked offer the app's settings, in a
  /// panel over them: the screen underneath stays as it was.
  const updateCard =
    pendingUpdate &&
    backgroundUpdate &&
    !isPostponed(updatePostponed, backgroundUpdate.version, Date.now()) ? (
      <UpdateCard
        version={backgroundUpdate.version}
        onPostpone={() => postponeUpdate(backgroundUpdate.version)}
      />
    ) : null;
  const beforeUnlock = (screen: ReactNode) => (
    <AppSettingsContext.Provider value={openAppSettings}>
      <UpdateCardContext.Provider value={updateCard}>
        {screen}
        {appSettingsOpen && (
          <AppSettingsDrawer
            os={osOf(bootstrap)}
            initial={pendingUpdate ? "updates" : "general"}
            backgroundUpdate={backgroundUpdate}
            autoUpdateEnabled={autoUpdateEnabled}
            onAutoUpdateEnabled={setAutoUpdateEnabled}
            defaultAutoLockMinutes={autoLockMinutes}
            onDefaultAutoLockMinutes={setAutoLockMinutes}
            onClose={() => setAppSettingsOpen(false)}
          />
        )}
      </UpdateCardContext.Provider>
    </AppSettingsContext.Provider>
  );

  // No silo open: the picker, or the flow for setting one up from backup
  // storage. Held back until the list has actually loaded, so the picker
  // doesn't flash "create your first silo" at someone who has three.
  if (!bootstrap.silo) {
    if (!silosLoaded) return null;
    return beforeUnlock(
      <>
        {toastHost}
        {confirmHost}
        {importClashHost}
        {mintedCodeHost}
        {rebuildHost}
        {rejoinHost}
        {joining ? (
          <JoinView
            busy={busy("silo")}
            onBack={() => setJoining(false)}
            onJoined={joinSilo}
          />
        ) : (
          <SiloPickerView
            silos={silos}
            busy={busy("silo")}
            onOpen={(id) => void openSilo(id)}
            onCreate={(name, location) => void createSilo(name, location)}
            onJoin={() => setJoining(true)}
            onAdded={() => void refreshSilos()}
            onForget={(silo) => void forgetSilo(silo)}
          />
        )}
      </>,
    );
  }

  if (needsEnrollment) {
    return beforeUnlock(
      <>
        {toastHost}
        {confirmHost}
        {importClashHost}
        {mintedCodeHost}
        {rebuildHost}
        {rejoinHost}
        <EnrollView
          bootstrap={bootstrap}
          busy={busy("keys", "silo")}
          fidoProgress={fidoProgress}
          onRetry={() => void retryFidoDetection()}
          onEnroll={(authenticator, organisation) =>
            void enrollPrimaryKey(authenticator, organisation)
          }
          onSetPassword={(password, confirmedWeak) => setFirstPassword(password, confirmedWeak)}
          onDiscard={() => void discardUnenrolledSilo()}
          onBack={() => void closeSilo()}
        />
      </>,
    );
  }

  if (!unlocked) {
    return beforeUnlock(
      <>
        {toastHost}
        {confirmHost}
        {importClashHost}
        {mintedCodeHost}
        {rebuildHost}
        {rejoinHost}
        <UnlockView
          bootstrap={bootstrap}
          busy={busy("silo", "keys")}
          fidoProgress={fidoProgress}
          onRetry={() => void retryFidoDetection()}
          onUnlock={() => void unlockSilo()}
          onUnlockWithRecovery={(code) => void unlockSilo(code)}
          onUnlockWithPassword={(password) => void unlockSilo(undefined, password)}
          onSwitchSilo={() => void closeSilo()}
          rebuilding={repairWithCode === bootstrap.silo.id}
          onCancelRebuild={() => setRepairWithCode(null)}
        />
      </>,
    );
  }

  if (firstRun) {
    return (
      <>
        {toastHost}
        {confirmHost}
        {importClashHost}
        <PasswordConfirmDialog builtIn={platformStrings(osOf(bootstrap)).builtIn} />
        <FirstRunView
          codeRequired={bootstrap.password_set === true}
          siloId={bootstrap.silo.id}
          siloName={bootstrap.silo.name}
          busy={busy("keys")}
          progress={fidoProgress}
          onCreateCode={async () => {
            begin("keys");
            try {
              const made = await invoke<{ code: string }>("recovery_generate");
              await refreshRecovery();
              return made.code;
            } catch (e) {
              toasts.error(e);
              return null;
            } finally {
              setFidoProgress(null);
              end("keys");
            }
          }}
          onCopyCode={(code) => void copyRecoveryCode(code)}
          onFinish={(next) => {
            setFirstRun(false);
            if (next === "backup") {
              setSettingsSection("backup");
              setView("settings");
            }
          }}
        />
      </>
    );
  }

  return (
    // Work a view started survives leaving it, per silo: see lib/lasting.
    <LastingScope.Provider value={bootstrap.silo?.id ?? ""}>
      {toastHost}
      {confirmHost}
      {importClashHost}
      {mintedCodeHost}
      {rebuildHost}
      {rejoinHost}
      <PasswordConfirmDialog builtIn={platformStrings(osOf(bootstrap)).builtIn} />
      {lockSoon && bootstrap.silo && (
        <LockSoonBar name={bootstrap.silo.name} deadline={lockSoon.deadline} />
      )}
      {dropActive && (
        <div className="drop-overlay" aria-hidden>
          <div className="drop-overlay-card">
            <IconFilePlus size={32} />
            <strong>
              {currentFolder
                ? t("app.drop_to_add", { name: currentFolder.name })
                : t("app.drop_to_add_here")}
            </strong>
            <span className="hint">{t("app.drop_hint")}</span>
          </div>
        </div>
      )}
      {/* One at a time. Both queues can be non-empty at once (a send and a
          save requested from Explorer before the silo was unlocked), and
          mounting both stacked one modal on top of the other, with the one
          underneath still reacting to clicks. The save dialog waits. */}
      {pendingShellUploadPaths ? (
        <ShellUploadDialog
          os={osOf(bootstrap)}
          paths={pendingShellUploadPaths}
          busy={shellUploadBusy}
          progress={shellUploadProgress}
          stopping={shellUploadStopping}
          onStop={() => {
            setShellUploadStopping(true);
            void invoke("cancel_import").catch(() => {});
          }}
          onConfirm={(folderId, returnTo, skip) =>
            void confirmShellUpload(folderId, returnTo, skip)
          }
          onCancel={cancelShellUpload}
        />
      ) : (
        pendingShellDownloadTarget && (
          <ShellDownloadDialog
            targetDir={pendingShellDownloadTarget}
            busy={shellDownloadBusy}
            onConfirm={(selection) => void confirmShellDownload(selection)}
            onCancel={cancelShellDownload}
          />
        )
      )}
      {/* Last, so a fill the browser asks for sits above anything else open. */}
      <BrowserFillDialog os={osOf(bootstrap)} />
      <AutoTypeDialog os={osOf(bootstrap)} entries={passwordEntries} />
      <BrowserSaveDialog entries={passwordEntries} onSave={savePasswordEntry} />
      <SshSignDialog os={osOf(bootstrap)} />
      <AppShell
        view={view}
        onView={(next) => {
          void (async () => {
            if (!(await leaveEditor(next))) return;
            if (next === "settings" && pendingUpdate && view !== "settings") {
              setSettingsSection("updates");
            }
            setView(next);
          })();
        }}
        updateAvailable={pendingUpdate}
        onLock={() => void lockSilo()}
        lockAfterMinutes={siloAutoLockMinutes ?? autoLockMinutes}
        storage={
          blobStatus
            ? {
                localBytes: blobStatus.usage.local_bytes,
                unsyncedBytes: blobStatus.usage.unsynced_bytes,
              }
            : null
        }
        tasks={backgroundTasks()}
        onOpenTask={(place: TaskPlace) => {
          void (async () => {
            if (!(await leaveEditor("section" in place ? "settings" : place.view))) return;
            if ("section" in place) {
              setSettingsSection(place.section as SettingsSectionId);
              setView("settings");
            } else {
              setView(place.view);
            }
          })();
        }}
        trashCount={trashEntries.length}
        healthCount={healthCount}
        healthUrgent={health.active.some((f) => f.severity === "high")}
        sync={syncProgress ? { ...sync, progress: syncProgress } : sync}
        onSyncNow={() => void syncNow()}
        onOpenBackup={() => {
          void (async () => {
            if (!(await leaveEditor("settings"))) return;
            setSettingsSection("backup");
            setView("settings");
          })();
        }}
        statusSummary={statusSummary}
        siloName={bootstrap.silo.name}
        onSwitchSilo={() => void closeSilo()}
        title={
          // Every view names itself through its own rail or toolbar, so a
          // page title above one only spends the vertical space it is
          // trying to use.
          undefined
        }
        theme={theme}
        onToggleTheme={() => themeControl?.toggle()}
      >
        {/* A device that joined or recovered holds the whole file tree and
            none of the content, and each file downloads when it is first
            opened. That suits a laptop and does not suit someone who has
            just replaced a machine, so the offer is made once, here, where
            they are looking at the files it is about. A full copy fills
            itself, so it is not offered there; "Not now" lasts a week. */}
        {view === "files" && meta && sync.configured && (blobStatus?.missing.length ?? 0) > 0 &&
          ((!contentOfferDismissed && !fullCopy) || contentFetch) && (
          <div className="content-offer" role="status">
            <div className="content-offer-text">
              <strong>
                {t("app.offer_missing", { count: blobStatus!.missing.length })}
              </strong>
              <p>
                {contentFetch
                  ? t("app.offer_downloading", {
                      done: contentFetch.done,
                      total: contentFetch.total,
                    })
                  : t("app.offer_hint", {
                      count: blobStatus!.missing.length,
                      size: formatBytes(blobStatus!.missing_bytes),
                    })}
              </p>
            </div>
            <div className="content-offer-actions">
              {contentFetch ? (
                <button type="button" className="btn-secondary" onClick={cancelFetchAllContent}>
                  {t("app.offer_stop")}
                </button>
              ) : (
                <>
                  <button
                    className="btn-primary"
                    type="button"
                    onClick={() => void fetchAllContent()}
                  >
                    {t("app.offer_download")}
                  </button>
                  <button type="button" className="btn-secondary" onClick={dismissContentOffer}>
                    {t("app.not_now")}
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {view === "files" && meta && (
          <FilesExplorer
            notify={toasts}
            currentFolder={currentFolder}
            entries={entries}
            crumbs={crumbs}
            selectedIds={selectedIds}
            busy={busy("transfer", "entry")}
            navigating={busy("navigate")}
            progress={uploadProgress}
            onCancelProgress={uploadCancelable ? cancelUpload : undefined}
            progressCancelling={uploadCancelling}
            newFolderName={newFolderName}
            onNewFolderName={setNewFolderName}
            renamingId={renamingId}
            renameValue={renameValue}
            onRenameValue={setRenameValue}
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            canGoUp={canGoUp}
            onBack={() => void goBack()}
            onForward={() => void goForward()}
            onUp={() => void goUp()}
            onJumpPath={(p) => void jumpToPath(p)}
            onRefresh={() => void refreshCurrentFolder()}
            onAddFiles={() => void handleAddFiles()}
            onAddFolder={() => void handleAddFolder()}
            onCreateFolder={() => void handleCreateFolder()}
            onSelectClick={handleSelectClick}
            onSelectIds={(ids) => {
              setSelectedIds(ids);
              setAnchorIndex(null);
            }}
            onOpenFolder={(f) => void openFolder(f)}
            onOpenFile={(file) => void openFile(file)}
            globalResults={globalResults}
            searching={searching}
            onSearch={runSearch}
            onJumpToHit={(hit) => void jumpToHit(hit)}
            onSaveCopy={(f) => void handleSaveCopy(f)}
            onSaveCopies={(files) => void handleSaveCopies(files)}
            onSaveFolder={(f) => void handleSaveFolder(f)}
            onRenameEntry={startRenameEntry}
            onTrashEntry={(entry) => void handleTrashEntry(entry)}
            onToggleFavorite={(entry) => void toggleFavorite(entry)}
            onMoveEntries={(moving, destination) => void moveEntries(moving, destination)}
            onStartRename={startRename}
            onCommitRename={() => void commitRename()}
            onCancelRename={cancelRename}
            onTrash={() => void handleTrash()}
            onClearSelection={clearSelection}
            syncConfigured={sync.configured}
            localBlobIds={localBlobIds}
            absentBlobIds={absentBlobIds}
            unsyncedBlobIds={unsyncedBlobIds}
            syncProgress={syncProgress}
          />
        )}

        {view === "passwords" && meta && (
          <PasswordsPanel
            os={osOf(bootstrap)}
            fidoProgress={view === "passwords" ? fidoProgress : null}
            backedUp={sync.configured}
            archiveTargets={archiveTargets}
            entries={passwordEntries}
            storedCategories={passwordCategories}
            busy={busy("entries")}
            focusEntryId={focusEntryId}
            onSaveEntry={savePasswordEntry}
            onDeleteEntry={(entry) => void deletePasswordEntry(entry)}
            onRevealed={holdRevealed}
            onImportEntries={importPasswordEntries}
            onSaveCategories={(categories) => void savePasswordCategories(categories)}
            onConfirmRun={confirmRun}
            onRestoreEntry={restorePasswordEntry}
          />
        )}

        {view === "favorites" && meta && (
          <FavoritesPanel
            hits={favoriteHits}
            credentials={passwordEntries.filter((e) => e.favorite)}
            busy={busy("entry", "entries", "navigate")}
            onOpenHit={(hit) => {
              setView("files");
              void jumpToHit(hit);
            }}
            onOpenCredential={(id) => {
              setFocusEntryId(id);
              setView("passwords");
            }}
            onUnstarHit={(hit) =>
              void toggleFavorite(
                hit.kind === "folder"
                  ? { ...hit, kind: "folder" }
                  : { ...hit, kind: "file" },
              )
            }
            onUnstarCredential={(entry) =>
              void savePasswordEntry({ ...entry, favorite: false }, "arranged")
            }
          />
        )}

        {view === "health" && meta && (
          <HealthPanel
            findings={health.active}
            ignored={health.ignored}
            onIgnore={(finding) => setIgnored(finding, true)}
            onShowAgain={(finding) => setIgnored(finding, false)}
            entries={passwordEntries}
            onOpenEntry={(id) => {
              setFocusEntryId(id);
              setView("passwords");
            }}
            onOpenFix={(fix) => {
              if (fix === "verify") showBackupCheck();
              setSettingsSection(fix === "verify" ? "backup" : fix);
              setView("settings");
            }}
          />
        )}

        {view === "activity" && meta && (
          <ActivityView
            status={auditLog}
            devices={devices}
            onOpenSettings={() => {
              setSettingsSection("devices");
              setView("settings");
            }}
          />
        )}

        {view === "trash" && meta && (
          <TrashPanel
            entries={trashEntries}
            busy={busy("entry")}
            onRestore={(entry) => void handleRestore(entry)}
            onRestoreMany={(items) => void handleRestoreMany(items)}
            onDeleteForever={(items) => void handleDeleteForever(items)}
            onEmptyTrash={() => void handleEmptyTrash()}
          />
        )}

        {view === "settings" && (
          <SettingsPanel
            os={osOf(bootstrap)}
            auditLog={auditLog}
            onAuditChanged={setAuditLog}
            onOpenActivity={() => setView("activity")}
            section={settingsSection}
            onSection={setSettingsSection}
            backupPanel={
              <BackupPanel
                busy={busy("transfer", "silo")}
                lastSyncAt={sync.lastSyncAt}
                syncError={
                  sync.state === "error" ? (sync.lastError ?? t("app.unknown_error")) : null
                }
                onTestBackup={showBackupCheck}
                lastTestedAt={
                  Math.max(
                    lastDone(bootstrap.silo.id, "verified") ?? 0,
                    lastDone(bootstrap.silo.id, "restore-tested") ?? 0,
                  ) || null
                }
                onActivity={() => void refreshSync()}
                fullCopy={fullCopy}
                onFullCopy={(on) => void setFullCopyEnabled(on)}
                missingCount={blobStatus?.missing.length ?? 0}
                absentCount={blobStatus?.absent.length ?? 0}
                missingBytes={blobStatus?.missing_bytes ?? 0}
                unsyncedCount={blobStatus?.usage.unsynced_count ?? 0}
                unsyncedBytes={blobStatus?.usage.unsynced_bytes ?? 0}
                localBytes={blobStatus?.usage.local_bytes ?? 0}
                contentFetch={contentFetch}
                onFetchAllContent={() => void fetchAllContent()}
                onCancelFetchContent={cancelFetchAllContent}
                check={
                  <VerifyPanel part="check" busy={busy("transfer", "silo")} siloId={bootstrap.silo.id} />
                }
                copies={
                  <CopiesPanel
                    busy={busy("transfer", "silo")}
                    os={osOf(bootstrap)}
                    siloName={bootstrap.silo.name}
                    fullCopy={fullCopy}
                    onActivity={() => void refreshSync()}
                  />
                }
              />
            }
            restoreTestPanel={
              sync.configured ? (
                <VerifyPanel part="restore" busy={busy("transfer", "silo")} siloId={bootstrap.silo.id} />
              ) : null
            }
            busy={busy("keys", "silo")}
            autoUpdateEnabled={autoUpdateEnabled}
            onAutoUpdateEnabled={setAutoUpdateEnabled}
            backgroundUpdate={backgroundUpdate}
            securityKeys={securityKeys}
            newKeyLabel={newKeyLabel}
            onNewKeyLabel={(v) => {
              setNewKeyLabel(v);
              setKeyAddSuccess(null);
            }}
            fidoProgress={view === "settings" ? fidoProgress : null}
            keyAddSuccess={keyAddSuccess}
            onAddKey={(authenticator, organisation) =>
              void addSecurityKey(authenticator, organisation)
            }
            platformAvailable={bootstrap.platform_authenticator}
            phoneAvailable={bootstrap.phone_available === true}
            enrolledKinds={
              bootstrap.platform_enrolled && bootstrap.portable_enrolled
                ? "both"
                : bootstrap.platform_enrolled
                  ? "builtin"
                  : "portable"
            }
            silo={bootstrap.silo}
            onRenameSilo={(name) => void renameSilo(name)}
            onForgetSilo={() => void forgetSilo()}
            onSwitchSilo={() => void closeSilo()}
            recovery={recovery}
            recoveryCode={recoveryCode}
            onGenerateRecovery={() => void generateRecoveryCode()}
            onDisableRecovery={() => void disableRecovery()}
            onCopyRecoveryCode={() => {
              if (recoveryCode) void copyRecoveryCode(recoveryCode);
            }}
            onDismissRecoveryCode={() => setRecoveryCode(null)}
            onRemoveKey={(id) => void removeSecurityKey(id)}
            onRotateKey={(keep, password) => void rotateVaultKey(keep, password)}
            rotationPending={rotationPending}
            onResumeRotation={(credential, password) => void resumeRotation(credential, password)}
            passwordSet={bootstrap.password_set === true}
            onPasswordChanged={() => {
              void refreshBootstrap();
              // Whether the code may be turned off depends on the password.
              void refreshRecovery();
            }}
            onRenameKey={(id, label) => void renameSecurityKey(id, label)}
            devices={devices}
            onRenameDevice={(deviceId, label) => void renameDevice(deviceId, label)}
            autoLockMinutes={autoLockMinutes}
            onAutoLockMinutes={setAutoLockMinutes}
            sync={sync}
            archiveTargets={archiveTargets}
            fullCopy={fullCopy}
            siloAutoLockMinutes={siloAutoLockMinutes}
            onSiloAutoLockMinutes={(minutes) => void setSiloAutoLock(minutes)}
          />
        )}
      </AppShell>
    </LastingScope.Provider>
  );
}
