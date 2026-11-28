import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { t, useLocale } from "../i18n";

type Props = {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Shown in clear from the start: a phrase just suggested, to write down. */
  revealed?: boolean;
  id?: string;
  ariaLabel?: string;
  invalid?: boolean;
};

/** A password field with its show button inside it, never filled in by the
 * browser or checked for spelling. */
export function PasswordInput({
  value,
  onChange,
  disabled,
  autoFocus,
  revealed = false,
  id,
  ariaLabel,
  invalid = false,
}: Props) {
  useLocale();
  // Starts as `revealed` says, and the button still hides it: someone may
  // walk up while a suggested phrase is on screen.
  const [shown, setShown] = useState<boolean | null>(null);
  const visible = shown ?? revealed;
  return (
    <div className="password-input">
      <input
        id={id}
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
      />
      <button
        type="button"
        className="password-input-eye"
        disabled={disabled}
        aria-label={visible ? t("pw.hide") : t("pw.show")}
        data-tooltip={visible ? t("pw.hide") : t("pw.show")}
        onClick={() => setShown(!visible)}
      >
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}
