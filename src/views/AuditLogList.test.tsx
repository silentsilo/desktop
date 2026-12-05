import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { logWarnings, rowMeta } from "./AuditLogList";
import type { AuditEntry, AuditLog, AuditTrail } from "../lib/types";

const trail = (more: Partial<AuditTrail>): AuditTrail => ({
  device: "d1",
  events: 3,
  missing_events: [],
  missing_segments: [],
  broken_segments: [],
  unproven_segments: [],
  refused_segments: [],
  ...more,
});

const log = (devices: AuditTrail[]): AuditLog => ({
  entries: [],
  devices,
  unreadable: 0,
  copies_unread: [],
});

const name = () => "Laptop";

describe("what the activity log cannot vouch for", () => {
  it("says nothing over a log every part of which is proven", () => {
    expect(logWarnings(log([trail({})]), name)).toEqual([]);
  });

  it("names the parts storage wrote and left out", () => {
    const said = logWarnings(log([trail({ refused_segments: [2, 5] })]), name);
    expect(said).toEqual([
      "2 parts of the log from Laptop were not written by this silo's devices and are left out.",
    ]);
  });

  it("names the parts nothing proves, and marks their rows", () => {
    const said = logWarnings(log([trail({ unproven_segments: [0] })]), name);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Nothing proves that some records from Laptop");

    const entry: AuditEntry = { device: "d1", what: "Unlocked", i: 0, t: 0, c: 1 };
    expect(rowMeta({ ...entry, unproven: true }, "Laptop", undefined, [])).toEqual([
      "Laptop",
      "without proof",
    ]);
    expect(rowMeta(entry, "Laptop", "YubiKey", [])).toEqual(["Laptop", "YubiKey"]);
  });
});
