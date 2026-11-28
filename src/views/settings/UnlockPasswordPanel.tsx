import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, Building2, CheckCircle2, RectangleEllipsis } from "lucide-react";
import { PasswordSetup } from "../PasswordSetup";
import { formatAppError, isPasswordCancel } from "../../lib/errors";
import { formatDay } from "../../lib/format";
import type { PasswordStatus } from "../../lib/unlockPassword";
import { t, useLocale } from "../../i18n";

type Props = {
  busy: boolean;
  /** After a change, so the rest of the app reads the silo again. */
  onChanged: () => void;
  /** Settings, Advanced, where the encryption key is replaced. */
  onOpenAdvanced: () => void;
  /** How many keys the silo has: a key added or removed changes whether
   *  the password can go. */
  keyCount: number;
  /** Whether the silo has a password, as the app last read it: a sync can
   *  set or remove one while this is on screen. */
  passwordSet?: boolean;
};

/**
 * The unlock password under Settings, Unlocking: set, changed or removed.
 * What each change asks for (a key, or the password typed again) is the
 * backend's; its dialog comes up on its own while the call waits.
 */
export function UnlockPasswordPanel({
  busy,
  onChanged,
  onOpenAdvanced,
  keyCount,
  passwordSet,
}: Props) {
  useLocale();
  const [status, setStatus] = useState<PasswordStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const refresh = () =>
    invoke<PasswordStatus>("password_status")
      .then(setStatus)
      .catch(() => setStatus(null));
  useEffect(() => {
    void refresh();
  }, [keyCount, passwordSet]);

  if (!status) return null;
  const disabled = busy || working;

  const set = async (password: string, confirmedWeak: boolean) => {
    setWorking(true);
    setError(null);
    setDone(null);
    try {
      await invoke("password_set", { password, confirmedWeak });
      setEditing(false);
      setDone(t("settings.password_done_set"));
      await refresh();
      onChanged();
    } catch (e) {
      if (!isPasswordCancel(e)) setError(formatAppError(e));
    } finally {
      setWorking(false);
    }
  };

  const remove = async () => {
    setWorking(true);
    setError(null);
    setDone(null);
    try {
      const withheld = await invoke<string[]>("password_remove");
      setRemoving(false);
      setDone(
        withheld.length > 0
          ? `${t("settings.password_done_removed")} ${t("settings.password_withheld", { copies: withheld.join(", ") })}`
          : t("settings.password_done_removed"),
      );
      await refresh();
      onChanged();
    } catch (e) {
      if (!isPasswordCancel(e)) setError(formatAppError(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="panel-section">
      <h3>
        <RectangleEllipsis size={16} />
        {t("settings.password_title")}
      </h3>
      <p>
        {status.set && status.created_at
          ? t("settings.password_on", { date: formatDay(status.created_at * 1000) })
          : t("settings.password_off")}
      </p>
      {status.organisation && (
        <p className="hint">
          <Building2 size={14} aria-hidden /> {t("settings.password_org")}
        </p>
      )}
      {done && (
        <p className="hint success-msg" role="status">
          <CheckCircle2 size={14} />
          {done}
        </p>
      )}
      {error && (
        <p className="hint is-error" role="status">
          <AlertTriangle size={14} />
          {error}
        </p>
      )}

      {editing ? (
        <PasswordSetup
          busy={working}
          onSubmit={set}
          onCancel={() => {
            setEditing(false);
            setError(null);
          }}
        />
      ) : removing ? (
        <div className="consequence">
          <h3>
            <AlertTriangle size={15} />
            {t("settings.password_remove_title")}
          </h3>
          <p>{t("settings.password_remove_body")}</p>
          <div className="actions">
            <button
              type="button"
              className="btn-danger"
              disabled={disabled}
              onClick={() => void remove()}
            >
              {working && <span className="spinner" aria-hidden />}
              {t("settings.password_remove")}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={disabled}
              onClick={() => setRemoving(false)}
            >
              {t("settings.password_cancel")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={disabled}
              onClick={() => {
                setDone(null);
                setEditing(true);
              }}
            >
              {status.set ? t("settings.password_change") : t("settings.password_add")}
            </button>
            {status.set && status.removable && (
              <button
                type="button"
                className="btn-danger"
                disabled={disabled}
                onClick={() => {
                  setDone(null);
                  setRemoving(true);
                }}
              >
                {t("settings.password_remove")}
              </button>
            )}
          </div>
          {status.set && !status.removable && (
            <p className="hint">{t("settings.password_last_way")}</p>
          )}
          {status.set && (
            <p className="hint">
              <button type="button" className="link" disabled={disabled} onClick={onOpenAdvanced}>
                {t("settings.password_leaked")}
              </button>
            </p>
          )}
        </>
      )}
    </div>
  );
}
