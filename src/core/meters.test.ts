import { describe, it, expect, vi, afterEach } from "vitest";
import * as platform from "./platform";
import {
  cueTap,
  decodeGrDb,
  decodeMeterDb,
  defaultTapKey,
  grAddr,
  GR_FLOOR_DB,
  insertFxInGrAddr,
  insertFxOutGrAddr,
  hasMeter,
  isStereoTap,
  MeterStore,
  METER_OVER_RAW,
  METER_TOP_DB,
  sidechainTap,
  subscribeMeters,
  tapAddrs,
  tapFor,
  tapsFor,
  type MeterTap,
} from "./meters";
import { MODELS, MODEL_IDS } from "../models/index";

afterEach(() => vi.restoreAllMocks());

// MeterStore.reading() was removed (no production consumer — console.ts reads via
// readingTap). These pins exercise the same decode path through the public
// readingTap + tapFor pair.
const reading = (store: MeterStore, nodeId: string, tapKey: string, modelId?: string) =>
  store.readingTap(tapFor(nodeId, tapKey, modelId) ?? null);

describe("decodeMeterDb", () => {
  it("scales the raw deci-dBFS value by 1/10", () => {
    expect(decodeMeterDb(0)).toBe(0);
    expect(decodeMeterDb(-200)).toBe(-20);
    expect(decodeMeterDb(-1280)).toBe(-128);
  });

  it("maps the OVER sentinel to the ladder top", () => {
    expect(decodeMeterDb(METER_OVER_RAW)).toBe(METER_TOP_DB);
  });

  // With the control package's codec: a reading it refuses — above 0 dBFS and not OVER, or below the floor — shows as
  // the silence floor, the meter's lowest graduation.
  it("shows a reading the package refuses at the silence floor", () => {
    for (const raw of [1, 500, 32766, -1281, -5000, 0.5]) expect(decodeMeterDb(raw), String(raw)).toBe(-128);
  });
});

describe("gain-reduction meters", () => {
  it("maps mono channels only, on the mono channel axis", () => {
    expect(grAddr("gate", "ch1")).toEqual([107, 0]);
    expect(grAddr("gate", "ch4")).toEqual([107, 3]);
    expect(grAddr("comp", "ch1")).toEqual([110, 0]);
    expect(grAddr("comp", "ch4")).toEqual([110, 3]);
    // GATE and COMP are MONO IN features: no stereo channel, bus or output has one.
    for (const kind of ["gate", "comp"] as const) {
      expect(grAddr(kind, "ch_5_6")).toBeUndefined();
      expect(grAddr(kind, "bus.stereo")).toBeUndefined();
      expect(grAddr(kind, "out.main")).toBeUndefined();
    }
  });

  it("stops at CH1-2 on URX22", () => {
    expect(grAddr("gate", "ch1", "URX22")).toEqual([107, 0]);
    expect(grAddr("gate", "ch2", "URX22")).toEqual([107, 1]);
    expect(grAddr("gate", "ch3", "URX22")).toBeUndefined();
    expect(grAddr("comp", "ch3", "URX22")).toBeUndefined();
  });

  // Each ducker's reduction is on its own instance index — the stereo pair it hangs under, whichever
  // channel that is on the model — so the same four rows hold on every model.
  it.each(["URX22", "URX44", "URX44V", undefined])("maps the four duckers to their own index on %s", (modelId) => {
    expect([1, 2, 3, 4].map((d) => grAddr("ducker", `out.ducker${d}`, modelId))).toEqual([
      [119, 0],
      [119, 1],
      [119, 2],
      [119, 3],
    ]);
    expect(grAddr("ducker", "ch_5_6", modelId)).toBeUndefined();
    expect(grAddr("ducker", "out.ducker5", modelId)).toBeUndefined();
  });

  it("maps the insert effects' reduction by engine: the input's at x0, the output's by band", () => {
    expect(insertFxInGrAddr()).toEqual([132, 0]);
    expect([0, 1, 2].map(insertFxOutGrAddr)).toEqual([
      [133, 0],
      [133, 1],
      [133, 2],
    ]);
    expect(() => insertFxOutGrAddr(3)).toThrow(RangeError);
  });

  it("stays off the level chain, so the meter-point selector never offers it", () => {
    const addrs = tapAddrs(tapsFor("ch1")).map(([id]) => id);
    expect(addrs).not.toContain(107);
    expect(addrs).not.toContain(110);
  });

  it("reads both idle values as no reduction", () => {
    // On the unit, 0 means the processor is not engaged (gate off, comp off) and
    // the OVER sentinel means it is engaged with nothing to reduce.
    // Neither is a reduction, and neither may raise a clip flag.
    expect(decodeGrDb(0)).toBe(0);
    expect(decodeGrDb(METER_OVER_RAW)).toBe(0);
  });

  it("scales a reduction by 1/10 down to the floor", () => {
    expect(decodeGrDb(-239)).toBeCloseTo(-23.9);
    expect(decodeGrDb(-1280)).toBe(GR_FLOOR_DB);
  });

  // With the control package's codec: a reading it refuses — below the floor, or positive and not the sentinel —
  // shows as no reduction, the meter's look at rest.
  it("shows a reading the package refuses as no reduction", () => {
    for (const raw of [-1281, -5000, 1, 500, 32766, 0.5]) expect(decodeGrDb(raw), String(raw)).toBe(0);
  });

  it("reports null until the address has reported, then the reduction", () => {
    const store = new MeterStore();
    // A just-subscribed stream is not "0 dB of reduction" — that would read as a
    // gate passing everything.
    expect(store.readGr(grAddr("gate", "ch1"))).toBeNull();
    store.apply({ meterId: 107, x: 0, value: -239 });
    expect(store.readGr(grAddr("gate", "ch1"))).toBeCloseTo(-23.9);
    expect(store.readGr(grAddr("gate", "ch2"))).toBeNull();
  });

  it("reports null for a node with no gate", () => {
    expect(new MeterStore().readGr(grAddr("gate", "bus.stereo"))).toBeNull();
  });
});

describe("hasMeter", () => {
  it("is true for mapped console nodes and false otherwise", () => {
    expect(hasMeter("ch1")).toBe(true);
    expect(hasMeter("bus.stereo")).toBe(true);
    expect(hasMeter("bus.mon1")).toBe(true);
    expect(hasMeter("out.main")).toBe(false);
    expect(hasMeter("nope")).toBe(false);
  });
});

describe("tap points", () => {
  it("lists a mono channel's full chain in signal order", () => {
    const keys = tapsFor("ch1").map((t) => t.key);
    expect(keys).toEqual(["input", "pregate", "precomp", "preeq", "preinsfx", "prefader", "post"]);
  });

  it("lists INPUT, PRE FADER, PRE DUCKER and POST for a stereo channel", () => {
    expect(tapsFor("ch_5_6").map((t) => t.key)).toEqual(["input", "prefader", "preducker", "post"]);
  });

  it("lists INPUT, PRE FADER, PRE DUCKER and POST for a stereo channel (URX22)", () => {
    expect(tapsFor("ch_3_4", "URX22").map((t) => t.key)).toEqual(["input", "prefader", "preducker", "post"]);
    expect(tapsFor("ch_5_6", "URX22").map((t) => t.key)).toEqual(["input", "prefader", "preducker", "post"]);
  });

  it("lists INPUT, PRE FADER, PRE DUCKER and POST for a stereo channel (URX44/URX44V)", () => {
    expect(tapsFor("ch_5_6", "URX44").map((t) => t.key)).toEqual(["input", "prefader", "preducker", "post"]);
    expect(tapsFor("ch_5_6", "URX44V").map((t) => t.key)).toEqual(["input", "prefader", "preducker", "post"]);
  });

  it("lists the four output-bus taps in signal order", () => {
    expect(tapsFor("bus.mix1").map((t) => t.key)).toEqual(["preeq", "prefader", "preinsfx", "post"]);
  });

  it("lists INPUT, PRE FADER and POST for an FX channel, and only INPUT is mono", () => {
    expect(tapsFor("bus.fx1").map((t) => t.key)).toEqual(["input", "prefader", "post"]);
    // The send sum reaching the effect is mono; the effect is what makes it stereo, so
    // the two taps after it carry both sides.
    const [input, prefader, post] = tapsFor("bus.fx1");
    expect(input.r).toBeUndefined();
    expect(prefader.r).toBeDefined();
    expect(post.r).toBeDefined();
    expect(tapsFor("bus.fx2").map((t) => [t.l[0], t.l[1]])).toEqual([
      [131, 1],
      [103, 2],
      [118, 2],
    ]);
  });

  it("gives a single output tap for monitor buses, none for unknown nodes", () => {
    expect(tapsFor("bus.mon1").map((t) => t.key)).toEqual(["post"]);
    expect(tapsFor("nope")).toEqual([]);
  });

  it("defaults to the most downstream tap", () => {
    expect(defaultTapKey("ch1")).toBe("post");
    expect(defaultTapKey("ch_5_6")).toBe("post");
    expect(defaultTapKey("bus.fx1")).toBe("post");
    expect(defaultTapKey("bus.mon1")).toBe("post");
    // An unmapped node has no taps at all; the key still resolves to the "post"
    // convention rather than undefined, so a caller can round-trip it safely.
    expect(defaultTapKey("out.main")).toBe("post");
    expect(defaultTapKey("nope")).toBe("post");
  });

  it("resolves a tap by key and falls back to the last tap for an unknown key", () => {
    expect(tapFor("ch1", "preeq")!.l).toEqual([111, 0]);
    expect(tapFor("ch2", "preeq")!.l).toEqual([111, 1]);
    expect(tapFor("ch1", "bogus")!.l).toEqual([115, 0]); // → default (post)
    expect(tapFor("nope", "post")).toBeUndefined();
  });

  it("resolves a tap by key for URX22", () => {
    expect(tapFor("ch_3_4", "input", "URX22")!.l).toEqual([101, 0]);
    expect(tapFor("ch_3_4", "input", "URX22")!.r).toEqual([101, 1]);
    expect(tapFor("ch_5_6", "input", "URX22")!.l).toEqual([101, 2]);
    expect(tapFor("ch_5_6", "input", "URX22")!.r).toEqual([101, 3]);
  });

  it("resolves a tap by key for URX44/URX44V", () => {
    expect(tapFor("ch_5_6", "input", "URX44")!.l).toEqual([101, 0]);
    expect(tapFor("ch_5_6", "input", "URX44")!.r).toEqual([101, 1]);
    expect(tapFor("ch_5_6", "input", "URX44V")!.l).toEqual([101, 0]);
    expect(tapFor("ch_5_6", "input", "URX44V")!.r).toEqual([101, 1]);
  });
});

describe("the CUE bus meter", () => {
  it.each(["URX44V", "URX22", "URX44"] as const)("is a stereo tap on the %s", (modelId) => {
    const tap = cueTap(modelId)!;
    expect(tap.l).toEqual([128, 0]);
    expect(tap.r).toEqual([128, 1]);
    expect(isStereoTap(tap)).toBe(true);
  });

  it("is absent on a model whose registry entry does not say the app reads it", () => {
    for (const modelId of MODEL_IDS) expect(cueTap(modelId) !== undefined, modelId).toBe(MODELS[modelId].cueMeter);
    // Every model reads it today, so the gate is shown on an entry switched off for the case.
    const model = MODELS.URX44;
    const was = model.cueMeter;
    model.cueMeter = false;
    try {
      expect(cueTap("URX44")).toBeUndefined();
    } finally {
      model.cueMeter = was;
    }
    // An id no model has answers nothing, rather than the URX44V's address.
    expect(cueTap("")).toBeUndefined();
    expect(cueTap("nope")).toBeUndefined();
  });

  it("stays off every node's chain, so the meter-point selector never offers it", () => {
    for (const modelId of MODEL_IDS)
      for (const n of MODELS[modelId].nodes)
        expect(
          tapAddrs(tapsFor(n.id, modelId)).map(([id]) => id),
          `${modelId} ${n.id}`,
        ).not.toContain(128);
  });
});

describe("MeterStore reading (readingTap + tapFor)", () => {
  it("returns null for an unmapped node", () => {
    expect(reading(new MeterStore(), "out.main", "post")).toBeNull();
  });

  it("returns null before any reading arrives (no stream yet is not silence)", () => {
    expect(reading(new MeterStore(), "ch1", "input")).toBeNull();
    expect(reading(new MeterStore(), "bus.stereo", "preeq")).toBeNull();
  });

  it("rests the missing side of a stereo tap at the silence floor", () => {
    const store = new MeterStore();
    store.apply({ meterId: 104, x: 0, value: -60 }); // STEREO PRE EQ L only
    const r = reading(store, "bus.stereo", "preeq")!;
    expect(r.l).toBe(-6);
    expect(r.r).toBe(-128);
    expect(r.stereo).toBe(true);
  });

  it("reads the address of the selected tap (mono, L mirrored onto R)", () => {
    const store = new MeterStore();
    store.apply({ meterId: 100, x: 0, value: -120 }); // ch1 INPUT
    store.apply({ meterId: 115, x: 0, value: -60 }); // ch1 POST
    expect(reading(store, "ch1", "input")!.l).toBe(-12);
    expect(reading(store, "ch1", "post")!.l).toBe(-6);
    expect(reading(store, "ch1", "input")!.stereo).toBe(false);
  });

  it("decodes independent L/R for a stereo tap and flags OVER per side", () => {
    const store = new MeterStore();
    store.apply({ meterId: 104, x: 0, value: -60 }); // STEREO PRE EQ L
    store.apply({ meterId: 104, x: 1, value: METER_OVER_RAW }); // STEREO PRE EQ R clips
    const r = reading(store, "bus.stereo", "preeq")!;
    expect(r.l).toBe(-6);
    expect(r.r).toBe(METER_TOP_DB);
    expect(r.overL).toBe(false);
    expect(r.overR).toBe(true);
    expect(r.stereo).toBe(true);
  });

  it("tells its listener of a value that changed, and of nothing else", () => {
    const store = new MeterStore();
    let calls = 0;
    store.onChange = () => calls++;
    store.apply({ meterId: 100, x: 0, value: -120 });
    expect(calls).toBe(1);
    store.apply({ meterId: 100, x: 0, value: -120 }); // the unit sends the same value again
    expect(calls).toBe(1);
    store.apply({ meterId: 100, x: 0, value: -121 });
    store.apply({ meterId: 115, x: 0, value: -121 }); // the same value at another address
    expect(calls).toBe(3);
    expect(reading(store, "ch1", "input")!.l).toBe(-12.1);
  });

  it("clear() drops every reading back to no-stream", () => {
    const store = new MeterStore();
    store.apply({ meterId: 100, x: 0, value: 0 });
    store.clear();
    expect(reading(store, "ch1", "input")).toBeNull();
  });
});

describe("tapAddrs", () => {
  it("collects a tap's distinct addresses (mono = one, stereo = L/R)", () => {
    expect(tapAddrs([tapFor("ch1", "input")!])).toEqual([[100, 0]]);
    expect(tapAddrs([tapFor("bus.stereo", "preeq")!])).toEqual([
      [104, 0],
      [104, 1],
    ]);
  });

  it("dedupes addresses shared across taps", () => {
    const t = tapFor("ch1", "input")!;
    expect(tapAddrs([t, t])).toEqual([[100, 0]]);
  });
});

// Every DSP tap point is a distinct hardware meter, so no two (node, tap) pairs may
// share the same broker address [meterId, x]. The address table is dense and hand-laid
// (mono channels share a meterId at distinct x; stereo/bus pairs pack L/R into adjacent
// x), which is exactly where a copy-paste x-offset slip (e.g. giving MIX2 x=0 like MIX1)
// would silently make two strips mirror each other's meter. Pin global uniqueness across
// every metered node in every model so such a slip is caught.
describe("meter address table has no collisions", () => {
  it("maps every (node, tap, side) and the CUE bus to a unique broker address within each model", () => {
    for (const modelId of MODEL_IDS) {
      const owner = new Map<string, string>();
      const collisions: string[] = [];
      // The CUE bus's meter sits outside the per-node tables, and is held to the same rule: a
      // slip that gave it a node's address would make the STEREO strip show that node's level
      // while something is cued.
      const cue = cueTap(modelId);
      const owned: Array<[string, MeterTap]> = [
        ...MODELS[modelId].nodes
          .filter((n) => hasMeter(n.id, modelId))
          .flatMap((n) => tapsFor(n.id, modelId).map((t): [string, MeterTap] => [n.id, t])),
        ...(cue ? [["bus.cue", cue] as [string, MeterTap]] : []),
      ];
      for (const [id, t] of owned) {
        for (const a of [t.l, t.r]) {
          if (!a) continue;
          const key = `${a[0]}:${a[1]}`;
          const here = `${id}.${t.key}`;
          if (owner.has(key)) collisions.push(`[${modelId}] ${key} -> ${owner.get(key)} & ${here}`);
          else owner.set(key, here);
        }
      }
      expect(owner.size, modelId).toBeGreaterThan(10);
      if (cue) expect(owner.get(`${cue.l[0]}:${cue.l[1]}`), modelId).toBe("bus.cue.cue");
      expect(collisions).toEqual([]);
    }
  });
});

describe("meter subscription ownership", () => {
  // The broker has one registration process-wide and its unsubscribe takes no
  // address, so a handle held past a takeover would cancel the new owner's stream.
  it("ignores a release from a superseded subscription", async () => {
    const calls: string[] = [];
    vi.spyOn(platform, "vdMetersSubscribe").mockImplementation((addrs) => {
      const tag = addrs.map((a) => a.join(":")).join(",");
      calls.push(`sub ${tag}`);
      return Promise.resolve(() => calls.push(`unsub ${tag}`));
    });

    const first = new MeterStore();
    const second = new MeterStore();
    const releaseFirst = await subscribeMeters(first, [[106, 0]]);
    const releaseSecond = await subscribeMeters(second, [[107, 0]]);

    releaseFirst(); // the displaced consumer catching up — must not cancel #2
    expect(calls).toEqual(["sub 106:0", "sub 107:0"]);

    releaseSecond();
    expect(calls).toEqual(["sub 106:0", "sub 107:0", "unsub 107:0"]);
  });

  it("drops frames from a superseded subscription", async () => {
    let deliver: ((m: { meterId: number; x: number; value: number }) => void) | null = null;
    vi.spyOn(platform, "vdMetersSubscribe").mockImplementation((_addrs, onUpdate) => {
      deliver = onUpdate;
      return Promise.resolve(() => {});
    });

    const stale = new MeterStore();
    await subscribeMeters(stale, [[106, 0]]);
    const staleDeliver = deliver!;
    await subscribeMeters(new MeterStore(), [[107, 0]]);

    // A frame still in flight for the old registration reaches its callback.
    staleDeliver({ meterId: 106, x: 0, value: -200 });
    expect(stale.readingTap({ key: "pregate", label: "PRE GATE", l: [106, 0] })).toBeNull();
  });
});

// A stereo channel has no PRE COMP point and no side chain: the answer is no tap, as a bus gets,
// rather than the package's refusal of a point that does not exist.
describe("sidechainTap on a channel with no PRE COMP point", () => {
  it.each([
    ["URX44V", "ch_5_6"],
    ["URX44", "ch_5_6"],
    ["URX22", "ch_3_4"],
  ])("answers no tap on %s %s", (model, node) => {
    expect(
      tapsFor(node, model).some((t) => t.key === "precomp"),
      "the premise: no PRE COMP tap",
    ).toBe(false);
    expect(tapsFor(node, model).length, "the premise: but it does have taps").toBeGreaterThan(0);
    expect(sidechainTap(node, model)).toBeUndefined();
  });

  it("still answers a mono channel's side chain", () => {
    expect(sidechainTap("ch1", "URX44V")?.key).toBe("sidechain");
  });
});
