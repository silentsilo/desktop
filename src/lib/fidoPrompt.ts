import { t, type Key } from "../i18n";

/** A live instruction from a key ceremony, as `fido-progress` sends it. */
export type FidoPrompt = { code: string; params: Record<string, string>; text: string };

const KEYS: Record<string, Key> = {
  enrol_built_in: "app.fido_enrol_built_in",
  enrol_key: "app.fido_enrol_key",
  enrol_built_in_again: "app.fido_enrol_built_in_again",
  enrol_key_again: "app.fido_enrol_key_again",
  enrol_phone: "app.fido_enrol_phone",
  enrol_phone_again: "app.fido_enrol_phone_again",
  enrol_phone_new: "app.fido_enrol_phone_new",
  enrol_phone_new_again: "app.fido_enrol_phone_new_again",
  keep_key: "app.fido_keep_key",
  finish_with_key: "app.fido_finish_with_key",
  rotating: "app.fido_rotating",
  opening: "app.fido_opening",
  rotating_count: "app.fido_rotating_count",
  touch_enrolled: "app.fido_touch_enrolled",
  touch_enrolled_or_phone: "app.fido_touch_enrolled_or_phone",
  unlock_built_in: "app.fido_unlock_built_in",
  unlock_key: "app.fido_unlock_key",
  unlock_key_or_phone: "app.fido_unlock_key_or_phone",
  unlock_any: "app.fido_unlock_any",
  unlock_any_or_phone: "app.fido_unlock_any_or_phone",
  verify_built_in_show_entry: "app.fido_verify_built_in_show_entry",
  verify_key_show_entry: "app.fido_verify_key_show_entry",
  verify_built_in_export: "app.fido_verify_built_in_export",
  verify_key_export: "app.fido_verify_key_export",
  verify_built_in_change: "app.fido_verify_built_in_change",
  verify_key_change: "app.fido_verify_key_change",
  verify_built_in_recovery_new: "app.fido_verify_built_in_recovery_new",
  verify_key_recovery_new: "app.fido_verify_key_recovery_new",
  verify_built_in_recovery_off: "app.fido_verify_built_in_recovery_off",
  verify_key_recovery_off: "app.fido_verify_key_recovery_off",
  verify_built_in_log_off: "app.fido_verify_built_in_log_off",
  verify_key_log_off: "app.fido_verify_key_log_off",
  verify_built_in_key_add: "app.fido_verify_built_in_key_add",
  verify_key_key_add: "app.fido_verify_key_key_add",
  verify_built_in_key_remove: "app.fido_verify_built_in_key_remove",
  verify_key_key_remove: "app.fido_verify_key_key_remove",
  verify_built_in_copy_add: "app.fido_verify_built_in_copy_add",
  verify_key_copy_add: "app.fido_verify_key_copy_add",
  verify_built_in_copy_change: "app.fido_verify_built_in_copy_change",
  verify_key_copy_change: "app.fido_verify_key_copy_change",
  verify_built_in_fill: "app.fido_verify_built_in_fill",
  verify_key_fill: "app.fido_verify_key_fill",
  verify_built_in_fill_any: "app.fido_verify_built_in_fill_any",
  verify_key_fill_any: "app.fido_verify_key_fill_any",
  verify_built_in_ssh: "app.fido_verify_built_in_ssh",
  verify_key_ssh: "app.fido_verify_key_ssh",
  verify_built_in_autotype: "app.fido_verify_built_in_autotype",
  verify_key_autotype: "app.fido_verify_key_autotype",
  verify_password_show_entry: "app.fido_verify_password_show_entry",
  verify_password_change: "app.fido_verify_password_change",
  verify_password_export: "app.fido_verify_password_export",
  verify_password_recovery_new: "app.fido_verify_password_recovery_new",
  verify_password_recovery_off: "app.fido_verify_password_recovery_off",
  verify_password_log_off: "app.fido_verify_password_log_off",
  verify_password_key_add: "app.fido_verify_password_key_add",
  verify_password_key_remove: "app.fido_verify_password_key_remove",
  verify_password_copy_add: "app.fido_verify_password_copy_add",
  verify_password_copy_change: "app.fido_verify_password_copy_change",
  verify_password_fill: "app.fido_verify_password_fill",
  verify_password_fill_any: "app.fido_verify_password_fill_any",
  verify_password_ssh: "app.fido_verify_password_ssh",
  verify_password_autotype: "app.fido_verify_password_autotype",
  verify_password_password_change: "app.fido_verify_password_password_change",
  verify_password_rotate: "app.fido_verify_password_rotate",
  verify_password_password_remove: "app.fido_verify_password_password_remove",
  verify_built_in_password_change: "app.fido_verify_built_in_password_change",
  verify_key_password_change: "app.fido_verify_key_password_change",
  verify_built_in_password_remove: "app.fido_verify_built_in_password_remove",
  verify_key_password_remove: "app.fido_verify_key_password_remove",
  verify_built_in_rotate: "app.fido_verify_built_in_rotate",
  verify_key_rotate: "app.fido_verify_key_rotate",
  org_confirm_change: "app.fido_org_confirm_change",
  org_read_log: "app.fido_org_read_log",
  org_start_log: "app.fido_org_start_log",
  org_retention: "app.fido_org_retention",
  org_prune: "app.fido_org_prune",
  org_export_log: "app.fido_org_export_log",
};

/** The instruction in the language in use; the backend's English for a
 * code this build does not know. `builtIn` names Windows Hello or Touch ID. */
export function describeFidoPrompt(prompt: FidoPrompt | string, builtIn: string): string {
  if (typeof prompt === "string") return prompt;
  const { code, params, text } = prompt;
  const name = code.startsWith("verify_") ? `${code}_${params.purpose}` : code;
  const key = KEYS[name];
  const said = key ? t(key, { ...params, builtIn }) : text;
  // Adding a phone: this QR code is for a phone already on the silo (or
  // its security key), and the new phone gets the next one.
  if (params.adding_phone === "key") return t("app.fido_verify_add_phone_key");
  if (params.adding_phone === "any") return t("app.fido_verify_add_phone_any", { builtIn });
  if (params.adding_phone === "builtin") return `${said} ${t("app.fido_add_phone_next")}`;
  // Adding Windows Hello or Touch ID: this dialog wants a key the silo has
  // already, and Hello comes after it.
  if (params.adding_builtin === "1" && code === "verify_key") {
    return params.phone === "1"
      ? t("app.fido_verify_add_builtin_phone", { builtIn })
      : t("app.fido_verify_add_builtin", { builtIn });
  }
  // Where a phone can be the key, any other presence check may be answered
  // by one, and only by the phone already on the silo.
  if (code === "verify_key" && params.phone === "1") {
    return `${said} ${t("app.fido_verify_phone")}`;
  }
  return said;
}
