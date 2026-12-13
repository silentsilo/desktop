import { useState } from "react";
import { RecoveryCodeInput } from "../components/RecoveryCodeInput";
import { useModal } from "../hooks/useModal";
import { normalizeCode } from "../lib/recoveryCode";
import { t, useLocale } from "../i18n";

type Props = {
  siloName: string;
  busy: boolean;
  /** `null` to use a key already on the silo, the recovery code otherwise. */
  onRejoin: (code: string | null) => void;
  onCancel: () => void;
};

/**
 * Sets a silo up again where it is, after its encryption key was replaced on
 * another device. Before this the app said to remove the silo and set it up
 * again from storage, which lost every change made here since.
 */
export function RejoinDialog({ siloName, busy, onRejoin, onCancel }: Props) {
  useLocale();
  const cardRef = useModal(busy ? undefined : onCancel);
  const [withCode, setWithCode] = useState(false);
  const [code, setCode] = useState("");
  const title = t("app.rejoin_title");

  return (
    <div className="modal-overlay" onClick={busy ? undefined : onCancel}>
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="modal-title">{title}</h3>
        <div className="modal-body">
          <p>{t("app.rejoin_body", { name: siloName })}</p>
          {withCode && (
            <RecoveryCodeInput value={code} onChange={setCode} disabled={busy} autoFocus />
          )}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onCancel}>
            {t("app.not_now")}
          </button>
          {withCode ? (
            <button
              type="button"
              className="btn-primary"
              disabled={busy || normalizeCode(code).length === 0}
              onClick={() => onRejoin(code)}
            >
              {t("app.rejoin_with_code")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => setWithCode(true)}
              >
                {t("app.rejoin_use_code")}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => onRejoin(null)}
              >
                {t("app.rejoin_with_key")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
