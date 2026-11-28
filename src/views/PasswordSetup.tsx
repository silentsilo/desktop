import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertTriangle, ArrowLeft, ShieldAlert, Wand2 } from "lucide-react";
import { PasswordInput } from "../components/PasswordInput";
import { PASSWORD_PAGE, generateUnlockPhrase, type Assessment } from "../lib/unlockPassword";
import { t, useLocale } from "../i18n";

type Props = {
  busy: boolean;
  /** `auth` on the setup screens: a full-width button and a link to go
   * back. `panel` in Settings: the buttons side by side. */
  layout?: "auth" | "panel";
  onSubmit: (password: string, confirmedWeak: boolean) => void | Promise<void>;
  onCancel?: () => void;
  cancelLabel?: string;
};

/** How far the strength bar fills, and its colour, for each tier. */
const TIERS = {
  refused: { width: "22%", color: "var(--danger-text)", text: "pw.meter_refused" },
  weak: { width: "60%", color: "var(--strength-weak)", text: "pw.meter_weak" },
  strong: { width: "100%", color: "var(--success-text)", text: "pw.meter_strong" },
} as const;

/**
 * Choosing an unlock password: twice, with the strength the backend
 * measures shown as it is typed, the warning a middle-tier password needs
 * ticked, and a generated phrase one press away. The backend checks it
 * again when it is set: this screen only shows what it will say.
 */
export function PasswordSetup({ busy, layout = "panel", onSubmit, onCancel, cancelLabel }: Props) {
  useLocale();
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [suggested, setSuggested] = useState(false);
  /// Kept with the text it was made for: a result for what was typed a
  /// moment ago says nothing about what is in the field now.
  const [measured, setMeasured] = useState<{ password: string; assessment: Assessment } | null>(
    null,
  );
  const assessment = measured?.password === password ? measured.assessment : null;
  const [tick, setTick] = useState(false);

  // Measured a moment after typing stops, by the same check the backend
  // enforces, so the screen and the refusal never disagree.
  useEffect(() => {
    if (!password) {
      setMeasured(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      void invoke<Assessment>("password_assess", { password })
        .then((a) => {
          if (live) setMeasured({ password, assessment: a });
        })
        .catch(() => {
          if (live) setMeasured(null);
        });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [password]);

  // The tick is for the password it was given to.
  useEffect(() => setTick(false), [password]);

  const suggest = () => {
    const phrase = generateUnlockPhrase();
    setPassword(phrase);
    setRepeat(phrase);
    setSuggested(true);
  };

  const matches = password.length > 0 && password === repeat;
  const strength = assessment?.malformed ? "refused" : assessment?.strength;
  const tier = strength ? TIERS[strength] : null;
  const acceptable = strength === "strong" || (strength === "weak" && tick);
  const ready = matches && acceptable && !busy;
  const mismatch = repeat.length > 0 && !matches;

  const submit = (
    <button className="btn-primary" type="submit" disabled={!ready}>
      {busy && <span className="spinner" aria-hidden />}
      {busy ? t("pw.setting") : t("pw.set")}
    </button>
  );
  const cancel = onCancel && (
    <button
      type="button"
      className={layout === "auth" ? "link" : "btn-secondary"}
      disabled={busy}
      onClick={onCancel}
    >
      {layout === "auth" && <ArrowLeft size={14} aria-hidden />}
      {cancelLabel ?? t("settings.password_cancel")}
    </button>
  );

  return (
    <form
      className={`password-setup is-${layout}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void onSubmit(password, strength === "weak" && tick);
      }}
    >
      <div className="callout callout-warning password-risk">
        <ShieldAlert size={16} aria-hidden />
        <span>
          {t("pw.not_recommended")}{" "}
          <button type="button" className="link" onClick={() => void openUrl(PASSWORD_PAGE)}>
            {t("pw.read_more")}
          </button>
        </span>
      </div>

      <div className="field">
        <div className="password-label-row">
          <span>{t("pw.new_label")}</span>
          <button type="button" className="link" disabled={busy} onClick={suggest}>
            <Wand2 size={13} aria-hidden />
            {t("pw.suggest")}
          </button>
        </div>
        <PasswordInput
          value={password}
          onChange={(v) => {
            setPassword(v);
            setSuggested(false);
          }}
          disabled={busy}
          autoFocus
          revealed={suggested}
          ariaLabel={t("pw.new_label")}
        />
        {/* The bar is there from the start, empty, so the field does not
            jump when the first letter is typed. */}
        <div className="pw-strength password-meter" role="status" aria-live="polite">
          <div className="pw-strength-track">
            <div
              className="pw-strength-fill"
              style={{ width: tier?.width ?? "0%", background: tier?.color }}
            />
          </div>
        </div>
        <p className="hint password-meter-text" style={{ color: tier?.color }}>
          {assessment?.malformed ? t("pw.malformed") : tier ? t(tier.text) : suggested ? null : " "}
        </p>
        {suggested && <p className="hint">{t("pw.suggested_hint")}</p>}
      </div>

      <div className="field">
        <span>{t("pw.repeat_label")}</span>
        <PasswordInput
          value={repeat}
          onChange={setRepeat}
          disabled={busy}
          revealed={suggested}
          ariaLabel={t("pw.repeat_label")}
          invalid={mismatch}
        />
        {mismatch && <p className="hint is-error">{t("pw.mismatch")}</p>}
      </div>

      {strength === "weak" && !assessment?.malformed && (
        <div className="consequence password-weak">
          <h3>
            <AlertTriangle size={15} />
            {t("pw.weak_title")}
          </h3>
          <p>{t("pw.weak_warning")}</p>
          <label className="confirm-option">
            <input
              type="checkbox"
              checked={tick}
              disabled={busy}
              onChange={(e) => setTick(e.target.checked)}
            />
            <span>{t("pw.weak_tick")}</span>
          </label>
        </div>
      )}

      {layout === "auth" ? (
        <>
          <div className="auth-primary">{submit}</div>
          {cancel && <div className="auth-alt">{cancel}</div>}
        </>
      ) : (
        <div className="actions password-actions">
          {submit}
          {cancel}
        </div>
      )}
    </form>
  );
}
