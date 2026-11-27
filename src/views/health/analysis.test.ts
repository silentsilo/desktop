import { describe, expect, it } from "vitest";
import { analyseHealth, offersTotp, plainHttp, summarise, type SiloHealth } from "./analysis";

/// A disk with plenty of room, so the space finding stays out of the way
/// of tests about passwords. Its own cases set it deliberately.
const HEADROOM = 2 * 1024 * 1024 * 1024;
import type { PasswordEntry } from "../../lib/types";

const NOW = 1_800_000_000_000;
const YEAR = 365 * 24 * 60 * 60 * 1000;

/** A silo with nothing wrong at its own level, so a test only sees the
 * findings its entries produce. */
const HEALTHY_SILO: SiloHealth = {
  backupConfigured: true,
  backupFailing: false,
  backupError: null,
  lastTestedAt: NOW,
  securityKeyCount: 2,
  recoveryCodeSet: true,
  freeBytes: 500 * 1024 * 1024 * 1024,
  headroomBytes: HEADROOM,
};

function entry(overrides: Partial<PasswordEntry> = {}): PasswordEntry {
  return {
    id: crypto.randomUUID(),
    service: "Example",
    username: "user@example.com",
    password: "8Kq!vRz2mNp#4Wd",
    url: "https://github.com",
    notes: "",
    category: "General",
    created_at: NOW,
    updated_at: NOW,
    totp_secret: "JBSWY3DPEHPK3PXP",
    ...overrides,
  };
}

function ids(findings: ReturnType<typeof analyseHealth>): string[] {
  return findings.map((f) => f.id);
}

describe("analyseHealth", () => {
  it("finds nothing wrong with a healthy silo", () => {
    expect(analyseHealth([entry()], HEALTHY_SILO, NOW)).toEqual([]);
  });

  it("flags an entry back on a password it had before", () => {
    const back = entry({
      password: "8Kq!vRz2mNp#4Wd",
      history: [{ saved_at: NOW - YEAR, password: "8Kq!vRz2mNp#4Wd" }],
    });
    const moved = entry({
      password: "wR7@tYu9zXc$2Lm",
      history: [{ saved_at: NOW - YEAR, password: "8Kq!vRz2mNp#4Wd" }],
    });
    const findings = analyseHealth([back], HEALTHY_SILO, NOW);
    expect(ids(findings)).toEqual(["reused-old"]);
    expect(analyseHealth([moved], HEALTHY_SILO, NOW)).toEqual([]);
  });

  it("groups the entries sharing a password", () => {
    const shared = "8Kq!vRz2mNp#4Wd";
    const findings = analyseHealth(
      [
        entry({ service: "A", password: shared }),
        entry({ service: "B", password: shared }),
        entry({ service: "C", password: "wR7@tYu9zXc$2Lm" }),
      ],
      HEALTHY_SILO,
      NOW,
    );
    const reused = findings.find((f) => f.id === "reused");
    expect(reused?.groups).toHaveLength(1);
    expect(reused?.groups?.[0]?.map((e) => e.service)).toEqual(["A", "B"]);
    expect(reused?.severity).toBe("high");
  });

  it("does not call a password reused because two entries have none", () => {
    const findings = analyseHealth(
      [
        entry({ type: "note", password: "", url: "", totp_secret: undefined }),
        entry({ type: "note", password: "", url: "", totp_secret: undefined, notes: "other" }),
      ],
      HEALTHY_SILO,
      NOW,
    );
    expect(ids(findings)).not.toContain("reused");
  });

  it("flags a weak password", () => {
    const findings = analyseHealth([entry({ password: "abc" })], HEALTHY_SILO, NOW);
    expect(ids(findings)).toContain("weak");
  });

  it("flags a password untouched for over two years", () => {
    const findings = analyseHealth(
      [entry({ updated_at: NOW - 3 * YEAR })],
      HEALTHY_SILO,
      NOW,
    );
    const stale = findings.find((f) => f.id === "stale");
    expect(stale?.entries).toHaveLength(1);
    expect(stale?.severity).toBe("medium");
  });

  it("leaves a password from last year alone", () => {
    const findings = analyseHealth([entry({ updated_at: NOW - YEAR })], HEALTHY_SILO, NOW);
    expect(ids(findings)).not.toContain("stale");
  });

  it("flags a login with a site but no two-factor code", () => {
    const findings = analyseHealth([entry({ totp_secret: undefined })], HEALTHY_SILO, NOW);
    expect(ids(findings)).toContain("no-totp");
  });

  it("asks for a two-factor code only where the site offers one", () => {
    expect(offersTotp("https://github.com/login")).toBe(true);
    expect(offersTotp("github.com")).toBe(true);
    expect(offersTotp("https://www.github.com")).toBe(true);
    expect(offersTotp("https://forum.example.com")).toBe(false);
    expect(offersTotp("")).toBe(false);
    const findings = analyseHealth(
      [entry({ totp_secret: undefined, url: "https://forum.example.com" })],
      HEALTHY_SILO,
      NOW,
    );
    expect(ids(findings)).not.toContain("no-totp");
  });

  it("does not ask a card or a note for a two-factor code", () => {
    const findings = analyseHealth(
      [entry({ type: "card", totp_secret: undefined })],
      HEALTHY_SILO,
      NOW,
    );
    expect(ids(findings)).not.toContain("no-totp");
  });

  it("reports entries stored twice", () => {
    const findings = analyseHealth([entry({ service: "Dup" }), entry({ service: "Dup" })], HEALTHY_SILO, NOW);
    const duplicates = findings.find((f) => f.id === "duplicates");
    expect(duplicates?.groups?.[0]).toHaveLength(2);
  });

  it("reports a missing recovery code as the most serious silo finding", () => {
    const findings = analyseHealth([], { ...HEALTHY_SILO, recoveryCodeSet: false }, NOW);
    expect(findings[0]?.id).toBe("no-recovery");
    expect(findings[0]?.fix).toBe("recovery");
  });

  it("reports a single enrolled key and no backup", () => {
    const findings = analyseHealth(
      [],
      { ...HEALTHY_SILO, backupConfigured: false, securityKeyCount: 1, freeBytes: null },
      NOW,
    );
    expect(ids(findings)).toEqual(["no-backup", "single-key"]);
  });

  it("reports a failing backup, and one never tested", () => {
    const failing = analyseHealth(
      [],
      { ...HEALTHY_SILO, backupFailing: true, backupError: "timed out", freeBytes: null },
      NOW,
    );
    expect(ids(failing)).toEqual(["backup-failing"]);
    expect(failing[0]!.detail).toContain("timed out");

    const untested = analyseHealth([], { ...HEALTHY_SILO, lastTestedAt: null, freeBytes: null }, NOW);
    expect(ids(untested)).toEqual(["backup-untested"]);
    const old = analyseHealth(
      [],
      { ...HEALTHY_SILO, lastTestedAt: NOW - YEAR, freeBytes: null },
      NOW,
    );
    expect(ids(old)).toEqual(["backup-untested"]);
  });

  it("puts the serious findings first", () => {
    const findings = analyseHealth(
      [entry({ password: "abc", totp_secret: undefined })],
      { ...HEALTHY_SILO, backupConfigured: false, freeBytes: null },
      NOW,
    );
    expect(findings.map((f) => f.severity)).toEqual(["high", "high", "info"]);
  });
});

describe("summarise", () => {
  it("counts findings by severity", () => {
    const findings = analyseHealth(
      [entry({ password: "abc", totp_secret: undefined })],
      { ...HEALTHY_SILO, backupConfigured: false, freeBytes: null },
      NOW,
    );
    expect(summarise(findings)).toEqual({ high: 2, medium: 0, info: 1 });
  });
});

describe("breached passwords", () => {
  it("are a high finding naming the entries and how often each was seen", () => {
    const leaked = entry({ service: "Leaky", password: "hunter2-but-long" });
    const fine = entry({ service: "Fine" });
    const findings = analyseHealth([leaked, fine], HEALTHY_SILO, NOW, new Map([[leaked.id, 206]]));
    const breached = findings.find((f) => f.id === "breached");
    expect(breached?.severity).toBe("high");
    expect(breached?.entries.map((e) => e.service)).toEqual(["Leaky"]);
    expect(breached?.seen?.get(leaked.id)).toBe(206);
    expect(summarise(findings).high).toBe(1);
  });

  it("are absent before a check", () => {
    const findings = analyseHealth([entry()], HEALTHY_SILO, NOW);
    expect(findings.some((f) => f.id === "breached")).toBe(false);
  });
});

describe("plain http", () => {
  it("names a site on the internet, not a device at home", () => {
    expect(plainHttp("http://forum.example.com/login")).toBe(true);
    expect(plainHttp("HTTP://user@shop.example.net:8080")).toBe(true);
    expect(plainHttp("https://example.com")).toBe(false);
    expect(plainHttp("example.com")).toBe(false);
    expect(plainHttp("http://192.168.1.1")).toBe(false);
    expect(plainHttp("http://10.0.0.5:8080")).toBe(false);
    expect(plainHttp("http://router.lan")).toBe(false);
    expect(plainHttp("http://nas.local")).toBe(false);
    expect(plainHttp("http://localhost:3000")).toBe(false);
    expect(plainHttp("http://printer")).toBe(false);
    expect(plainHttp("http://[fe80::1]")).toBe(false);
  });

  it("is a medium finding for logins only", () => {
    const plain = entry({ service: "Old forum", url: "http://forum.example.com" });
    const fine = entry({ service: "Fine", url: "https://github.com" });
    const findings = analyseHealth([plain, fine], HEALTHY_SILO, NOW);
    const found = findings.find((f) => f.id === "plain-http");
    expect(found?.severity).toBe("medium");
    expect(found?.entries.map((e) => e.service)).toEqual(["Old forum"]);
  });
});

describe("an unlock password", () => {
  it("is a second way in, so one key is not reported as the only one", () => {
    const one = { ...HEALTHY_SILO, securityKeyCount: 1 };
    expect(analyseHealth([], one, NOW).some((f) => f.id === "single-key")).toBe(true);
    expect(
      analyseHealth([], { ...one, passwordSet: true }, NOW).some((f) => f.id === "single-key"),
    ).toBe(false);
    expect(
      analyseHealth([], { ...HEALTHY_SILO, securityKeyCount: 0, passwordSet: true }, NOW).some(
        (f) => f.id === "single-key",
      ),
    ).toBe(false);
  });
});
