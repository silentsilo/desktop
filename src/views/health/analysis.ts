/**
 * What is wrong with what this silo holds.
 *
 * Everything in this module is computed on this machine from entries
 * already in memory; nothing here touches the network, and the checks that
 * matter most (the same password on twelve sites) need no help anyway. The
 * one check that does go out, against Have I Been Pwned, lives beside these
 * findings in the panel and runs only when its button is pressed.
 */

import { entryFingerprint } from "../../lib/passwordImport";
import { reusesOldPassword } from "../../lib/entryHistory";
import type { PasswordEntry } from "../../lib/types";
import { formatBytes } from "../../lib/format";
import { passwordStrength, typeOf } from "../passwords/util";
import { t } from "../../i18n";
import { TOTP_SITES } from "../../lib/twoFactorSites";

/** How much it matters. High is "fix this today". */
export type HealthSeverity = "high" | "medium" | "info";

/** Where the fix lives, for findings about the silo rather than an entry. */
export type HealthFix = "backup" | "keys" | "recovery" | "verify";

export type HealthFinding = {
  /** Stable key: the React key, and what the panel remembers as expanded. */
  id: string;
  severity: HealthSeverity;
  /** Getters below, so the text follows a language change without the
   * analysis running again. */
  title: string;
  /** What actually goes wrong, in one sentence. */
  detail: string;
  /** The entries this is about. Empty for findings about the silo itself. */
  entries: PasswordEntry[];
  /** Set when the entries only mean something in their groups: the point of
   * a reused password is which entries share it. */
  groups?: PasswordEntry[][];
  fix?: HealthFix;
  /** Times each entry's password was seen in breaches, for the breach finding. */
  seen?: ReadonlyMap<string, number>;
};

/** The parts of the silo's state that can be wrong on their own. */
export type SiloHealth = {
  backupConfigured: boolean;
  /** The last sync pass failed, with its reason when there is one. */
  backupFailing: boolean;
  backupError: string | null;
  /** Unix ms of the last backup test on this computer, or null for never.
   * Left out by an app that cannot test a backup, which skips the finding. */
  lastTestedAt?: number | null;
  securityKeyCount: number;
  /** The silo has an unlock password: a way in on every device, so a
   * single key is not the only one. Absent where the app has none. */
  passwordSet?: boolean;
  recoveryCodeSet: boolean;
  /** Room left where the silo lives, or null when the disk cannot be asked:
   * an unplugged drive, or a platform this build does not query. Null means
   * no warning, because inventing a reassuring number would be worse and
   * inventing an alarming one would cry wolf. */
  freeBytes: number | null;
  /** What the app insists on leaving free beyond whatever it writes. */
  headroomBytes: number;
};

/** How long a backup test counts as recent. */
const TEST_DUE_MS = 90 * 24 * 60 * 60 * 1000;

/** Old enough that the account has probably outlived the password. */
const STALE_MS = 2 * 365 * 24 * 60 * 60 * 1000;

/** `passwordStrength` scores 0 to 4; the bottom two are the ones worth
 * naming, and anything above reads as nagging. */
const WEAK_SCORE = 1;

const SEVERITY_ORDER: Record<HealthSeverity, number> = { high: 0, medium: 1, info: 2 };

/** Addresses on this side of the router: a password sent to them over
 *  http:// does not cross the internet, and many devices offer nothing
 *  else. */
function localHost(host: string): boolean {
  if (host === "localhost" || /\.(localhost|local|lan|home\.arpa|internal)$/.test(host)) {
    return true;
  }
  if (host.startsWith("[")) return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!ip) return !host.includes(".");
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

/** Whether a login's address sends its password unencrypted: `http://` to
 *  a host on the internet. */
export function plainHttp(url: string): boolean {
  const match = /^\s*http:\/\/([^/?#]+)/i.exec(url);
  if (!match) return false;
  const host = match[1]!.replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase();
  return !localHost(host);
}

/** Whether the site behind an address offers two-factor codes: its host,
 *  or a domain it is under, is on the 2fa.directory list the app carries. */
export function offersTotp(url: string): boolean {
  const match = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)/i.exec(url);
  if (!match) return false;
  const host = match[1]!.replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase();
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    if (TOTP_SITES.has(labels.slice(i).join("."))) return true;
  }
  return false;
}

function byService(a: PasswordEntry, b: PasswordEntry): number {
  return a.service.localeCompare(b.service);
}

/** Groups entries by a key, keeping only the keys that landed more than one. */
function collide(
  entries: PasswordEntry[],
  key: (entry: PasswordEntry) => string | null,
): PasswordEntry[][] {
  const buckets = new Map<string, PasswordEntry[]>();
  for (const entry of entries) {
    const k = key(entry);
    if (k === null) continue;
    const bucket = buckets.get(k);
    if (bucket) bucket.push(entry);
    else buckets.set(k, [entry]);
  }
  return [...buckets.values()]
    .filter((group) => group.length > 1)
    .map((group) => [...group].sort(byService))
    .sort((a, b) => b.length - a.length);
}

export function analyseHealth(
  entries: PasswordEntry[],
  silo: SiloHealth,
  now: number = Date.now(),
  /** From the last breach check: entry id to times seen. Only entries not
   * changed since the check, so a fixed password drops out at once. */
  breached: ReadonlyMap<string, number> = new Map(),
): HealthFinding[] {
  const findings: HealthFinding[] = [];

  const exposed = entries.filter((e) => e.password && breached.has(e.id)).sort(byService);
  if (exposed.length > 0) {
    const passwords = new Set(exposed.map((e) => e.password)).size;
    findings.push({
      id: "breached",
      severity: "high",
      get title() {
        return t("dlg.health_breached_title", { count: passwords });
      },
      get detail() {
        return t("dlg.health_breached_detail");
      },
      entries: exposed,
      seen: breached,
    });
  }

  const reused = collide(entries, (e) => (e.password ? `pw:${e.password}` : null));
  if (reused.length > 0) {
    const affected = reused.flat();
    findings.push({
      id: "reused",
      severity: "high",
      get title() {
        return t("dlg.health_reused_title", { count: reused.length });
      },
      get detail() {
        return t("dlg.health_reused_detail");
      },
      entries: affected,
      groups: reused,
    });
  }

  const backToOld = entries.filter(reusesOldPassword).sort(byService);
  if (backToOld.length > 0) {
    findings.push({
      id: "reused-old",
      severity: "medium",
      get title() {
        return t("dlg.health_reused_old_title", { count: backToOld.length });
      },
      get detail() {
        return t("dlg.health_reused_old_detail");
      },
      entries: backToOld,
    });
  }

  // A protected entry is held without its secrets, which would make two of
  // them look alike.
  const duplicates = collide(
    entries.filter((e) => !e.withheld),
    entryFingerprint,
  );
  if (duplicates.length > 0) {
    findings.push({
      id: "duplicates",
      severity: "info",
      get title() {
        return t("dlg.health_duplicates_title", { count: duplicates.length });
      },
      get detail() {
        return t("dlg.health_duplicates_detail");
      },
      entries: duplicates.flat(),
      groups: duplicates,
    });
  }

  const weak = entries
    .filter((e) => e.password && passwordStrength(e.password).score <= WEAK_SCORE)
    .sort(byService);
  if (weak.length > 0) {
    findings.push({
      id: "weak",
      severity: "high",
      get title() {
        return t("dlg.health_weak_title", { count: weak.length });
      },
      get detail() {
        return t("dlg.health_weak_detail");
      },
      entries: weak,
    });
  }

  const stale = entries
    .filter((e) => typeOf(e) === "login" && e.password && now - e.updated_at > STALE_MS)
    .sort((a, b) => a.updated_at - b.updated_at);
  if (stale.length > 0) {
    findings.push({
      id: "stale",
      severity: "medium",
      get title() {
        return t("dlg.health_stale_title", { count: stale.length });
      },
      get detail() {
        return t("dlg.health_stale_detail");
      },
      entries: stale,
    });
  }

  const plain = entries
    .filter((e) => typeOf(e) === "login" && e.password && plainHttp(e.url))
    .sort(byService);
  if (plain.length > 0) {
    findings.push({
      id: "plain-http",
      severity: "medium",
      get title() {
        return t("dlg.health_http_title", { count: plain.length });
      },
      get detail() {
        return t("dlg.health_http_detail");
      },
      entries: plain,
    });
  }

  const noTotp = entries
    .filter(
      (e) => typeOf(e) === "login" && e.password && !e.totp_secret && offersTotp(e.url),
    )
    .sort(byService);
  if (noTotp.length > 0) {
    findings.push({
      id: "no-totp",
      severity: "info",
      get title() {
        return t("dlg.health_no_totp_title", { count: noTotp.length });
      },
      get detail() {
        return t("dlg.health_no_totp_detail");
      },
      entries: noTotp,
    });
  }

  if (!silo.recoveryCodeSet) {
    findings.push({
      id: "no-recovery",
      severity: "high",
      get title() {
        return t("dlg.health_no_recovery_title");
      },
      get detail() {
        return t("dlg.health_no_recovery_detail");
      },
      entries: [],
      fix: "recovery",
    });
  }

  // With an unlock password, losing the one key still leaves a way in on
  // every device, so "only one key" would be untrue.
  if (silo.securityKeyCount <= 1 && !silo.passwordSet) {
    findings.push({
      id: "single-key",
      severity: "medium",
      get title() {
        return silo.securityKeyCount === 1
          ? t("dlg.health_one_key_title")
          : t("dlg.health_no_key_title");
      },
      get detail() {
        return t("dlg.health_spare_key_detail");
      },
      entries: [],
      fix: "keys",
    });
  }

  if (!silo.backupConfigured) {
    findings.push({
      id: "no-backup",
      severity: "high",
      get title() {
        return t("dlg.health_no_backup_title");
      },
      get detail() {
        return t("dlg.health_no_backup_detail");
      },
      entries: [],
      fix: "backup",
    });
  } else if (silo.backupFailing) {
    findings.push({
      id: "backup-failing",
      severity: "high",
      get title() {
        return t("dlg.health_backup_failing_title");
      },
      get detail() {
        return silo.backupError
          ? t("dlg.health_backup_failing_error", { error: silo.backupError })
          : t("dlg.health_backup_failing_detail");
      },
      entries: [],
      fix: "backup",
    });
  }

  if (
    silo.backupConfigured &&
    silo.lastTestedAt !== undefined &&
    (silo.lastTestedAt === null || now - silo.lastTestedAt > TEST_DUE_MS)
  ) {
    findings.push({
      id: "backup-untested",
      severity: "info",
      get title() {
        return silo.lastTestedAt === null
          ? t("dlg.health_untested_never_title")
          : t("dlg.health_untested_old_title");
      },
      get detail() {
        return t("dlg.health_untested_detail");
      },
      entries: [],
      fix: "verify",
    });
  }

  // A silo is an encrypted copy, so everything entering it is written twice,
  // and fetching what another device stored writes here too. A full disk
  // stops both partway through. Worth saying before someone drops a folder
  // on the window rather than after.
  if (silo.freeBytes !== null && silo.freeBytes < silo.headroomBytes) {
    const critical = silo.freeBytes < silo.headroomBytes / 4;
    const free = silo.freeBytes;
    findings.push({
      id: "low-disk-space",
      severity: critical ? "high" : "medium",
      get title() {
        return critical ? t("dlg.health_disk_full_title") : t("dlg.health_disk_low_title");
      },
      get detail() {
        return t("dlg.health_disk_detail", { free: formatBytes(free) });
      },
      entries: [],
    });
  }

  return findings.sort((a, b) => {
    const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    return bySeverity !== 0 ? bySeverity : b.entries.length - a.entries.length;
  });
}

export type HealthSummary = { high: number; medium: number; info: number };

export function summarise(findings: HealthFinding[]): HealthSummary {
  return {
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    info: findings.filter((f) => f.severity === "info").length,
  };
}
