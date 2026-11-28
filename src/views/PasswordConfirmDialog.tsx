import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { RectangleEllipsis } from "lucide-react";
import { useEventSubscription } from "../hooks/useEventSubscription";
import { useModal } from "../hooks/useModal";
import { PasswordInput } from "../components/PasswordInput";
import { describeFidoPrompt, type FidoPrompt } from "../lib/fidoPrompt";
import { t, useLocale } from "../i18n";

/** A question from the backend for the unlock password, as
 * `password-confirm` sends it. */
type Ask = { id: number; prompt: FidoPrompt; retry: boolean };

/**
 * Asks for the unlock password where a key would be touched, on a computer
 * with no key of the silo's. The backend waits for the answer and checks
 * it; this dialog only carries it. One at a time: a new question replaces
 * an older one, which the backend has already given up on.
 */
export function PasswordConfirmDialog({ builtIn }: { builtIn: string }) {
  useLocale();
  const [ask, setAsk] = useState<Ask | null>(null);
  const [password, setPassword] = useState("");

  useEventSubscription(
    () =>
      listen<Ask>("password-confirm", (event) => {
        setPassword("");
        setAsk(event.payload);
      }),
    [],
  );
  useEventSubscription(
    () =>
      listen<number>("password-confirm-done", (event) => {
        setAsk((open) => (open && open.id === event.payload ? null : open));
        setPassword("");
      }),
    [],
  );

  const answer = (given: string | null) => {
    if (!ask) return;
    const id = ask.id;
    setPassword("");
    // Closed at once; a wrong password opens it again, marked as a retry.
    setAsk(null);
    void invoke("password_confirm_answer", { id, password: given }).catch(() => {});
  };

  // Gone from the screen with a question open (a lock, a switch of view):
  // the backend is told, rather than left waiting for an answer nobody
  // can give.
  const openId = useRef<number | null>(null);
  openId.current = ask?.id ?? null;
  useEffect(
    () => () => {
      if (openId.current !== null) {
        void invoke("password_confirm_answer", { id: openId.current, password: null }).catch(
          () => {},
        );
      }
    },
    [],
  );

  const cardRef = useModal(() => answer(null), ask !== null);
  if (!ask) return null;

  // No cancel on a click outside: the window comes forward for a fill or a
  // signature, and the click that focuses it can land there.
  return (
    <div className="modal-overlay modal-overlay-top">
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={t("pwc.title")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-title-row">
          <span className="modal-title-icon">
            <RectangleEllipsis size={20} />
          </span>
          <h3 className="modal-title">{t("pwc.title")}</h3>
        </div>
        <form
          className="password-confirm-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (password) answer(password);
          }}
        >
          <div className="modal-body">
            <p>{describeFidoPrompt(ask.prompt, builtIn)}</p>
            <PasswordInput
              value={password}
              onChange={setPassword}
              autoFocus
              ariaLabel={t("unlock.password_label")}
              invalid={ask.retry && !password}
            />
            {ask.retry && (
              <p className="hint is-error" role="status">
                {t("pwc.wrong")}
              </p>
            )}
          </div>
          <div className="modal-actions">
            <button type="button" className="btn-secondary" onClick={() => answer(null)}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="btn-primary" disabled={!password}>
              {t("pwc.confirm")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
