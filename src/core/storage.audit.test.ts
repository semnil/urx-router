// QA audit (core/storage.ts): the localStorage-backed helpers and the pure path
// utility. These run in the node env with an in-memory localStorage stub (the
// module only touches storage inside functions, never at import), pinning the
// defensive contract — every storage write swallows disabled/quota errors. The
// recent-plans list is the shell's now (src-tauri/src/fileaccess.rs), so its pins
// below hold what this side still decides: which stored entries the one hand-over
// passes on, and that a failure the shell reports reaches the caller. Comments
// tagged "AUDIT" flag a divergence from the ideal contract (see the QA report).

import { afterEach, describe, it, expect, vi } from "vitest";
import { baseName, loadJson, saveJson, loadRecent, rememberRecent, type RecentEntry } from "./storage";
import { installMemoryStorage } from "./memory-storage.test-util";

// The shared spec-shaped localStorage stub (memory-storage.test-util.ts);
// `throwOnWrite` simulates a browser in private mode / at quota where setItem
// raises (the real failure mode the guarded helpers are meant to absorb).
const store = installMemoryStorage();

describe("baseName (path tail, POSIX + Windows separators)", () => {
  it("takes the final segment regardless of separator style", () => {
    expect(baseName("/Users/x/plans/set.urxplan")).toBe("set.urxplan");
    expect(baseName("C:\\Users\\x\\plans\\set.urxplan")).toBe("set.urxplan");
    expect(baseName("mixed/path\\file.json")).toBe("file.json");
  });

  it("returns the whole string when there is no separator", () => {
    expect(baseName("set.urxplan")).toBe("set.urxplan");
  });

  it("edge inputs: empty string and a bare trailing separator", () => {
    // AUDIT: a path ending in a separator has an empty final segment, so the
    // `|| path` fallback returns the full input rather than the parent segment.
    expect(baseName("")).toBe("");
    expect(baseName("a/b/")).toBe("a/b/");
  });
});

describe("loadJson / saveJson round-trip and fallbacks", () => {
  it("round-trips a value through storage", () => {
    saveJson("k", { a: 1, b: [2, 3] });
    expect(loadJson("k", null)).toEqual({ a: 1, b: [2, 3] });
  });

  it("returns the fallback on a missing key", () => {
    expect(loadJson("absent", { def: true })).toEqual({ def: true });
  });

  it("returns the fallback on a corrupt (non-JSON) stored value", () => {
    store().setItem("k", "{ not json");
    expect(loadJson("k", 42)).toBe(42);
  });

  it("saveJson swallows a throwing storage (disabled / quota) instead of surfacing it", () => {
    store().throwOnWrite = true;
    expect(() => saveJson("k", { a: 1 })).not.toThrow();
  });
});

/** A shell whose adoption answers what it was handed and whose remember fails. */
function shell(): Array<[string, Record<string, unknown>]> {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push([cmd, args]);
    if (cmd === "adopt_recent_plans") return args.entries;
    throw new Error("file-io: disk full");
  });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  return calls;
}

describe("the hand-over of a stored recent list: entry validation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("drops malformed entries, passing on only well-typed ones", async () => {
    const good: RecentEntry = { path: "/p/a.json", name: "a", modelId: "URX44" };
    store().setItem(
      "urx-recent",
      JSON.stringify([
        good,
        null,
        { path: 1, name: "b", modelId: "URX44" }, // path not a string
        { path: "/p/c", name: "c" }, // missing modelId
        "nope",
      ]),
    );
    const calls = shell();
    expect(await loadRecent()).toEqual([good]);
    expect(calls).toEqual([["adopt_recent_plans", { entries: [good] }]]);
  });

  it("passes on [] when the stored value is not an array or is corrupt", async () => {
    store().setItem("urx-recent", JSON.stringify({ not: "an array" }));
    shell();
    expect(await loadRecent()).toEqual([]);
    store().setItem("urx-recent", "{ broken");
    expect(await loadRecent()).toEqual([]);
  });
});

describe("rememberRecent: what the shell refuses", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a failing write in the shell reaches the caller instead of being swallowed", async () => {
    // AUDIT: unlike saveJson, which drops a failed localStorage write, a failed write of
    // the shell's list rejects; main.ts's updateRecent keeps the shown list and logs it.
    shell();
    await expect(rememberRecent("/p/1.json", "URX44", 8)).rejects.toThrow("file-io: disk full");
  });
});
