import { useEffect, useState } from "react";
import { platformStrings, type Os } from "../lib/platformStrings";
import { invoke } from "@tauri-apps/api/core";
import { FilePlus2, Folder, ChevronUp } from "lucide-react";
import type { Bootstrap, FolderEntry, Silo, VaultEntry } from "../lib/types";
import { formatAppError } from "../lib/errors";
import { useModal } from "../hooks/useModal";
import { t, useLocale } from "../i18n";
import { ClashChooser } from "./ClashChooser";

type Props = {
  /** Names the file manager the items came from. */
  os: Os;
  paths: string[];
  busy: boolean;
  /** What the import is doing while `busy`. */
  progress?: string | null;
  /** Stops a running import between items. */
  onStop?: () => void;
  stopping?: boolean;
  /** `returnTo` is the silo to focus again once the import is done, when the
   *  user picked a different one here. */
  /** `skip`: names the folder already holds that the user chose to leave
   * out. Every other clashing file replaces its namesake, which keeps what
   * it held as an earlier version. */
  onConfirm: (folderId: string, returnTo: string | null, skip: string[]) => void;
  onCancel: () => void;
};

/** Silo folders as normally rendered, `folder` VaultEntry variant only. */
type Subfolder = Extract<VaultEntry, { kind: "folder" }>;

export function ShellUploadDialog(props: Props) {
  useLocale();
  const { os, paths, busy, progress, onStop, stopping = false, onConfirm, onCancel } = props;
  const platform = platformStrings(os);
  const [folder, setFolder] = useState<FolderEntry | null>(null);
  const [subfolders, setSubfolders] = useState<Subfolder[]>([]);
  const [loading, setLoading] = useState(true);
  /// Only the unlocked ones. A locked silo is a destination that would stop
  /// to ask for a key halfway through a drop from Explorer, which is not a
  /// choice worth offering here.
  const [openSilos, setOpenSilos] = useState<Silo[]>([]);
  const [siloId, setSiloId] = useState<string | null>(null);
  /// A folder listing that failed leaves nothing to browse. Without this the
  /// dialog sat on "Loading…" for good, with Cancel as the only way out.
  const [error, setError] = useState<string | null>(null);
  /// The silo that was in focus before this dialog opened. Choosing a
  /// different destination here focuses that silo, the folder listing and
  /// the import that follows both act on whichever silo is focused, so
  /// backing out has to put the app back where it was rather than leaving
  /// the user in a silo they never asked to switch to.
  const [siloOnOpen, setSiloOnOpen] = useState<string | null>(null);
  /// The second step: names the chosen folder already has. Asked here rather
  /// than in a dialog over this one.
  const [clashes, setClashes] = useState<string[] | null>(null);
  const [checking, setChecking] = useState(false);

  /// Lands in Inbox, falling back to the root if it isn't there.
  const loadInbox = async () => {
    try {
      const root = await invoke<FolderEntry>("vault_root_folder");
      const rootList = await invoke<VaultEntry[]>("vault_list_folder", { folderId: root.id });
      const inbox = rootList.find((e) => e.kind === "folder" && e.name === "Inbox");
      await loadFolder(inbox?.id ?? root.id);
    } catch (e) {
      setError(formatAppError(e));
      setLoading(false);
    }
  };

  const loadFolder = async (folderId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [f, list] = await Promise.all([
        invoke<FolderEntry>("vault_get_folder", { folderId }),
        invoke<VaultEntry[]>("vault_list_folder", { folderId }),
      ]);
      setFolder(f);
      setSubfolders(list.filter((e): e is Subfolder => e.kind === "folder"));
    } catch (e) {
      setError(formatAppError(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void (async () => {
      // Lands in Inbox by default, falling back to the root if it isn't there.
      const silos = await invoke<Silo[]>("silo_open_list").catch(() => [] as Silo[]);
      setOpenSilos(silos);
      // The silo already in focus, not the first alphabetically: the folder
      // list below is the focused silo's, so anything else would show one
      // silo's name over another silo's folders.
      const current = await invoke<Bootstrap>("app_bootstrap").catch(() => null);
      setSiloId(current?.silo?.id ?? silos[0]?.id ?? null);
      setSiloOnOpen(current?.silo?.id ?? null);
      await loadInbox();
    })();
    // Runs once on mount. loadInbox is redefined every render, so listing it
    // would reload the folder list in a loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /// Cancelling undoes the focus change a silo switch made, so dismissing
  /// this dialog leaves the app exactly as it found it.
  const handleCancel = () => {
    void (async () => {
      // Awaited: closing lets the window read what changed meanwhile, which
      // must be the silo on screen's.
      if (siloOnOpen && siloId && siloOnOpen !== siloId) {
        await invoke("silo_open", { id: siloOnOpen }).catch(() => {});
      }
      onCancel();
    })();
  };

  /// Switching silo means focusing it, so the folder list below, and the
  /// import that follows, act on the one the user just named.
  const chooseSilo = async (id: string) => {
    setLoading(true);
    setSiloId(id);
    try {
      await invoke("silo_open", { id });
    } catch (e) {
      setError(formatAppError(e));
      setLoading(false);
      return;
    }
    await loadInbox();
  };

  const returnTo = siloOnOpen && siloOnOpen !== siloId ? siloOnOpen : null;

  /// Asks about clashing names first, when there are any.
  const add = async () => {
    if (!folder) return;
    setChecking(true);
    let found: string[] = [];
    try {
      found = await invoke<string[]>("vault_import_clashes", { folderId: folder.id, paths });
    } catch {
      // Not knowing is not a clash: the import itself reports what fails.
    } finally {
      setChecking(false);
    }
    if (found.length > 0) setClashes(found);
    else onConfirm(folder.id, returnTo, []);
  };

  const currentLabel = folder ? (folder.path === "/" ? t("trash.silo_root") : folder.name) : "";
  const siloLabel = openSilos.find((s) => s.id === siloId)?.name ?? "";
  const cardRef = useModal(busy ? undefined : handleCancel);

  return (
    <div className="modal-overlay" onClick={busy ? undefined : handleCancel}>
      <div
        ref={cardRef}
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-label={t("dlg.upload_title")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-title-row">
          <span className="modal-title-icon">
            <FilePlus2 size={20} />
          </span>
          <h3 className="modal-title">{t("dlg.upload_title")}</h3>
        </div>
        {clashes && folder && !busy ? (
          <ClashChooser
            names={clashes}
            backLabel={t("dlg.upload_clash_back")}
            onBack={() => setClashes(null)}
            onDone={(skip) => {
              setClashes(null);
              onConfirm(folder.id, returnTo, skip);
            }}
          />
        ) : (
          <>
            <div className="modal-body">
              <p className="hint">
                {/* "Item" rather than "file": the context menu is offered on
                folders too, and calling a folder a file here was the first
                sign that the path behind this only handled files. */}
                {t("dlg.upload_intro", { count: paths.length, app: platform.fileManager })}
              </p>
              {/* Only when there is a choice to make. One open silo is not a
              question, and asking it anyway would tax the common case to
              serve the rare one. */}
              {openSilos.length > 1 && (
                <label className="field">
                  <span>{t("dlg.silo")}</span>
                  <select
                    value={siloId ?? ""}
                    disabled={busy || loading}
                    onChange={(e) => void chooseSilo(e.target.value)}
                  >
                    {openSilos.map((silo) => (
                      <option key={silo.id} value={silo.id}>
                        {silo.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="browser-nav">
                <button
                  type="button"
                  className="explorer-icon-btn"
                  disabled={!folder?.parent_id || busy || loading}
                  onClick={() => folder?.parent_id && void loadFolder(folder.parent_id)}
                  data-tooltip={t("dlg.up")}
                  aria-label={t("dlg.up")}
                >
                  <ChevronUp size={16} />
                </button>
                <span className="browser-current-path">{currentLabel}</span>
              </div>
              <ul className="folder-picker-list">
                {loading ? (
                  <li className="browser-empty">{t("dlg.loading")}</li>
                ) : error ? (
                  <li className="browser-empty is-error">{error}</li>
                ) : subfolders.length === 0 ? (
                  <li className="browser-empty">{t("dlg.no_subfolders")}</li>
                ) : (
                  subfolders.map((f) => (
                    <li key={f.id}>
                      <button
                        type="button"
                        className="folder-picker-row"
                        disabled={busy}
                        onClick={() => void loadFolder(f.id)}
                      >
                        <Folder size={16} />
                        <span>{f.name}</span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            </div>
            {busy && progress && (
              <p className="hint" role="status">
                {progress}
              </p>
            )}
            <div className="modal-actions">
              {busy && onStop ? (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={stopping}
                  onClick={onStop}
                >
                  {stopping ? t("files.stopping") : t("files.stop")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={handleCancel}
                >
                  {t("common.cancel")}
                </button>
              )}
              <button
                className="btn-primary"
                type="button"
                disabled={busy || !folder || loading || checking}
                onClick={() => void add()}
              >
                {busy
                  ? t("dlg.adding")
                  : !folder
                    ? t("dlg.add")
                    : openSilos.length > 1 && siloLabel
                      ? t("dlg.add_to_in", { folder: currentLabel, silo: siloLabel })
                      : t("dlg.add_to", { folder: currentLabel })}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
