// The recent-plans list the shell keeps (src-tauri/src/fileaccess.rs) as this side reaches
// it: the command each helper sends and the list it answers, the one hand-over of the list
// an earlier version kept in localStorage, and that a plain browser has no list. Order,
// de-duplication, the cap and the trim are the shell's, and its own tests hold them.

import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRecent, rememberRecent, removeRecent, trimRecent, type RecentEntry } from "./storage";
import { installMemoryStorage } from "./memory-storage.test-util";

const store = installMemoryStorage();

const entry = (n: number): RecentEntry => ({ path: `/plans/p${n}.json`, name: `p${n}.json`, modelId: "URX44V" });

/** A shell answering each command from `answers`, recording what it was sent. */
function shell(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push([cmd, args]);
    const answer = answers[cmd];
    if (!answer) throw new Error(`unexpected command ${cmd}`);
    return answer(args);
  });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("outside the desktop shell", () => {
  it("there is no list, and nothing is stored", async () => {
    vi.stubGlobal("window", {});
    expect(await loadRecent()).toEqual([]);
    expect(await rememberRecent("/plans/p1.json", "URX44V", 8)).toEqual([]);
    expect(await trimRecent(4)).toEqual([]);
    expect(await removeRecent("/plans/p1.json")).toEqual([]);
    expect(store().getItem("urx-recent")).toBeNull();
  });
});

describe("loadRecent", () => {
  it("answers the shell's list when nothing is stored on this side", async () => {
    const calls = shell({ recent_plans: () => [entry(1)] });
    expect(await loadRecent()).toEqual([entry(1)]);
    expect(calls).toEqual([["recent_plans", {}]]);
  });

  it("hands a stored list over once, then removes the stored copy", async () => {
    store().setItem("urx-recent", JSON.stringify([entry(1), entry(2)]));
    const calls = shell({ adopt_recent_plans: (a) => a.entries });
    expect(await loadRecent()).toEqual([entry(1), entry(2)]);
    expect(calls).toEqual([["adopt_recent_plans", { entries: [entry(1), entry(2)] }]]);
    expect(store().getItem("urx-recent")).toBeNull();
  });

  it("answers what the shell holds when it already has a list of its own", async () => {
    store().setItem("urx-recent", JSON.stringify([entry(1)]));
    shell({ adopt_recent_plans: () => [entry(9)] });
    expect(await loadRecent()).toEqual([entry(9)]);
    expect(store().getItem("urx-recent")).toBeNull();
  });

  it("keeps the stored copy when the hand-over fails, for the next start to try again", async () => {
    store().setItem("urx-recent", JSON.stringify([entry(1)]));
    shell({
      adopt_recent_plans: () => {
        throw new Error("file-io: disk full");
      },
    });
    await expect(loadRecent()).rejects.toThrow("file-io: disk full");
    expect(store().getItem("urx-recent")).not.toBeNull();
  });
});

describe("the helpers that change the list", () => {
  it("send their command and answer the shell's list", async () => {
    const calls = shell({
      remember_recent_plan: () => [entry(1)],
      forget_recent_plan: () => [],
      trim_recent_plans: () => [],
    });
    expect(await rememberRecent("/plans/p1.json", "URX44V", 12)).toEqual([entry(1)]);
    expect(await removeRecent("/plans/p1.json")).toEqual([]);
    expect(await trimRecent(0)).toEqual([]);
    expect(calls).toEqual([
      ["remember_recent_plan", { path: "/plans/p1.json", modelId: "URX44V", max: 12 }],
      ["forget_recent_plan", { path: "/plans/p1.json" }],
      ["trim_recent_plans", { max: 0 }],
    ]);
  });

  it("pass on a refusal rather than answer a list", async () => {
    shell({
      remember_recent_plan: () => {
        throw new Error("file-not-granted");
      },
    });
    await expect(rememberRecent("/etc/x.json", "URX44V", 8)).rejects.toThrow("file-not-granted");
  });
});
