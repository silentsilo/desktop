import { useCallback, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  CheckCircle2,
  CloudUpload,
  HardDriveDownload,
  Laptop,
  LockKeyhole,
  RefreshCw,
  SearchCheck,
  Server,
} from "lucide-react";
import { formatAppError } from "../lib/errors";
import { formatBytes, formatDay } from "../lib/format";
import { backupHeadline, syncOutcome, type Status, type SyncReport } from "../lib/syncOutcome";
import { whereIs, type BackupTargetView } from "../lib/copies";
import { useLasting } from "../lib/lasting";
import { useEventSubscription } from "../hooks/useEventSubscription";
import { t, tx, useLocale } from "../i18n";

type Props = {
  busy: boolean;
  /** Unix ms of the last pass that reached the storage, from the app shell. */
  lastSyncAt: number | null;
  /** Lets the shell's status bar refresh right away instead of on its timer. */
  onActivity: () => void;
  /** Content the backup holds that this computer does not. */
  missingCount: number;
  missingBytes: number;
  /**
   * Content this computer holds that the backup does not, whether it is
   * still queued or an upload failed. The headline counted records only,
   * so a silo with every record delivered and a file that never uploaded
   * read as "Everything is backed up".
   */
  unsyncedCount: number;
  unsyncedBytes: number;
  /** Files whose content no backup holds. */
  absentCount?: number;
  /** What the content already here occupies, for the same sentence. */
  localBytes: number;
  /** A download-everything pass in flight, counted in files. */
  contentFetch: { done: number; total: number } | null;
  /** Whether this device is meant to hold every blob, not just the index. */
  fullCopy: boolean;
  onFullCopy: (on: boolean) => void;
  onFetchAllContent: () => void;
  onCancelFetchContent: () => void;
  /** The list of destinations, where they are added, changed and removed. */
  copies?: ReactNode;
  /** The storage check, above the explainer. */
  check?: ReactNode;
  /** Why the last background pass failed, or null when it did not. */
  syncError?: string | null;
  /** Opens the backup test, which has a page of its own. */
  onTestBackup?: () => void;
  /** Unix ms of the last test on this computer, null for never. */
  lastTestedAt?: number | null;
};

/**
 * The backup view: one silo's connection to the storage that backs it up.
 *
 * Grew out of a collapsible section inside Settings. Backup is the only
 * feature here that talks to the outside world, carries the most decisions
 * (four storage kinds, host key verification), and is the difference
 * between a silo that survives this machine and one that does not. That
 * earns a page, not a fold.
 */
const IDLE: Status = { kind: "idle" };

export function BackupPanel({
  busy,
  lastSyncAt,
  onActivity,
  missingCount,
  missingBytes,
  unsyncedCount,
  unsyncedBytes,
  absentCount = 0,
  localBytes,
  contentFetch,
  fullCopy,
  onFullCopy,
  onFetchAllContent,
  onCancelFetchContent,
  copies,
  check,
  syncError = null,
  onTestBackup,
  lastTestedAt = null,
}: Props) {
  useLocale();
  // Lasting: a sync started here goes on when the page is left.
  const [status, setStatus] = useLasting<Status>("backup.status", IDLE, (s) => s.kind === "busy");
  const [pending, setPending] = useState(0);
  /// The destinations, for the headline. Adding, changing and removing them
  /// happens in the list below, which says so with a sync report.
  const [targets, setTargets] = useState<BackupTargetView[] | null>(null);

  const load = useCallback(async () => {
    try {
      setTargets(await invoke<BackupTargetView[]>("backup_targets_list"));
      const s = await invoke<{ pending_ops: number }>("sync_status");
      setPending(s.pending_ops);
    } catch {
      setPending(0);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useEventSubscription(() => listen("sync-report", () => void load()), [load]);
  useEventSubscription(() => listen("destinations-changed", () => void load()), [load]);

  const list = targets ?? [];
  const connected = list.length > 0;
  const where =
    list.length === 1
      ? list[0]!.label || whereIs(list[0]!.config)
      : t("backup.backing_up_to_many", { count: list.length });

  const handleSyncNow = async () => {
    setStatus({ kind: "busy", message: t("backup.syncing") });
    try {
      const report = await invoke<SyncReport>("sync_now");
      // Renames happen when another device claimed a name first. Surfacing
      // them matters more than the counts: a file the user knows by name is
      // now called something else.
      const renamed =
        report.renamed.length > 0
          ? ` ${t("backup.renamed", { names: report.renamed.join(", ") })}`
          : "";
      setStatus(syncOutcome(report, renamed));
      const s = await invoke<{ pending_ops: number }>("sync_status");
      setPending(s.pending_ops);
      onActivity();
    } catch (e) {
      setStatus({ kind: "error", message: formatAppError(e) });
    }
  };

  const working = busy || status.kind === "busy";

  return (
    <div className="panel backup-panel">
      {/* The state of this silo's backup, said once and plainly. Everything
          else on the page hangs off whether this card says connected. */}
      <div className={`panel-section backup-status${connected ? " is-connected" : ""}`}>
        <div className="backup-status-head">
          <span className="backup-status-icon" aria-hidden>
            <CloudUpload size={22} />
          </span>
          <div className="backup-status-text">
            {connected ? (
              <>
                <h3>{t("backup.backing_up_to", { where })}</h3>
                {/* File content is asked about separately from records,
                    because it goes separately: records are pushed first and
                    the blobs follow, so a pass can deliver every record and
                    still leave a file behind. "Everything is backed up" is
                    only true when both queues are empty. */}
                <p>{backupHeadline(pending, unsyncedCount, unsyncedBytes, lastSyncAt)}</p>
                {syncError && status.kind === "idle" && (
                  <p className="hint is-error" role="status">
                    {t("backup.last_sync_failed", { error: formatAppError(syncError) })}
                  </p>
                )}
              </>
            ) : (
              <>
                <h3>{t("backup.not_backed_up")}</h3>
                <p>{t("backup.not_backed_up_body")}</p>
              </>
            )}
          </div>
        </div>

        {status.kind !== "idle" && (
          <p
            className={`hint${status.kind === "error" ? " is-error" : ""}${status.kind === "ok" ? " success-msg" : ""}`}
            role="status"
          >
            {status.kind === "ok" && <CheckCircle2 size={14} />}
            {status.message}
          </p>
        )}

        {connected && (
          <div className="actions">
            <button
              className="btn-primary"
              type="button"
              disabled={working}
              onClick={() => void handleSyncNow()}
            >
              {status.kind === "busy" ? (
                <span className="spinner" aria-hidden />
              ) : (
                <RefreshCw size={15} />
              )}
              {status.kind === "busy" ? t("backup.syncing") : t("backup.sync_now")}
            </button>
            {onTestBackup && (
              <button
                type="button"
                className="btn-secondary"
                disabled={working}
                onClick={onTestBackup}
              >
                <SearchCheck size={15} />
                {t("backup.test_backup")}
              </button>
            )}
          </div>
        )}

        {connected && onTestBackup && (
          <p className="hint">
            {lastTestedAt
              ? t("backup.last_tested", { date: formatDay(Math.floor(lastTestedAt / 1000)) })
              : t("backup.never_tested")}
          </p>
        )}
      </div>

      {/* Every destination right under the status, and the way to add the
          first one: one subject, one page. The backup test keeps a page of
          its own. */}
      {copies}

      {/* The other direction. Everything above is about content leaving this
          machine; this is about getting it back, which is the question
          someone asks on the day they replace a computer. */}
      {connected && (
        <div className="panel-section">
          <h3>
            <HardDriveDownload size={16} />
            {t("backup.on_this_computer")}
          </h3>
          {absentCount > 0 && (
            <p className="hint">{t("backup.absent", { count: absentCount })}</p>
          )}
          {missingCount > 0 ? (
            <>
              <p>
                {t("backup.missing_here", { count: missingCount, size: formatBytes(missingBytes) })}
              </p>
              <div className="actions">
                {contentFetch ? (
                  <>
                    <button className="btn-primary" type="button" disabled>
                      {t("backup.downloading", {
                        done: contentFetch.done,
                        total: contentFetch.total,
                      })}
                    </button>
                    <button type="button" className="btn-secondary" onClick={onCancelFetchContent}>
                      {t("backup.stop")}
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-primary"
                    type="button"
                    disabled={busy}
                    onClick={onFetchAllContent}
                  >
                    <HardDriveDownload size={15} />
                    {t("backup.download_all")}
                  </button>
                )}
              </div>
              <p className="hint">{t("backup.download_stop_hint")}</p>
            </>
          ) : (
            <p>{t("backup.all_here", { size: formatBytes(localBytes) })}</p>
          )}

          {/* The setting that decides whether this device counts as a copy at
              all. Under the missing-files line because that line is exactly
              the evidence for it. */}
          <label className="confirm-option full-copy-toggle">
            <input
              type="checkbox"
              checked={fullCopy}
              disabled={busy}
              onChange={(e) => void onFullCopy(e.target.checked)}
            />
            <span>
              {t("backup.full_copy")}
              <span className="hint">{t("backup.full_copy_hint")}</span>
            </span>
          </label>
        </div>
      )}

      {connected && check}

      <div className="panel-section backup-explainer">
        <h3>
          <LockKeyhole size={16} />
          {t("backup.how_title")}
        </h3>
        <ul className="backup-points">
          <li>
            <span className="backup-point-icon" aria-hidden>
              <LockKeyhole size={16} />
            </span>
            <div>
              <strong>{t("backup.how_encrypted_title")}</strong>
              <p>{t("backup.how_encrypted")}</p>
            </div>
          </li>
          <li>
            <span className="backup-point-icon" aria-hidden>
              <Server size={16} />
            </span>
            <div>
              <strong>{t("backup.how_own_title")}</strong>
              <p>{t("backup.how_own")}</p>
            </div>
          </li>
          <li>
            <span className="backup-point-icon" aria-hidden>
              <Laptop size={16} />
            </span>
            <div>
              <strong>{t("backup.how_sync_title")}</strong>
              <p>{t("backup.how_sync")}</p>
            </div>
          </li>
          <li>
            <span className="backup-point-icon" aria-hidden>
              <HardDriveDownload size={16} />
            </span>
            <div>
              <strong>{t("backup.how_back_title")}</strong>
              <p>{tx("backup.how_back", { action: <em>{t("welcome.join")}</em> })}</p>
            </div>
          </li>
        </ul>
        <p className="hint">{t("backup.how_per_silo")}</p>
      </div>
    </div>
  );
}
