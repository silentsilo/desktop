import { formatBytes } from "./format";
import type { SeedProgress, StoreConfigView } from "./types";
import { CLOUD_NAME } from "./cloud";
import { t } from "../i18n";

/**
 * One place this silo backs up to, as the backend reports it.
 *
 * The three numbers are what turn a list of connections into a list of
 * copies: a copy is not on or off, it has an age and a backlog.
 */
export type BackupTargetView = {
  id: string;
  label: string;
  config: StoreConfigView;
  /** Unix seconds of the last pass this target took everything, 0 if never. */
  last_success: number;
  /** Changes this target has not received. */
  ops_behind: number;
  /** Files this target does not have yet. Absent from older backends. */
  blobs_behind?: number;
  /** Seconds until sync tries again, 0 when it is due now. */
  retry_in: number;
  /** The app never sends this one a delete, so it grows for ever. */
  archive: boolean;
};

/** A device of the silo and the destinations it writes to, by id. */
export type IslandDevice = {
  name: string;
  this_device: boolean;
  copies: string[];
};

/**
 * Where to fill destination `to` from: the most recently written ordinary
 * destination other than it, or a never-delete one when nothing else is
 * left, since that keeps what was deleted. Null when there is no other.
 */
export function fillSource(list: BackupTargetView[], to: string): BackupTargetView | null {
  const others = list.filter((target) => target.id !== to);
  const newest = (targets: BackupTargetView[]) =>
    targets.reduce<BackupTargetView | null>(
      (best, target) => (!best || target.last_success > best.last_success ? target : best),
      null,
    );
  return newest(others.filter((target) => !target.archive)) ?? newest(others);
}

/**
 * One line per device of an island warning: who, and where it writes, or
 * that it writes to none of this computer's destinations.
 */
export function islandLines(devices: IslandDevice[], names: (ids: string[]) => string[]): string[] {
  return devices.map((device) => {
    const who = device.this_device ? t("backup.island_this_computer") : device.name || t("backup.island_unnamed");
    const where = names(device.copies);
    return where.length > 0
      ? t("backup.island_device", { device: who, where: where.join(", ") })
      : t("backup.island_device_none", { device: who });
  });
}

/** What a place reports about resisting deletion, asked before it is trusted. */
export type Protection = {
  versioning: boolean;
  object_lock: boolean;
};

/**
 * What to tell someone who has just asked for a place to be append-only.
 *
 * Empty when there is nothing to warn about. The two cases are different and
 * both matter: object lock means the storage itself refuses a delete, while
 * versioning alone means a delete is accepted and the old version stays
 * readable, so revoking a key looks like it worked when it did not.
 */
export function protectionWarning(p: Protection | null, archive: boolean): string {
  if (!archive || !p) return "";
  if (p.object_lock) return "";
  if (p.versioning) return t("backup.protection_versioning_only");
  return t("backup.protection_none");
}

/**
 * How worried to be about one copy.
 *
 * "never" is separate from "stale" because they need different sentences: a
 * copy that has never been written is a setup problem, and one that was fine
 * a month ago is a disk somebody has to go and plug in.
 */
export type CopyHealth = "current" | "behind" | "stale" | "never";

/** A week without a successful write is when a copy stops counting as one. */
export const STALE_AFTER_SECONDS = 7 * 24 * 60 * 60;

/**
 * A duration as a person would say it, coarse on purpose.
 *
 * "47 days ago" is the sentence someone can act on. "1,139 hours ago" is the
 * same fact with the decision removed.
 */
export function describeDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s <= 1 ? t("backup.duration_moment") : t("backup.duration_seconds", { count: s });
  const minutes = Math.round(s / 60);
  if (minutes < 60) return t("backup.duration_minutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("backup.duration_hours", { count: hours });
  const days = Math.round(hours / 24);
  if (days < 30) return t("backup.duration_days", { count: days });
  const months = Math.round(days / 30);
  if (months < 12) return t("backup.duration_months", { count: months });
  const years = Math.round(months / 12);
  return t("backup.duration_years", { count: years });
}

export type CopyState = {
  health: CopyHealth;
  /** The one line that goes next to the name. */
  headline: string;
  /** The supporting fact, or empty when the headline already said it. */
  detail: string;
};

/**
 * What to say about one copy, given the clock.
 *
 * `now` is passed in rather than read here so this is testable and so a list
 * of copies renders against a single instant instead of drifting row by row.
 */
export function copyState(target: BackupTargetView, nowSeconds: number): CopyState {
  const behind = target.ops_behind;
  const files = target.blobs_behind ?? 0;
  const retry =
    target.retry_in > 0
      ? t("backup.copy_next_attempt", { duration: describeDuration(target.retry_in) })
      : "";

  if (target.last_success === 0) {
    return {
      health: "never",
      headline: t("backup.copy_never"),
      detail: retry || t("backup.copy_never_detail"),
    };
  }

  const age = Math.max(0, nowSeconds - target.last_success);
  // Each headline below doubles as a sentence in the detail, with a full stop.
  const lastWritten = t("backup.copy_last_written", { duration: describeDuration(age) });
  const filesBehind = t("backup.copy_files_behind", { count: files });
  const changesBehind = t("backup.copy_changes_behind", { count: behind });
  const ago = `${lastWritten}.`;
  const backlog = [files > 0 ? `${filesBehind}.` : "", behind > 0 ? `${changesBehind}.` : ""]
    .filter(Boolean)
    .join(" ");

  // Once a copy has gone stale the age is the headline, whatever the backlog
  // says. A disk unplugged since spring being "3 changes behind" invites
  // reading it as nearly fine, and the small number is the wrong end of the
  // problem.
  if (age >= STALE_AFTER_SECONDS) {
    return {
      health: "stale",
      headline: lastWritten,
      detail: [backlog, retry].filter(Boolean).join(" "),
    };
  }

  // Files lead: a change that has not gone out is a name and a size, a
  // file that has not gone out is the thing itself.
  if (files > 0 || behind > 0) {
    return {
      health: "behind",
      headline: files > 0 ? filesBehind : changesBehind,
      detail: [files > 0 && behind > 0 ? t("backup.copy_changes_too", { count: behind }) : "", ago, retry]
        .filter(Boolean)
        .join(" "),
    };
  }

  return { health: "current", headline: t("backup.copy_current"), detail: ago };
}

/**
 * How many of the listed places actually hold a copy right now.
 *
 * Counted rather than assumed from the number of targets: 3-2-1 is a practice
 * and the whole point of the panel is that believing you have three copies
 * when one has been unplugged since spring is the failure mode.
 */
export function currentCopies(targets: BackupTargetView[], nowSeconds: number): number {
  return targets.filter((target) => copyState(target, nowSeconds).health === "current").length;
}

/**
 * The line under a running fill.
 *
 * Both counts, because neither alone is enough: the object count stands
 * still for the minutes one large blob takes, and the bytes alone hide that
 * a thousand small records are what is left.
 */
export function seedHeadline(p: SeedProgress): string {
  const objects = { done: p.objects_done, count: p.objects_total };
  if (p.bytes_total <= 0) return t("backup.seed_progress", objects);
  // Rounded, a few MB of records left reads as "1.2 GB of 1.2 GB" while
  // hundreds of items still go across.
  if (onlySmallLeft(p)) {
    return t("backup.seed_progress_small_left", { ...objects, size: formatBytes(p.bytes_total) });
  }
  return t("backup.seed_progress_bytes", {
    ...objects,
    bytesDone: formatBytes(p.bytes_done),
    bytesTotal: formatBytes(p.bytes_total),
  });
}

/** Items still to go, and less than 1% of the bytes with them. */
function onlySmallLeft(p: SeedProgress): boolean {
  return (
    p.objects_done < p.objects_total &&
    p.bytes_total > 0 &&
    p.bytes_total - p.bytes_done < p.bytes_total / 100
  );
}

/**
 * The same thing in the width of a button, where one number is all there is
 * room for. The bytes while they move, since a large object holds the count
 * still; the items once every byte is across and small ones are left.
 */
export function seedLabel(p: SeedProgress): string {
  if (p.bytes_total <= 0 || onlySmallLeft(p) || p.bytes_done >= p.bytes_total) {
    return t("backup.seed_label", { done: p.objects_done, total: p.objects_total });
  }
  return t("backup.seed_label", {
    done: formatBytes(p.bytes_done),
    total: formatBytes(p.bytes_total),
  });
}

/**
 * What one object costs in time, as bytes: the requests around it. On a
 * provider that takes several calls per object, hundreds of small records
 * are minutes of work that the bytes alone would call done.
 */
const OBJECT_WEIGHT = 4 * 1024 * 1024;

/**
 * How far along the bar is, 0 to 100.
 *
 * Bytes and objects together: the bytes move during a large object, and
 * each object adds its own cost, so the bar cannot reach the end while
 * small objects are still going across. An object skipped or failed is
 * credited whole when it is done with, so the bar ends where the count does.
 */
export function seedPercent(p: SeedProgress): number {
  const bytes = Math.max(0, p.bytes_total);
  const done = Math.min(p.bytes_done, bytes) + p.objects_done * OBJECT_WEIGHT;
  const total = bytes + p.objects_total * OBJECT_WEIGHT;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (done / total) * 100));
}

/** A short phrase naming where a target points, for the row's title. */
export function whereIs(config: StoreConfigView): string {
  switch (config.kind) {
    case "s3":
      return config.prefix ? `${config.bucket}/${config.prefix}` : config.bucket;
    case "folder":
      return config.path;
    case "web-dav":
      return config.url;
    case "sftp":
      return `${config.username}@${config.host}`;
    case "icloud":
      return `iCloud Drive, ${config.folder}`;
    default:
      return CLOUD_NAME[config.kind];
  }
}
