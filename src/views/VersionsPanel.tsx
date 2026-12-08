import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { History } from "lucide-react";
import { formatAppError } from "../lib/errors";
import { formatBytes } from "../lib/format";
import { t, useLocale, type Key } from "../i18n";
import { SettingList, SettingRow } from "../components/Setting";

type VersionsSettings = {
  max_age_days: number | null;
  kept: number;
  bytes_per_copy: [string, number][];
};

/** How long earlier versions stay; `null` keeps them (the default). */
const AGE_CHOICES: { days: number | null; label: Key }[] = [
  { days: null, label: "set.versions_age_never" },
  { days: 30, label: "set.versions_age_30" },
  { days: 90, label: "set.versions_age_90" },
  { days: 365, label: "set.versions_age_365" },
];

/** How many earlier versions of each file are kept; the core accepts these. */
const KEPT_CHOICES = [3, 5, 10, 20, 50];

const ageValue = (days: number | null) => (days === null ? "never" : String(days));
const ageDays = (value: string) => (value === "never" ? null : Number.parseInt(value, 10));

/**
 * Earlier versions of files, under Settings, Backup: how many are kept, the
 * silo's optional age limit, and what they take on each copy. Both choices
 * are the silo's, the same on every device.
 */
export function VersionsPanel({ busy }: { busy: boolean }) {
  useLocale();
  const [settings, setSettings] = useState<VersionsSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    void invoke<VersionsSettings>("versions_settings")
      .then(setSettings)
      .catch((e) => setError(formatAppError(e)));
  }, []);

  useEffect(load, [load]);

  const change = async (command: string, args: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await invoke(command, args);
      load();
    } catch (e) {
      setError(formatAppError(e));
    } finally {
      setSaving(false);
    }
  };

  if (!settings) return error ? <p className="hint is-error">{error}</p> : null;

  // Another device, or a later release, may have chosen a value this list
  // lacks: shown as it is, never as the first choice.
  const kept = KEPT_CHOICES.includes(settings.kept)
    ? KEPT_CHOICES
    : [...KEPT_CHOICES, settings.kept].sort((a, b) => a - b);
  const ages: { days: number | null; text: string }[] = AGE_CHOICES.map((c) => ({
    days: c.days,
    text: t(c.label),
  }));
  const days = settings.max_age_days;
  if (!ages.some((c) => c.days === days) && days !== null) {
    ages.push({ days, text: t("dlg.activity_n_days", { count: days }) });
  }

  return (
    <div className="panel-section">
      <h3>
        <History size={16} />
        {t("set.versions_title")}
      </h3>
      <p>{t("set.versions_intro", { count: settings.kept })}</p>
      <SettingList>
        <SettingRow label={t("set.versions_kept")} htmlFor="versions-kept">
          <select
            id="versions-kept"
            value={String(settings.kept)}
            disabled={busy || saving}
            onChange={(e) =>
              void change("versions_set_kept", { kept: Number.parseInt(e.target.value, 10) })
            }
          >
            {kept.map((n) => (
              <option key={n} value={String(n)}>
                {n}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow label={t("set.versions_age")} htmlFor="versions-age">
          <select
            id="versions-age"
            value={ageValue(settings.max_age_days)}
            disabled={busy || saving}
            onChange={(e) =>
              void change("versions_set_max_age", { maxAgeDays: ageDays(e.target.value) })
            }
          >
            {ages.map((c) => (
              <option key={ageValue(c.days)} value={ageValue(c.days)}>
                {c.text}
              </option>
            ))}
          </select>
        </SettingRow>
      </SettingList>
      {settings.bytes_per_copy.length > 0 && (
        <ul className="versions-space">
          {settings.bytes_per_copy.map(([label, bytes]) => (
            <li key={label}>
              {t("set.versions_space", { copy: label, size: formatBytes(bytes) })}
            </li>
          ))}
        </ul>
      )}
      <p className="hint">{t("set.versions_hint")}</p>
      {error && <p className="hint is-error">{error}</p>}
    </div>
  );
}
