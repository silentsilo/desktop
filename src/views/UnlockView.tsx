import { useState } from "react";
import { keysUnavailable, osOf, ownPromptHint, platformStrings } from "../lib/platformStrings";
import { ArrowLeft, HardDrive, KeyRound, LifeBuoy, RectangleEllipsis } from "lucide-react";
import type { Bootstrap } from "../lib/types";
import { AuthShell } from "../layout/AuthShell";
import { RecoveryCodeInput } from "../components/RecoveryCodeInput";
import { PasswordInput } from "../components/PasswordInput";
import { isComplete } from "../lib/recoveryCode";
import { t, useLocale } from "../i18n";

type Props = {
  bootstrap: Bootstrap;
  busy: boolean;
  fidoProgress: string | null;
  onRetry: () => void;
  onUnlock: () => void;
  onUnlockWithRecovery: (code: string) => void;
  onUnlockWithPassword: (password: string) => void;
  onSwitchSilo: () => void;
  /** The key found this computer's copy damaged and the user agreed to
   * rebuild it, which needs the recovery code. */
  rebuilding?: boolean;
  onCancelRebuild?: () => void;
};

export function UnlockView({
  bootstrap,
  busy,
  fidoProgress,
  onRetry,
  onUnlock,
  onUnlockWithRecovery,
  onUnlockWithPassword,
  onSwitchSilo,
  rebuilding = false,
  onCancelRebuild,
}: Props) {
  useLocale();
  const platform = platformStrings(osOf(bootstrap));
  // Keys this computer could be asked for: tombstones and other machines'
  // kinds do not count.
  const anyKey = bootstrap.portable_enrolled || bootstrap.platform_enrolled;
  // Nothing else opens it here: straight to the code.
  const [usingCode, setUsingCode] = useState(!anyKey && bootstrap.password_set !== true);
  const [code, setCode] = useState("");
  // The password is the way in here when the silo has one and no key of
  // its is proven on this computer; otherwise it is one link away.
  const keyHere = bootstrap.key_usable_here ?? bootstrap.fido_enrolled;
  const passwordFirst = bootstrap.password_set === true && !keyHere;
  const [usingPassword, setUsingPassword] = useState(passwordFirst);
  const [password, setPassword] = useState("");

  if (usingPassword && !usingCode && !rebuilding) {
    return (
      <AuthShell subtitle={t("unlock.subtitle_password")}>
        <form
          className="card auth-card"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && password) {
              onUnlockWithPassword(password);
              setPassword("");
            }
          }}
        >
          <h2>{bootstrap.silo?.name ?? t("unlock.title_fallback")}</h2>
          <p className="hint">{t("unlock.password_hint")}</p>
          {busy && fidoProgress && <p className="fido-live">{fidoProgress}</p>}
          <div className="field">
            <span>{t("unlock.password_label")}</span>
            <PasswordInput
              value={password}
              onChange={setPassword}
              disabled={busy}
              autoFocus
              ariaLabel={t("unlock.password_label")}
            />
          </div>
          <div className="auth-primary">
            <button className="btn-primary" type="submit" disabled={busy || !password}>
              {busy ? <span className="spinner" aria-hidden /> : <RectangleEllipsis size={17} />}
              <span>{busy ? t("unlock.checking") : t("unlock.unlock")}</span>
            </button>
          </div>
          <div className="auth-alt">
            {anyKey && (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => setUsingPassword(false)}
              >
                <KeyRound size={14} />
                {t("unlock.with_key")}
              </button>
            )}
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => {
                // Not kept for when the person comes back to this screen.
                setPassword("");
                setUsingCode(true);
              }}
            >
              <LifeBuoy size={14} />
              {t("unlock.forgot_password")}
            </button>
            <button type="button" className="link" disabled={busy} onClick={onSwitchSilo}>
              <HardDrive size={14} />
              {t("unlock.switch_silo")}
            </button>
          </div>
        </form>
      </AuthShell>
    );
  }

  if (usingCode || rebuilding) {
    return (
      <AuthShell
        subtitle={
          rebuilding
            ? t("unlock.subtitle_rebuild")
            : t("unlock.subtitle_code")
        }
      >
        {/* A real form, so Enter in the field submits rather than doing
            nothing and sending the user back to the mouse. */}
        <form
          className="card auth-card"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && isComplete(code)) onUnlockWithRecovery(code);
          }}
        >
          <h2>{t("unlock.recovery_code_title")}</h2>
          <p className="hint">{t("unlock.recovery_code_hint")}</p>
          {busy && fidoProgress && <p className="fido-live">{fidoProgress}</p>}
          <div className="field">
            <span>{t("unlock.code_label")}</span>
            <RecoveryCodeInput value={code} onChange={setCode} disabled={busy} autoFocus />
          </div>
          <div className="actions">
            <button className="btn-primary" type="submit" disabled={busy || !isComplete(code)}>
              <LifeBuoy size={15} />
              {busy
                ? t("unlock.checking")
                : rebuilding
                  ? t("unlock.rebuild_and_unlock")
                  : t("unlock.unlock")}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                setUsingCode(false);
                setCode("");
                onCancelRebuild?.();
              }}
            >
              <ArrowLeft size={15} />
              {t("unlock.back")}
            </button>
          </div>
        </form>
      </AuthShell>
    );
  }

  // Worded around what is actually enrolled. Telling a silo whose only way
  // in is Windows Hello to insert a key sends its owner looking for hardware
  // they do not have.
  const helloOnly = bootstrap.platform_enrolled && !bootstrap.portable_enrolled;
  const both = bootstrap.platform_enrolled && bootstrap.portable_enrolled;
  // Where a phone can be used, any removable key may be one: a phone is
  // stored as a security key.
  const phone = bootstrap.phone_available === true;
  const subtitle = helloOnly
    ? t("unlock.subtitle_builtin", { builtin: platform.builtIn })
    : both
      ? phone
        ? t("unlock.subtitle_both_phone", { builtin: platform.builtIn })
        : t("unlock.subtitle_both", { builtin: platform.builtIn })
      : phone
        ? t("unlock.subtitle_key_or_phone")
        : t("unlock.subtitle_key");
  // Only that the prompt is available: no key has been looked at yet.
  const readyHint = ownPromptHint(platform);

  return (
    <AuthShell subtitle={subtitle}>
      <section className="card auth-card">
        <h2>{bootstrap.silo?.name ?? t("unlock.title_fallback")}</h2>
        {bootstrap.fido_available ? (
          <p className="hint">{readyHint}</p>
        ) : (
          <p className="error">{keysUnavailable(platform, bootstrap)}</p>
        )}
        {fidoProgress && <p className="fido-live">{fidoProgress}</p>}

        {/* The one thing this screen exists for, given the room to say so. */}
        <div className="auth-primary">
          {!bootstrap.fido_available && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={onRetry}>
              {busy ? t("unlock.checking") : t("unlock.retry")}
            </button>
          )}
          <button
            className="btn-primary"
            type="button"
            disabled={busy || !bootstrap.fido_available}
            onClick={onUnlock}
          >
            {busy ? <span className="spinner" aria-hidden /> : <KeyRound size={17} />}
            <span>{busy ? t("unlock.waiting") : t("unlock.unlock")}</span>
          </button>
        </div>

        {/* Ruled off below it: both are ways out of this screen rather than
            ways through it, and stacked directly under the button they read
            as a third and fourth thing to try first. */}
        <div className="auth-alt">
          {bootstrap.password_set && (
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => setUsingPassword(true)}
            >
              <RectangleEllipsis size={14} />
              {t("unlock.with_password")}
            </button>
          )}
          <button type="button" className="link" disabled={busy} onClick={() => setUsingCode(true)}>
            <LifeBuoy size={14} />
            {helloOnly
              ? t("unlock.builtin_not_working", { builtin: platform.builtIn })
              : t("unlock.lost_key")}
          </button>
          <button type="button" className="link" disabled={busy} onClick={onSwitchSilo}>
            <HardDrive size={14} />
            {t("unlock.switch_silo")}
          </button>
        </div>
      </section>
    </AuthShell>
  );
}
