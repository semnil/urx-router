import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn(), vdSet: vi.fn() }));

import { getModel, MODEL_IDS } from "../../models";
import { vdSet } from "../platform";
import {
  CUE_MODE_ADDR,
  CueEchoes,
  CueSet,
  cueFlagOfNotify,
  cueModeOf,
  cueModeOfNotify,
  cueModeRaw,
  readCueMode,
  readCues,
  writeCueFlag,
  writeCueMode,
} from "./cue";
import { cueAddrOf, cueAddrs, cueAt, cueModeSetting, cueNotifyAddrs, cueSetting } from "./translate";
import { deviceWrite } from "./device-write";
import { plannedValue, type PackageSetting } from "./package-setting";
import { settingHandlers } from "@urx/device-control/operations";
import { SETTLE_TIMEOUT_MS, writeSettle } from "./settle";

const V = getModel("URX44V");

describe("cue addresses", () => {
  it("puts every URX44V strip's flag at the address the unit keeps it", () => {
    const at = (node: string): string => {
      const a = cueAddrOf(V, node)!;
      return `${a.param}:${a.y}${a.mirrors.length ? ` +${a.mirrors.join(",")}` : ""} ${a.group}`;
    };
    expect(at("ch1")).toBe("138:0 input");
    expect(at("ch4")).toBe("138:3 input");
    expect(at("ch_5_6")).toBe("265:0 input");
    expect(at("ch_11_12")).toBe("265:3 input");
    expect(at("bus.fx1")).toBe("336:0 input");
    expect(at("bus.fx2")).toBe("336:1 input");
    expect(at("bus.stereo")).toBe("580:0 output");
    expect(at("bus.mix1")).toBe("673:0 +1 output");
    expect(at("bus.mix2")).toBe("673:2 +3 output");
    expect(at("bus.stream")).toBe("709:0 +1 output");
  });

  it("covers the channels, the FX channels and the output group, and nothing else", () => {
    for (const id of ["URX22", "URX44", "URX44V"] as const) {
      const model = getModel(id);
      const channels = model.nodes.filter((n) => n.kind === "channel").map((n) => n.id);
      expect(cueAddrs(model).map((a) => a.node)).toEqual([
        ...channels,
        "bus.fx1",
        "bus.fx2",
        "bus.mix1",
        "bus.mix2",
        "bus.stream",
        "bus.stereo",
      ]);
    }
    expect(cueAddrOf(V, "bus.mon1")).toBeUndefined();
    expect(cueAddrOf(V, "bus.osc")).toBeUndefined();
  });

  it("registers each mirror beside its flag and resolves a notify on either to the strip", () => {
    const keys = cueNotifyAddrs(V).map((a) => a.join(":"));
    expect(keys).toContain("673:0:1");
    expect(keys).toContain("673:0:3");
    expect(keys).toContain("709:0:1");
    expect(keys).not.toContain("580:0:1");
    expect(cueAt(V, 673, 0, 3)).toEqual({ addr: cueAddrOf(V, "bus.mix2"), mirror: true });
    expect(cueAt(V, 673, 0, 2)).toEqual({ addr: cueAddrOf(V, "bus.mix2"), mirror: false });
    expect(cueAt(V, 138, 0, 2)?.addr.node).toBe("ch3");
    expect(cueAt(V, 138, 1, 2)).toBeUndefined();
    expect(cueAt(V, 139, 0, 0)).toBeUndefined();
  });
});

describe("CueSet", () => {
  it("adds cues up within a group", () => {
    const s = new CueSet(V);
    s.apply("bus.fx1", true);
    s.apply("ch1", true);
    s.apply("ch_7_8", true);
    expect(s.nodes()).toEqual(["ch1", "ch_7_8", "bus.fx1"]);
    expect(s.group()).toBe("input");
  });

  it("clears the group in use when a cue in the other group is turned on", () => {
    const s = new CueSet(V);
    s.apply("ch1", true);
    s.apply("bus.fx2", true);
    s.apply("bus.stereo", true);
    expect(s.nodes()).toEqual(["bus.stereo"]);
    expect(s.group()).toBe("output");
    s.apply("bus.mix1", true);
    s.apply("bus.stream", true);
    s.apply("ch2", true);
    expect(s.nodes()).toEqual(["ch2"]);
  });

  it("does not clear the other group on a cue turned off", () => {
    const s = new CueSet(V);
    s.apply("ch1", true);
    expect(s.apply("bus.stereo", false)).toBe(false);
    expect(s.nodes()).toEqual(["ch1"]);
  });

  it("puts back every output cue an input cue cleared once the last input cue is off", () => {
    const s = new CueSet(V);
    s.apply("bus.stereo", true);
    s.apply("bus.mix1", true);
    s.apply("ch1", true);
    expect(s.nodes()).toEqual(["ch1"]);
    s.apply("ch1", false);
    expect(s.nodes()).toEqual(["bus.mix1", "bus.stereo"]);
  });

  it("waits for the LAST input cue before putting the outputs back", () => {
    const s = new CueSet(V);
    s.apply("bus.stereo", true);
    s.apply("ch1", true);
    s.apply("ch2", true);
    s.apply("ch1", false);
    expect(s.nodes()).toEqual(["ch2"]);
    s.apply("ch2", false);
    expect(s.nodes()).toEqual(["bus.stereo"]);
  });

  it("forgets the outputs it would put back once a new output cue is turned on", () => {
    const s = new CueSet(V);
    s.apply("bus.stereo", true);
    s.apply("ch1", true);
    s.apply("bus.mix1", true);
    expect(s.nodes()).toEqual(["bus.mix1"]);
    s.apply("bus.mix1", false);
    expect(s.size).toBe(0);
    // …and an input cue turned on and off afterwards brings nothing back.
    s.apply("ch1", true);
    s.apply("ch1", false);
    expect(s.size).toBe(0);
  });

  it("does not put back an output cue turned off while it was held — the panel's CLEAR CUE", () => {
    // The unit announces the cleared input and the held output, each as 0, in either order.
    for (const order of [
      ["ch1", "bus.stereo"],
      ["bus.stereo", "ch1"],
    ]) {
      const s = new CueSet(V);
      s.apply("bus.stereo", true);
      s.apply("ch1", true);
      for (const n of order) s.apply(n, false);
      expect(s.size, order.join(" then ")).toBe(0);
    }
  });

  it("never puts input cues back", () => {
    const s = new CueSet(V);
    s.apply("ch1", true);
    s.apply("bus.stereo", true);
    s.apply("bus.stereo", false);
    expect(s.size).toBe(0);
  });

  it("keeps the outputs to put back across a read that still finds input cues alone", () => {
    const s = new CueSet(V);
    s.apply("bus.stereo", true);
    s.apply("ch1", true);
    s.replace(["ch1", "ch2"]);
    s.apply("ch1", false);
    s.apply("ch2", false);
    expect(s.nodes()).toEqual(["bus.stereo"]);
    // …and forgets them once a read finds no input cue.
    s.apply("ch1", true);
    expect(s.nodes()).toEqual(["ch1"]);
    s.replace([]);
    s.apply("ch1", true);
    s.apply("ch1", false);
    expect(s.size).toBe(0);
  });

  it("moves a linked pair's partner with the flag it shares", () => {
    const s = new CueSet(V);
    s.apply("ch3", true, "ch4");
    expect(s.nodes()).toEqual(["ch3", "ch4"]);
    s.apply("ch4", false, "ch3");
    expect(s.size).toBe(0);
  });

  it("moves its version only on a change", () => {
    const s = new CueSet(V);
    const v0 = s.version;
    expect(s.apply("ch1", false)).toBe(false);
    expect(s.version).toBe(v0);
    expect(s.apply("ch1", true)).toBe(true);
    expect(s.version).toBe(v0 + 1);
    expect(s.replace(["ch1"])).toBe(false);
    expect(s.version).toBe(v0 + 1);
    expect(s.clear()).toBe(true);
    expect(s.version).toBe(v0 + 2);
  });

  it("drops a node the model cannot cue", () => {
    const s = new CueSet(V);
    s.replace(["bus.mon1", "ch2", "nope"]);
    expect(s.nodes()).toEqual(["ch2"]);
    expect(s.apply("bus.mon1", true)).toBe(false);
  });
});

describe("CueEchoes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes a written value once, per address", () => {
    const e = new CueEchoes();
    e.note(138, 0, 1);
    expect(e.take(138, 1, 1)).toBe(false);
    expect(e.take(138, 0, 0)).toBe(false);
    expect(e.take(138, 0, 1)).toBe(true);
    expect(e.take(138, 0, 1)).toBe(false);
  });

  it("forgets a write the unit never announced", () => {
    const e = new CueEchoes();
    e.note(580, 0, 1);
    vi.advanceTimersByTime(SETTLE_TIMEOUT_MS + 1);
    expect(e.take(580, 0, 1)).toBe(false);
  });
});

// The unit's Last CUE (System firmware V1.5): a cue turned on replaces the
// other cues of its own group, the two groups still clear each other, and the output cue an input
// cue cleared — one, since a group holds one — comes back with the last input cue off.
describe("CueSet under Last CUE", () => {
  const last = (): CueSet => {
    const s = new CueSet(V);
    s.setMode("last");
    return s;
  };

  it("keeps only the cue turned on last within a group", () => {
    const s = last();
    s.apply("bus.fx1", true);
    s.apply("ch1", true);
    expect(s.nodes()).toEqual(["ch1"]);
    s.apply("ch_7_8", true);
    expect(s.nodes()).toEqual(["ch_7_8"]);
    const out = last();
    out.apply("bus.stereo", true);
    out.apply("bus.mix1", true);
    out.apply("bus.stream", true);
    expect(out.nodes()).toEqual(["bus.stream"]);
  });

  it("still clears the group in use when a cue in the other group is turned on", () => {
    const s = last();
    s.apply("ch1", true);
    s.apply("bus.stereo", true);
    expect(s.nodes()).toEqual(["bus.stereo"]);
    s.apply("ch2", true);
    expect(s.nodes()).toEqual(["ch2"]);
  });

  // STEREO, then MIX 1 (which replaces it), then CH 1: what was cued when the input cue arrived
  // is MIX 1 alone, and that is what comes back.
  it("puts back the one output cue that was on when an input cue cleared it", () => {
    const s = last();
    s.apply("bus.stereo", true);
    s.apply("bus.mix1", true);
    s.apply("ch1", true);
    expect(s.restorable()).toEqual(["bus.mix1"]);
    s.apply("ch1", false);
    expect(s.nodes()).toEqual(["bus.mix1"]);
  });

  // CH 2 replaces CH 1, so turning CH 1 off afterwards changes nothing; the output comes back
  // with CH 2, the last input cue.
  it("waits for the input cue that is on, not for one a later cue already replaced", () => {
    const s = last();
    s.apply("bus.stereo", true);
    s.apply("ch1", true);
    s.apply("ch2", true);
    expect(s.apply("ch1", false)).toBe(false);
    expect(s.nodes()).toEqual(["ch2"]);
    s.apply("ch2", false);
    expect(s.nodes()).toEqual(["bus.stereo"]);
  });

  it("keeps a linked pair together, as the one flag they share", () => {
    const s = last();
    s.apply("ch3", true);
    s.apply("ch1", true, "ch2");
    expect(s.nodes()).toEqual(["ch1", "ch2"]);
    s.apply("ch3", true);
    expect(s.nodes()).toEqual(["ch3"]);
  });

  it("adds cues up again once the mode is Mix CUE", () => {
    const s = last();
    s.setMode("mix");
    s.apply("ch1", true);
    s.apply("ch2", true);
    expect(s.nodes()).toEqual(["ch1", "ch2"]);
  });
});

// A switch of [CUE Mode] turns every cue off on the unit, and the unit announces none of them.
describe("CueSet.setMode", () => {
  it("starts on Mix CUE", () => {
    expect(new CueSet(V).mode).toBe("mix");
  });

  it("turns every cue off on a switch, and forgets the outputs held to put back", () => {
    const s = new CueSet(V);
    s.apply("bus.stereo", true);
    s.apply("ch1", true);
    const before = s.version;
    expect(s.setMode("last")).toBe(true);
    expect(s.mode).toBe("last");
    expect(s.size).toBe(0);
    expect(s.restorable()).toEqual([]);
    expect(s.version).toBeGreaterThan(before);
    // …so an input cue turned on and off afterwards brings nothing back.
    s.apply("ch1", true);
    s.apply("ch1", false);
    expect(s.size).toBe(0);
  });

  it("changes nothing for the mode it is already in", () => {
    const s = new CueSet(V);
    s.apply("ch1", true);
    const before = s.version;
    expect(s.setMode("mix")).toBe(false);
    expect(s.nodes()).toEqual(["ch1"]);
    expect(s.version).toBe(before);
  });
});

describe("CUE Mode on the wire", () => {
  it("is 0 for Mix CUE and 1 for Last CUE, at 897:0:0", () => {
    expect(CUE_MODE_ADDR).toEqual([897, 0, 0]);
    expect([cueModeOf(0), cueModeOf(1)]).toEqual(["mix", "last"]);
    expect([cueModeRaw("mix"), cueModeRaw("last")]).toEqual([0, 1]);
  });

  it("reads the mode at its address", async () => {
    const asked: string[] = [];
    const read = (answer: number) =>
      readCueMode(V, async (p, x, y) => {
        asked.push(`${p}:${x}:${y}`);
        return answer;
      });
    expect(await read(1)).toBe("last");
    expect(await read(0)).toBe("mix");
    expect(asked).toEqual(["897:0:0", "897:0:0"]);
  });

  it("rejects when the read fails, as on a unit whose firmware has no such address", async () => {
    await expect(readCueMode(V, async () => Promise.reject(new Error("404")))).rejects.toThrow("404");
  });

  // Through the control package, strictly: a mode the unit reports as neither is a read refused, which ends the
  // session as a failed read does; an announcement of one is taken from nothing.
  it("refuses a mode the package does not read, in a read and in an announcement", async () => {
    await expect(readCueMode(V, async () => 2)).rejects.toThrow("broker-bad-response: 897:0:0");
    expect([cueModeOfNotify(V, 0), cueModeOfNotify(V, 1), cueModeOfNotify(V, 2), cueModeOfNotify(V, -1)]).toEqual([
      "mix",
      "last",
      null,
      null,
    ]);
  });
});

describe("writeCueMode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(vdSet).mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(vdSet).mockReset();
  });

  it("writes the mode and resolves once the unit announces it", async () => {
    let done = false;
    void writeCueMode(V, "last").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(vdSet).toHaveBeenCalledWith(897, 0, 0, 1);
    expect(done).toBe(false);
    writeSettle.note({ paramId: 897, x: 0, y: 0, value: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it("resolves at the settle window when nothing is announced", async () => {
    let done = false;
    void writeCueMode(V, "mix").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(vdSet).toHaveBeenCalledWith(897, 0, 0, 0);
    expect(done).toBe(true);
  });
});

describe("readCues", () => {
  it("reads each flag once, at its own address, and answers the strips holding 1", async () => {
    const asked: string[] = [];
    const held = new Set(["138:0", "265:1", "673:2"]);
    const got = await readCues(V, async (p, x, y) => {
      asked.push(`${p}:${x}:${y}`);
      return held.has(`${p}:${y}`) ? 1 : 0;
    });
    expect(got).toEqual(["ch1", "ch_7_8", "bus.mix2"]);
    expect(asked).toEqual(cueAddrs(V).map((a) => `${a.param}:0:${a.y}`));
  });

  it("rejects a flag the package does not read as a switch, and reads 0 and 1 alone", async () => {
    await expect(readCues(V, async (p) => (p === 580 ? 2 : 0))).rejects.toThrow("broker-bad-response: 580:0:0");
    const stereo = cueAddrOf(V, "bus.stereo")!;
    expect([0, 1, 2].map((raw) => cueFlagOfNotify(V, stereo, raw))).toEqual([false, true, null]);
  });

  it("rejects when a read fails", async () => {
    await expect(
      readCues(V, async (p) => {
        if (p === 580) throw new Error("boom");
        return 0;
      }),
    ).rejects.toThrow("boom");
  });
});

// The unit acks a write before the flag is readable and announces it once it is; the flags it
// clears or puts back with the write are readable by then too. A read behind the write must
// therefore wait for that announcement, and the write's promise is what it waits on.
describe("writeCueFlag", () => {
  const stereo = cueAddrOf(V, "bus.stereo")!;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(vdSet).mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(vdSet).mockReset();
  });

  async function pending(p: Promise<void>): Promise<() => boolean> {
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    return () => done;
  }

  it("resolves once the unit announces the written flag, not when the write is acked", async () => {
    const done = await pending(writeCueFlag(V, stereo, false));
    expect(vdSet).toHaveBeenCalledWith(580, 0, 0, 0);
    expect(done()).toBe(false);
    writeSettle.note({ paramId: 580, x: 0, y: 0, value: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
  });

  it("is not ended by an announcement from before the write", async () => {
    writeSettle.note({ paramId: 580, x: 0, y: 0, value: 0 });
    const done = await pending(writeCueFlag(V, stereo, false));
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
    expect(done()).toBe(true);
  });

  it("resolves at the settle window when nothing is announced", async () => {
    const done = await pending(writeCueFlag(V, stereo, true));
    await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS - 1);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done()).toBe(true);
  });
});

// Each flag and the mode go through the control package (K35 "Outputs and monitoring"), at the address the package
// itself writes them: a mixer channel's flag by its number, an FX channel's and an output bus's by the bus, a MIX's
// and STREAMING's at their representative (the mirrors are the unit's).
describe("the CUE writes through the control package", () => {
  const located = (setting: PackageSetting): { paramId: number; x: string; y: string } =>
    (
      settingHandlers as unknown as Record<
        string,
        { locate: (m: string, t: unknown) => { at: { paramId: number; x: string; y: string } } }
      >
    )[setting.id]!.locate(setting.model, setting.target).at;

  it("names the package's setting at each flag's own address, and the mode's, on every model", () => {
    let checked = 0;
    for (const id of MODEL_IDS) {
      const model = getModel(id);
      for (const addr of cueAddrs(model)) {
        const setting = cueSetting(model, addr);
        expect(located(setting), `${id} ${addr.node}`).toEqual({ paramId: addr.param, x: "0", y: String(addr.y) });
        expect(plannedValue(setting, true)).toBe(true);
        expect(plannedValue(setting, false)).toBe(false);
        checked++;
      }
      expect(located(cueModeSetting(model))).toEqual({ paramId: 897, x: "0", y: "0" });
      expect(plannedValue(cueModeSetting(model), "last")).toBe("last");
    }
    expect(checked).toBeGreaterThan(30);
  });

  it("hands each write the package's setting", async () => {
    vi.useFakeTimers();
    vi.mocked(vdSet).mockResolvedValue(undefined);
    try {
      const stereo = cueAddrOf(V, "bus.stereo")!;
      const ch = cueAddrOf(V, "ch_7_8")!;
      void writeCueFlag(V, stereo, true);
      void writeCueFlag(V, ch, false);
      void writeCueMode(V, "last");
      await vi.advanceTimersByTimeAsync(SETTLE_TIMEOUT_MS);
      expect(vi.mocked(deviceWrite).mock.calls.map(([c, v]) => [c.setting, v])).toEqual([
        [{ model: "URX44V", id: "bus.cue", target: { bus: "stereo" } }, 1],
        [{ model: "URX44V", id: "channel.cue", target: { channel: 7 } }, 0],
        [{ model: "URX44V", id: "cue.mode", target: {} }, 1],
      ]);
    } finally {
      vi.useRealTimers();
      vi.mocked(vdSet).mockReset();
      vi.mocked(deviceWrite).mockClear();
    }
  });
});
