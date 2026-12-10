import { useState } from "react";
import { t, useLocale } from "../i18n";
import { skippedNames } from "../lib/importClash";

type Props = {
  /** Names of the incoming files the folder already holds. */
  names: string[];
  busy?: boolean;
  /** `skip`: the names to leave out; every other one replaces its file. */
  onDone: (skip: string[]) => void;
  onBack: () => void;
  backLabel?: string;
};

/**
 * Replace or skip, per file, for an import into a folder that already has
 * some of the names. Replacing is the first answer: the file keeps what it
 * held as an earlier version. No new name is made up for the incoming file.
 *
 * One list for many files rather than one dialog per file, so twenty
 * clashes are one question, with each file still answerable on its own.
 */
export function ClashChooser({ names, busy = false, onDone, onBack, backLabel }: Props) {
  useLocale();
  const [replace, setReplace] = useState<Set<string>>(() => new Set(names));
  const one = names.length === 1;
  const all = replace.size === names.length;

  const toggle = (name: string, on: boolean) =>
    setReplace((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });

  return (
    <>
      <div className="modal-body">
        {one ? (
          <p>{t("app.import_clash_list", { list: names[0] })}</p>
        ) : (
          <>
            <p>{t("app.import_clash_pick")}</p>
            <ul className="clash-list">
              {names.map((name) => (
                <li key={name}>
                  <label>
                    <input
                      type="checkbox"
                      checked={replace.has(name)}
                      disabled={busy}
                      onChange={(e) => toggle(name, e.target.checked)}
                    />
                    <span>{name}</span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <p className="hint">
          {one ? t("app.import_clash_replace_hint_one") : t("app.import_clash_replace_hint")}
        </p>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onBack}>
          {backLabel ?? t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => onDone(names)}
        >
          {one ? t("app.import_clash_skip") : t("app.import_clash_skip_all")}
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={busy || replace.size === 0}
          onClick={() => onDone(skippedNames(names, replace))}
        >
          {one
            ? t("app.import_clash_replace_one")
            : all
              ? t("app.import_clash_replace_all")
              : t("app.import_clash_replace_selected")}
        </button>
      </div>
    </>
  );
}
