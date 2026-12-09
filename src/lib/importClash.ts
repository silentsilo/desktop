/// The question asked before an import adds files under names the folder
/// already holds. Unanswered, the silo records each as the next version of
/// the file with that name, which is right for a document saved again and
/// wrong for a different file that happens to share the name.

import { t } from "../i18n";

/// Names the clash: three names and a count, as the overwrite question does.
export function importClashMessage(clashes: string[]): string {
  if (clashes.length === 0) return "";
  const list = clashes.slice(0, 3).join(", ");
  const rest = clashes.length - 3;
  const more = rest > 0 ? ` ${t("app.import_clash_more", { rest })}` : "";
  return `${t("app.import_clash_list", { list })}${more} ${t("app.import_clash_keep")}`;
}
