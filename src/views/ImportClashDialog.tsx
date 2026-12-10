import { useModal } from "../hooks/useModal";
import { t, useLocale } from "../i18n";
import { ClashChooser } from "./ClashChooser";

type Props = {
  names: string[];
  onDone: (skip: string[]) => void;
  onCancel: () => void;
};

/** Asked before an import adds files under names the folder already has. */
export function ImportClashDialog({ names, onDone, onCancel }: Props) {
  useLocale();
  const cardRef = useModal(onCancel);
  const title =
    names.length === 1 ? t("app.import_clash_title_one") : t("app.import_clash_title_many");
  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div
        ref={cardRef}
        className="modal-card"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="modal-title">{title}</h3>
        <ClashChooser names={names} onDone={onDone} onBack={onCancel} />
      </div>
    </div>
  );
}
