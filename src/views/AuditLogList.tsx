import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  CirclePlus,
  Copy,
  Dot,
  Download,
  ExternalLink,
  Eye,
  FileDown,
  FilePlus,
  FileText,
  FileUp,
  Globe,
  History,
  KeyRound,
  Laptop,
  LifeBuoy,
  Lock,
  LockOpen,
  Pencil,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  SquareTerminal,
  Timer,
  Trash,
  Trash2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { save as saveFileDialog } from "../lib/dialog";
import { formatAppError } from "../lib/errors";
import {
  byDay,
  describe,
  KIND_CODES,
  KIND_LABELS,
  type ActivityIcon,
  type ActivityKind,
} from "../lib/activityEvents";
import { IconSearch } from "../ui/Icons";
import type { AuditEntry, AuditLog, AuditPage } from "../lib/types";
import { t, useLocale } from "../i18n";

type Props = {
  devices: { id: string; label: string | null; system_name: string | null }[];
  /** An organisation's log: read only when asked, since it takes a key. */
  needsKey?: boolean;
};

/** Rows fetched at a time. */
const PAGE = 100;

const ICONS: Record<ActivityIcon, LucideIcon> = {
  unlock: LockOpen,
  lock: Lock,
  refused: ShieldAlert,
  show: Eye,
  copy: Copy,
  code: Timer,
  browser: Globe,
  app: AppWindow,
  ssh: SquareTerminal,
  create: CirclePlus,
  edit: Pencil,
  delete: Trash2,
  restore: History,
  import: FileDown,
  export: FileUp,
  file: FileText,
  "file-out": ExternalLink,
  "file-add": FilePlus,
  trash: Trash,
  key: KeyRound,
  recovery: LifeBuoy,
  rotate: RefreshCw,
  log: ScrollText,
  device: Laptop,
  repair: Wrench,
  other: Dot,
};

const KINDS = Object.keys(KIND_LABELS) as ActivityKind[];

function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** What the log cannot vouch for, said above it: holes, breaks, parts left
 * out, parts nothing proves, records that do not open, copies not read. */
export function logWarnings(log: AuditLog, nameOf: (id: string) => string): string[] {
  const warnings: string[] = [];
  for (const trail of log.devices) {
    const missing =
      trail.missing_events.reduce((sum, [from, to]) => sum + (to - from + 1), 0) +
      trail.missing_segments.length;
    if (missing > 0) {
      warnings.push(t("set.log_missing", { device: nameOf(trail.device) }));
    }
    if (trail.broken_segments.length > 0) {
      warnings.push(
        t("set.log_broken", {
          device: nameOf(trail.device),
          count: trail.broken_segments.length,
        }),
      );
    }
    if (trail.refused_segments.length > 0) {
      warnings.push(
        t("set.log_refused", {
          device: nameOf(trail.device),
          count: trail.refused_segments.length,
        }),
      );
    }
    if (trail.unproven_segments.length > 0) {
      warnings.push(t("set.log_unproven", { device: nameOf(trail.device) }));
    }
  }
  if (log.unreadable > 0) {
    warnings.push(t("set.log_unreadable", { count: log.unreadable }));
  }
  if (log.copies_unread.length > 0) {
    warnings.push(t("set.log_not_read", { copies: log.copies_unread.join(", ") }));
  }
  return warnings;
}

/** Under a row: the device, the key, the details, and a mark on a record
 * nothing proves this silo wrote. */
export function rowMeta(
  e: AuditEntry,
  device: string,
  via: string | null | undefined,
  details: string[],
): string[] {
  return [
    device,
    ...(via ? [via] : []),
    ...details,
    ...(e.unproven ? [t("set.log_unproven_mark")] : []),
  ];
}

/**
 * The silo's activity log, read from this computer and every copy, newest
 * first and by day. Says what is missing rather than leaving it out
 * silently: a hole in a device's run is what a reader of a log most needs
 * to see. Searching and filtering run in Rust, over the whole log.
 */
export function AuditLogList({ devices, needsKey = false }: Props) {
  useLocale();
  const [log, setLog] = useState<AuditPage | null>(null);
  const [loading, setLoading] = useState(!needsKey);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<ActivityKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The copies are still being read after a page from this computer.
  const [checking, setChecking] = useState(false);
  // Answers for a search typed since are dropped.
  const asked = useRef(0);
  // What the shown page was read with, and what is typed and chosen now:
  // the debounce reads these when it fires, not what it saw when set.
  const [shownFor, setShownFor] = useState<{
    search: string;
    kind: ActivityKind | null;
  }>({
    search: "",
    kind: null,
  });
  const current = useRef({ search, kind });
  current.current = { search, kind };
  const debounce = useRef<number | undefined>(undefined);

  const nameOf = useCallback(
    (id: string) => {
      const device = devices.find((d) => d.id === id);
      return device?.label || device?.system_name || t("set.log_device", { id: id.slice(0, 8) });
    },
    [devices],
  );

  /** A page from Rust: the first one after reading every copy again
   * (`refresh`), or the next from the read already held. */
  const fetchPage = useCallback(
    async (
      refresh: boolean,
      offset: number,
      term: string,
      filter: ActivityKind | null,
      append: boolean,
    ) => {
      const ticket = ++asked.current;
      setLoading(true);
      setError(null);
      const ask = (again: boolean, from: number) =>
        invoke<AuditPage>("audit_read", {
          refresh: again,
          offset: from,
          limit: PAGE,
          search: term,
          kinds: filter ? KIND_CODES[filter] : null,
        });
      try {
        let page: AuditPage;
        let adding = append;
        try {
          page = await ask(refresh, offset);
        } catch (e) {
          if (refresh) throw e;
          // The held read went with a lock or a switch. An organisation's
          // takes a key to read again, which needs the person's click: back
          // to the button that asks for it.
          if (needsKey) {
            if (ticket === asked.current) setLog(null);
            throw e;
          }
          // Read again from the top: events may have come in since, and
          // what is shown would no longer line up with the new offsets.
          page = await ask(true, 0);
          adding = false;
        }
        if (ticket !== asked.current) return;
        setLog((prev) =>
          adding && prev ? { ...page, entries: [...prev.entries, ...page.entries] } : page,
        );
        setShownFor({ search: term, kind: filter });
        if (refresh) setChecking(true);
      } catch (e) {
        if (ticket === asked.current) setError(formatAppError(e));
      } finally {
        if (ticket === asked.current) setLoading(false);
      }
    },
    [needsKey],
  );

  const load = useCallback(
    () => fetchPage(true, 0, search, kind, false),
    [fetchPage, search, kind],
  );

  useEffect(() => {
    if (!needsKey) void fetchPage(true, 0, "", null, false);
    // What was read stays in Rust only while the page is open.
    return () => {
      void invoke("audit_read_close").catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsKey]);

  // The copies answered: the same view again, from the fuller read.
  useEffect(() => {
    const unlisten = listen("audit-copies-read", () => {
      setChecking(false);
      const now = current.current;
      void fetchPage(false, 0, now.search, now.kind, false);
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, [fetchPage]);

  // A search runs in Rust over the whole log, a moment after the typing
  // stops; a filter at once. Either one made while the first read was
  // still running is applied when it lands.
  useEffect(() => {
    if (!log || (shownFor.search === search && shownFor.kind === kind)) return;
    window.clearTimeout(debounce.current);
    debounce.current = window.setTimeout(() => {
      const now = current.current;
      void fetchPage(false, 0, now.search, now.kind, false);
    }, 250);
    return () => window.clearTimeout(debounce.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, log === null]);

  const chooseKind = (next: ActivityKind | null) => {
    setKind(next);
    window.clearTimeout(debounce.current);
    if (log) void fetchPage(false, 0, search, next, false);
  };

  const entries = useMemo(() => log?.entries ?? [], [log]);
  const days = useMemo(() => byDay(entries), [entries]);

  const exportAs = async (format: "csv" | "jsonl") => {
    setNotice(null);
    try {
      const path = await saveFileDialog({
        defaultPath: format === "csv" ? "activity-log.csv" : "activity-log.jsonl",
        filters: [
          format === "csv"
            ? { name: "CSV", extensions: ["csv"] }
            : { name: "JSON lines", extensions: ["jsonl"] },
        ],
      });
      if (!path) return;
      const count = await invoke<number>("audit_export", { path, format });
      setNotice(t("set.log_exported", { count }));
    } catch (e) {
      setNotice(t("set.log_export_failed", { reason: formatAppError(e) }));
    }
  };

  const warnings = log ? logWarnings(log, nameOf) : [];

  const row = (e: AuditEntry) => {
    const d = describe(e);
    const Icon = ICONS[d.icon];
    // Who did it, every row: the device, and the key it was unlocked with.
    const meta = rowMeta(e, nameOf(e.device), d.via, d.details);
    return (
      <li key={`${e.device}-${e.i}`} className={`activity-row is-${d.tone}`}>
        <span className="activity-icon" aria-hidden>
          <Icon size={15} />
        </span>
        <span className="activity-body">
          <span className="activity-summary">
            {d.before}
            {d.object && <strong>{d.object}</strong>}
            {d.after}
            {e.n && e.n > 1 ? <span className="activity-times"> ×{e.n}</span> : null}
          </span>
          {meta.length > 0 && <span className="activity-meta">{meta.join(" · ")}</span>}
        </span>
        <time className="activity-time" dateTime={new Date(e.t).toISOString()}>
          {timeOf(e.t)}
        </time>
      </li>
    );
  };

  return (
    <div className="activity-log">
      <div className="activity-toolbar">
        <div className="search-input-wrapper">
          <span className="search-icon">
            <IconSearch size={16} />
          </span>
          <input
            type="text"
            placeholder={t("set.log_search")}
            aria-label={t("set.log_search_label")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="activity-export">
          <button
            type="button"
            className="btn-secondary"
            disabled={!log || log.total === 0}
            onClick={() => void exportAs("csv")}
            data-tooltip={t("set.log_export_csv")}
          >
            <Download size={14} />
            CSV
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={!log || log.total === 0}
            onClick={() => void exportAs("jsonl")}
            data-tooltip={t("set.log_export_json")}
          >
            <Download size={14} />
            JSON
          </button>
        </div>
      </div>

      <div className="activity-filters" role="group" aria-label={t("set.log_filters")}>
        <button
          type="button"
          className={`activity-chip${kind === null ? " is-on" : ""}`}
          aria-pressed={kind === null}
          onClick={() => chooseKind(null)}
        >
          {t("set.log_all")}
        </button>
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className={`activity-chip${kind === k ? " is-on" : ""}`}
            aria-pressed={kind === k}
            onClick={() => chooseKind(k)}
          >
            {KIND_LABELS[k]}
          </button>
        ))}
        {log && (
          <span className="activity-count">
            {search.trim() || kind
              ? t("set.log_matched", { matched: log.matched, total: log.total })
              : t("set.log_events", { count: log.total })}
          </span>
        )}
      </div>

      {checking && (
        <p className="hint activity-checking" role="status">
          <span className="spinner" aria-hidden />
          {t("set.log_checking_copies")}
        </p>
      )}
      {!checking && warnings.length > 0 && (
        <div className="activity-warnings" role="status">
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </div>
      )}
      {error && (
        <p className="hint is-error" role="status">
          {error}
        </p>
      )}
      {notice && <p className="hint">{notice}</p>}
      {loading && !log && <p className="hint">{t("set.log_reading")}</p>}
      {needsKey && !log && !loading && (
        <div className="activity-empty">
          <p>{t("set.log_needs_key")}</p>
          <button className="btn-primary" type="button" onClick={() => void load()}>
            {t("set.log_read")}
          </button>
        </div>
      )}
      {!needsKey && !log && !loading && error && (
        <div className="activity-empty">
          <button className="btn-primary" type="button" onClick={() => void load()}>
            {t("set.log_retry")}
          </button>
        </div>
      )}
      {log && entries.length === 0 && !loading && (
        <p className="activity-empty">
          {search.trim() || kind ? t("set.log_no_match") : t("set.log_nothing")}
        </p>
      )}

      {days.map((day) => (
        <section key={day.label} className="activity-day">
          <h4 className="activity-day-label">{day.label}</h4>
          <ul className="activity-list">{day.events.map(row)}</ul>
        </section>
      ))}

      {log && entries.length < log.matched && (
        <div className="activity-more">
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => void fetchPage(false, entries.length, search, kind, true)}
          >
            {t("set.log_older")}
          </button>
        </div>
      )}
    </div>
  );
}
