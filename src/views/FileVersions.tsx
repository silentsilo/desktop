import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { History } from "lucide-react";
import { formatBytes, formatDate } from "../lib/format";
import { ConfirmDialog } from "./ConfirmDialog";
import { t, useLocale } from "../i18n";

export type FileVersionView = {
  blob_id: string;
  at: number;
  device: string | null;
  is_this_device: boolean;
  size_bytes: number;
  current: boolean;
  available: boolean;
};

export type Notify = {
  success: (message: string) => void;
  error: (error: unknown) => void;
};

type Props = {
  fileId: string;
  fileName: string;
  /** Changes when the file's content does, so the list is read again. */
  contentId: string;
  onRestored: () => void;
  notify: Notify;
};

/** `name.ext` → `name (2026-12-07 10.42).ext`: a saved version beside the
 * file it came from sorts with it and says when it was. */
export function versionFileName(name: string, at: number): string {
  const d = new Date(at * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name} (${stamp})`;
  return `${name.slice(0, dot)} (${stamp})${name.slice(dot)}`;
}

/**
 * The earlier versions of one file, under its details: each with when it
 * was written and on which device, saved out as a copy or put back as the
 * file's content. Only versions whose content is still somewhere are shown.
 */
export function FileVersions({ fileId, fileName, contentId, onRestored, notify: toasts }: Props) {
  useLocale();
  const [versions, setVersions] = useState<FileVersionView[] | null>(null);
  const [restoring, setRestoring] = useState<FileVersionView | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    let live = true;
    void invoke<FileVersionView[]>("file_versions", { fileId })
      .then((list) => live && setVersions(list))
      .catch(() => live && setVersions([]));
    return () => {
      live = false;
    };
  }, [fileId]);

  useEffect(() => {
    setVersions(null);
    return load();
    // The content id is in the deps so an edit or a restore shows at once.
  }, [load, contentId]);

  const earlier = (versions ?? []).filter((v) => !v.current && v.available);

  const saveCopy = async (version: FileVersionView) => {
    const dest = await save({ defaultPath: versionFileName(fileName, version.at) });
    if (!dest) return;
    try {
      await invoke("file_version_save", { fileId, blobId: version.blob_id, destPath: dest });
      toasts.success(t("app.saved_copy"));
    } catch (e) {
      toasts.error(e);
    }
  };

  const restore = async (version: FileVersionView) => {
    setBusy(true);
    try {
      await invoke("file_version_restore", { fileId, blobId: version.blob_id });
      toasts.success(t("files.version_restored"));
      setRestoring(null);
      onRestored();
      load();
    } catch (e) {
      toasts.error(e);
    } finally {
      setBusy(false);
    }
  };

  if (versions === null) return null;

  return (
    <section className="details-versions" aria-label={t("files.versions")}>
      <h4>
        <History size={14} aria-hidden /> {t("files.versions")}
      </h4>
      {earlier.length === 0 ? (
        <p className="details-note">{t("files.versions_none")}</p>
      ) : (
        <ul>
          {earlier.map((version) => (
            <li key={version.blob_id} className="details-version">
              <div className="details-version-text">
                <span className="details-version-date">{formatDate(version.at)}</span>
                <span className="details-version-meta">
                  {[
                    version.is_this_device
                      ? t("files.version_this_device")
                      : (version.device ?? t("files.version_other_device")),
                    formatBytes(version.size_bytes),
                  ].join(" · ")}
                </span>
              </div>
              <div className="details-version-actions">
                <button type="button" className="btn-ghost details-version-btn" onClick={() => void saveCopy(version)}>
                  {t("files.version_save")}
                </button>
                <button type="button" className="btn-ghost details-version-btn" onClick={() => setRestoring(version)}>
                  {t("files.version_restore")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {restoring && (
        <ConfirmDialog
          title={t("files.version_restore_title")}
          message={t("files.version_restore_message", { date: formatDate(restoring.at) })}
          confirmLabel={t("files.version_restore")}
          busy={busy}
          onConfirm={() => void restore(restoring)}
          onCancel={() => setRestoring(null)}
        />
      )}
    </section>
  );
}
