import { describe, expect, it } from "vitest";
import {
  copyState,
  currentCopies,
  describeDuration,
  fillSource,
  islandLines,
  protectionWarning,
  seedHeadline,
  seedLabel,
  seedPercent,
  type BackupTargetView,
} from "./copies";
import type { SeedProgress } from "./types";

const NOW = 1_800_000_000;

function target(over: Partial<BackupTargetView> = {}): BackupTargetView {
  return {
    id: "t1",
    label: "Bucket",
    config: { kind: "folder", path: "/backup" } as BackupTargetView["config"],
    last_success: NOW,
    ops_behind: 0,
    retry_in: 0,
    archive: false,
    ...over,
  };
}

describe("describeDuration", () => {
  it("says it the way a person would", () => {
    expect(describeDuration(0)).toBe("a moment");
    expect(describeDuration(45)).toBe("45 seconds");
    expect(describeDuration(60)).toBe("a minute");
    expect(describeDuration(3600)).toBe("an hour");
    expect(describeDuration(47 * 24 * 3600)).toBe("2 months");
  });

  it("never reports a negative age", () => {
    // A target written a second into the future is a clock that disagrees
    // with itself, not a copy that will exist tomorrow.
    expect(describeDuration(-500)).toBe("a moment");
  });
});

describe("copyState", () => {
  it("calls a copy that has everything up to date", () => {
    const state = copyState(target({ last_success: NOW - 120 }), NOW);
    expect(state.health).toBe("current");
    expect(state.detail).toBe("Last written 2 minutes ago.");
  });

  it("does not call a copy up to date while a file has not reached it", () => {
    const state = copyState(target({ last_success: NOW - 120, blobs_behind: 1 }), NOW);
    expect(state.health).toBe("behind");
    expect(state.headline).toBe("1 file not there yet");

    const both = copyState(target({ last_success: NOW - 120, blobs_behind: 2, ops_behind: 3 }), NOW);
    expect(both.headline).toBe("2 files not there yet");
    expect(both.detail).toBe("3 changes too. Last written 2 minutes ago.");
  });

  it("separates never written from long unwritten", () => {
    expect(copyState(target({ last_success: 0 }), NOW).health).toBe("never");
    expect(copyState(target({ last_success: NOW - 47 * 24 * 3600 }), NOW).health).toBe("stale");
  });

  it("leads with the age once a copy has gone stale, backlog or not", () => {
    // A disk unplugged since spring is not "3 changes behind", it is a copy
    // that stopped being one. Saying the small number first would let
    // someone read it as nearly fine.
    const state = copyState(
      target({ last_success: NOW - 60 * 24 * 3600, ops_behind: 3 }),
      NOW,
    );
    expect(state.health).toBe("stale");
    expect(state.headline).toBe("Last written 2 months ago");
    expect(state.detail).toBe("3 changes not there yet.");
  });

  it("mentions the wait only while there is one", () => {
    const waiting = copyState(target({ ops_behind: 2, retry_in: 600 }), NOW);
    expect(waiting.detail).toContain("Next attempt in 10 minutes.");
    const due = copyState(target({ ops_behind: 2, retry_in: 0 }), NOW);
    expect(due.detail).not.toContain("Next attempt");
  });
});

describe("currentCopies", () => {
  it("counts only the ones that actually hold everything now", () => {
    const targets = [
      target({ id: "a" }),
      target({ id: "b", last_success: NOW - 90 * 24 * 3600 }),
      target({ id: "c", ops_behind: 4 }),
    ];
    expect(currentCopies(targets, NOW)).toBe(1);
  });
});

describe("protectionWarning", () => {
  it("says nothing when the bucket really does refuse deletes", () => {
    expect(protectionWarning({ versioning: true, object_lock: true }, true)).toBe("");
  });

  it("calls out versioning without object lock, because it looks like protection", () => {
    // A delete on a versioned bucket succeeds and leaves the old version
    // readable, so revoking a key appears to have worked when it has not.
    const warning = protectionWarning({ versioning: true, object_lock: false }, true);
    expect(warning).toContain("revoking a key");
  });

  it("warns when the place reports nothing at all", () => {
    expect(protectionWarning({ versioning: false, object_lock: false }, true)).toContain(
      "no object lock",
    );
  });

  it("stays quiet for a working target, whatever the bucket says", () => {
    expect(protectionWarning({ versioning: false, object_lock: false }, false)).toBe("");
  });
});

describe("how far a fill has got", () => {
  function seed(over: Partial<SeedProgress> = {}): SeedProgress {
    return {
      objects_done: 12,
      objects_total: 500,
      bytes_done: 1_073_741_824,
      bytes_total: 4_294_967_296,
      ...over,
    };
  }

  it("says both counts, because one large object holds the other still", () => {
    expect(seedHeadline(seed())).toBe("Copying: 12 of 500 items, 1 GB of 4 GB.");
  });

  it("says only small items are left rather than a rounded total twice", () => {
    expect(
      seedHeadline({
        objects_done: 440,
        objects_total: 652,
        bytes_done: 1_288_000_000,
        bytes_total: 1_288_490_188,
      }),
    ).toBe("Copying: 440 of 652 items. The 1.2 GB of files is across; only small items are left.");
  });

  it("leaves the bytes out when the listing gave no sizes", () => {
    expect(seedHeadline(seed({ bytes_done: 0, bytes_total: 0 }))).toBe(
      "Copying: 12 of 500 items.",
    );
  });

  it("puts the moving number on the button, where only one fits", () => {
    expect(seedLabel(seed())).toBe("1 GB of 4 GB…");
    expect(seedLabel(seed({ bytes_done: 0, bytes_total: 0 }))).toBe("12 of 500…");
    // Every byte across and small objects left: the count is what moves.
    expect(seedLabel(seed({ bytes_done: 4_294_967_296, objects_done: 333 }))).toBe(
      "333 of 500…",
    );
  });

  it("counts objects as well as bytes, and objects alone when there are no sizes", () => {
    expect(seedPercent(seed({ objects_done: 0, objects_total: 0 }))).toBe(25);
    expect(seedPercent(seed({ bytes_done: 0, bytes_total: 0, objects_done: 250 }))).toBe(50);
    expect(seedPercent(seed({ objects_total: 0, bytes_done: 0, bytes_total: 0 }))).toBe(0);
  });

  it("does not reach the end with half the objects still to go", () => {
    // 1.2 GB across, 333 of 652 small records done: the case that read 100%.
    const percent = seedPercent({
      objects_done: 333,
      objects_total: 652,
      bytes_done: 1_288_490_188,
      bytes_total: 1_288_490_188,
    });
    expect(percent).toBeGreaterThan(50);
    expect(percent).toBeLessThan(80);
  });

  it("never overshoots, whatever a retrying backend reports", () => {
    expect(seedPercent(seed({ bytes_done: 9_999_999_999, objects_done: 600 }))).toBe(100);
    expect(seedPercent(seed({ bytes_done: 9_999_999_999 }))).toBeLessThan(100);
  });
});

describe("fillSource", () => {
  it("takes the most recently written ordinary destination other than the one filled", () => {
    const list = [
      target({ id: "a", last_success: NOW - 100 }),
      target({ id: "b", last_success: NOW }),
      target({ id: "c", last_success: NOW + 50, archive: true }),
    ];
    expect(fillSource(list, "a")?.id).toBe("b");
    expect(fillSource(list, "b")?.id).toBe("a");
  });

  it("takes a never-delete one only when nothing else is left, and none for a single one", () => {
    const list = [target({ id: "a" }), target({ id: "c", archive: true })];
    expect(fillSource(list, "a")?.id).toBe("c");
    expect(fillSource([target({ id: "a" })], "a")).toBeNull();
  });
});

describe("islandLines", () => {
  it("names each device and where it writes, or that it writes to none here", () => {
    const names = (ids: string[]) => ids.map((id) => (id === "d" ? "NAS" : "Drive"));
    const lines = islandLines(
      [
        { name: "", this_device: true, copies: ["d", "e"] },
        { name: "Pixel", this_device: false, copies: ["d"] },
        { name: "iPhone", this_device: false, copies: [] },
      ],
      names,
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("Pixel");
    expect(lines[1]).toContain("NAS");
    expect(lines[2]).toContain("iPhone");
  });
});
