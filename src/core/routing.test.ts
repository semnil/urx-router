import { describe, it, expect, beforeEach } from "vitest";
import { MODELS } from "../models/index";
import { parseRef, ref } from "../models/types";
import {
  INSERT_FX_PAIR_KEYS,
  applyPairTransition,
  canConnect,
  collapseLanes,
  dropWire,
  duckerKeySource,
  laneSourcesOf,
  laneWireKind,
  takesLanes,
  isBalLinkedPair,
  isFixedConnection,
  isNodeInactive,
  isStereoLinkedPair,
  legalSources,
  legalTargets,
  mirrorLinkedPair,
  mirrorLinkedInsertFx,
  monoPairOf,
  monoPairsInto,
  partnerChannel,
  possibleSources,
  possibleTargets,
  alignLinkedSendPans,
  panLinkedSendPan,
  sendPansToSources,
  withLinkedPartner,
  ruleKind,
  sendHasTap,
  sendIsPreFader,
  sendTapWritable,
  upstreamNodes,
  validatePlan,
  wireShapeBroken,
} from "./routing";
import { connParamContestKey, nodeParamContestKey } from "./plan-history";
import { emptyPlan, setExclusiveConnection, type Plan, type PlanConnection } from "./plan";
import { inputStageOf } from "./control/translate";
import { defaultPlan } from "../models/initial-state";
import {
  BUS_TYPE_FIXED,
  BUS_TYPE_VARI,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
} from "./control/params";
import { isStereoChannel, planToCommands, recordSlots, ROUTING_SELECTORS } from "./control/translate";

const u44 = MODELS.URX44;
// Any effect claiming a 1-of slot: the pair rules never read the value itself.
const INSERT_FX = INSERT_FX_OPTIONS.find((o) => o.slot !== undefined)!.value;

describe("canConnect on URX44", () => {
  let plan: Plan;
  beforeEach(() => {
    plan = emptyPlan("URX44");
  });

  it("allows a legal source select (micline 1/2 -> ch1)", () => {
    expect(canConnect(u44, plan, ref("in.micline_1_2", "out"), ref("ch1", "in")).ok).toBe(true);
  });

  it("rejects an unknown route with noRule", () => {
    const r = canConnect(u44, plan, ref("in.micline_1_2", "out"), ref("out.main", "in"));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("noRule");
  });

  it("rejects an exact duplicate wire with duplicate", () => {
    const from = ref("in.micline_1_2", "out");
    const to = ref("ch1", "in");
    plan.connections.push({ from, to, kind: "source" });
    expect(canConnect(u44, plan, from, to).reason).toBe("duplicate");
  });

  it("rejects a second source into a single-input receiver", () => {
    plan.connections.push({ from: ref("in.micline_1_2", "out"), to: ref("ch1", "in"), kind: "source" });
    const r = canConnect(u44, plan, ref("in.aux", "out"), ref("ch1", "in"));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("singleInput");
  });

  it("accepts summing into a send bus from multiple channels", () => {
    expect(canConnect(u44, plan, ref("ch1", "out"), ref("bus.stereo", "in")).ok).toBe(true);
    plan.connections.push({ from: ref("ch1", "out"), to: ref("bus.stereo", "in"), kind: "send" });
    expect(canConnect(u44, plan, ref("ch2", "out"), ref("bus.stereo", "in")).ok).toBe(true);
  });

  it("accepts MIX 1/2 -> STEREO (TO ST) as a multi-input sendSwitch", () => {
    expect(ruleKind(u44, ref("bus.mix1", "out"), ref("bus.stereo", "in"))).toBe("sendSwitch");
    plan.connections.push({ from: ref("bus.mix1", "out"), to: ref("bus.stereo", "in"), kind: "sendSwitch" });
    expect(canConnect(u44, plan, ref("bus.mix2", "out"), ref("bus.stereo", "in")).ok).toBe(true);
  });

  it("has no CUE bus (a temporary solo bus, cleared at power-off)", () => {
    expect(u44.nodes.some((n) => n.id === "bus.cue")).toBe(false);
    expect(canConnect(u44, plan, ref("ch1", "out"), ref("bus.cue", "in")).reason).toBe("noRule");
    expect(canConnect(u44, plan, ref("bus.cue", "out"), ref("bus.mon1", "in")).reason).toBe("noRule");
  });

  it("keeps a monitor as a single-input source selector", () => {
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("bus.mon1", "in"), kind: "source" });
    expect(canConnect(u44, plan, ref("bus.mix1", "out"), ref("bus.mon1", "in")).reason).toBe("singleInput");
  });

  it("has no USB DAW OUT node (CH n -> DAW n is a fixed internal wire)", () => {
    expect(u44.nodes.some((n) => n.id === "out.usbdaw")).toBe(false);
    expect(canConnect(u44, plan, ref("ch1", "out"), ref("out.usbdaw", "in")).reason).toBe("noRule");
  });

  it("offers paired USB DAW returns as channel sources (but not the bulk-set actions)", () => {
    expect(canConnect(u44, plan, ref("in.usbdaw_1_2", "out"), ref("ch1", "in")).ok).toBe(true);
    expect(canConnect(u44, plan, ref("in.usbdaw_11_12", "out"), ref("ch_5_6", "in")).ok).toBe(true);
    // "All Input" / "All USB DAW" are bulk-set actions, not selectable sources.
    expect(u44.nodes.some((n) => n.id === "in.allinput")).toBe(false);
    expect(u44.nodes.some((n) => n.id === "in.allusbdaw")).toBe(false);
  });

  it("enforces single-input on an output patch", () => {
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("out.main", "in"), kind: "patch" });
    // MAIN OUT takes a MONO IN pair as its one two-wire form, so its refusal names that form.
    expect(canConnect(u44, plan, ref("bus.mix1", "out"), ref("out.main", "in")).reason).toBe("monoPairOnly");
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("bus.mon1", "in"), kind: "source" });
    expect(canConnect(u44, plan, ref("bus.mix1", "out"), ref("bus.mon1", "in")).reason).toBe("singleInput");
  });
});

// What an undo or redo may not leave behind: an input that takes one source with two, or a
// receiver the unit never leaves without a source with none. Only what the change made, so a
// plan that arrived in such a shape is not refused for edits elsewhere.
describe("wireShapeBroken", () => {
  const u44v = MODELS.URX44V;
  const MON1 = ref("bus.mon1", "in");
  const STREAM = Object.keys(u44v.requiredSources)[0];
  const withWires = (base: Plan, wires: Array<[string, string]>): Plan => ({
    ...base,
    connections: [
      ...base.connections,
      ...wires.map(([from, to]) => ({ from, to, kind: ruleKind(u44v, from, to)! }) as PlanConnection),
    ],
  });
  const without = (base: Plan, to: string): Plan => ({
    ...base,
    connections: base.connections.filter((c) => c.to !== to),
  });

  it("names an input that takes one source and is left with two", () => {
    const before = without(defaultPlan("URX44V"), MON1);
    const one = withWires(before, [[ref("bus.stereo", "out"), MON1]]);
    const two = withWires(one, [[ref("bus.mix1", "out"), MON1]]);
    expect(wireShapeBroken(u44v, one, two)).toEqual([MON1]);
    expect(wireShapeBroken(u44v, before, one), "one source is a shape the unit holds").toEqual([]);
  });

  it("names STREAMING left with no source, and nothing else that empties", () => {
    const before = defaultPlan("URX44V");
    expect(
      before.connections.some((c) => c.to === STREAM),
      "the premise: STREAMING has its source",
    ).toBe(true);
    expect(wireShapeBroken(u44v, before, without(before, STREAM))).toEqual([STREAM]);
    expect(wireShapeBroken(u44v, before, without(before, MON1)), "MONITOR may be left empty").toEqual([]);
  });

  it("does not blame the change for a shape the plan already had", () => {
    const base = without(defaultPlan("URX44V"), MON1);
    const two = withWires(base, [
      [ref("bus.stereo", "out"), MON1],
      [ref("bus.mix1", "out"), MON1],
    ]);
    expect(wireShapeBroken(u44v, two, two)).toEqual([]);
  });
});

describe("legalTargets on URX44", () => {
  it("omits an occupied single-input output and keeps free ones", () => {
    const plan = emptyPlan("URX44");
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("out.main", "in"), kind: "patch" });
    const targets = legalTargets(u44, plan, ref("bus.mix1", "out"));
    expect(targets.has(ref("out.main", "in"))).toBe(false);
    expect(targets.has(ref("out.line", "in"))).toBe(true);
  });
});

describe("legalSources on URX44", () => {
  it("offers every input source for an empty channel and none once one is taken", () => {
    const plan = emptyPlan("URX44");
    const ch1In = ref("ch1", "in");
    const sources = legalSources(u44, plan, ch1In);
    expect(sources.has(ref("in.micline_1_2", "out"))).toBe(true);
    expect(sources.has(ref("in.aux", "out"))).toBe(true);
    // A single-input receiver offers nothing more once a source is wired.
    plan.connections.push({ from: ref("in.micline_1_2", "out"), to: ch1In, kind: "source" });
    expect(legalSources(u44, plan, ch1In).size).toBe(0);
  });

  it("keeps offering more senders for a summing bus that already has one", () => {
    const plan = emptyPlan("URX44");
    const busIn = ref("bus.stereo", "in");
    plan.connections.push({ from: ref("ch1", "out"), to: busIn, kind: "send" });
    const sources = legalSources(u44, plan, busIn);
    expect(sources.has(ref("ch2", "out"))).toBe(true);
    // The already-wired sender is excluded as a duplicate.
    expect(sources.has(ref("ch1", "out"))).toBe(false);
  });
});

describe("possibleTargets / possibleSources keep occupied partners", () => {
  it("includes an occupied single-input target that legalTargets omits", () => {
    const plan = emptyPlan("URX44");
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("out.main", "in"), kind: "patch" });
    const from = ref("bus.mix1", "out");
    expect(legalTargets(u44, plan, from).has(ref("out.main", "in"))).toBe(false);
    expect(possibleTargets(u44, from).has(ref("out.main", "in"))).toBe(true);
  });

  it("includes every source of a full single-input receiver that legalSources drops", () => {
    const plan = emptyPlan("URX44");
    const ch1In = ref("ch1", "in");
    plan.connections.push({ from: ref("in.micline_1_2", "out"), to: ch1In, kind: "source" });
    expect(legalSources(u44, plan, ch1In).size).toBe(0);
    expect(possibleSources(u44, ch1In).has(ref("in.aux", "out"))).toBe(true);
  });
});

describe("ruleKind", () => {
  it("returns the declared kind for a legal route", () => {
    expect(ruleKind(u44, ref("ch1", "out"), ref("bus.stereo", "in"))).toBe("send");
  });
  it("returns undefined for an illegal route", () => {
    expect(ruleKind(u44, ref("in.micline_1_2", "out"), ref("out.main", "in"))).toBeUndefined();
  });
});

describe("isFixedConnection", () => {
  it("marks every CH / FX-channel send (STEREO main + MIX/FX) as fixed", () => {
    // Main fader paths into STEREO.
    expect(isFixedConnection(u44, ref("ch1", "out"), ref("bus.stereo", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("ch_5_6", "out"), ref("bus.stereo", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("bus.fx1", "out"), ref("bus.stereo", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("bus.fx2", "out"), ref("bus.stereo", "in"))).toBe(true);
    // CH → MIX / FX sends are fixed too: always wired, on/off carried in params.on.
    expect(isFixedConnection(u44, ref("ch1", "out"), ref("bus.mix1", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("ch_5_6", "out"), ref("bus.fx2", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("bus.fx1", "out"), ref("bus.mix1", "in"))).toBe(true);
    // MIX 1/2 → STEREO ("TO ST") is fixed too (block diagram); on/off in params.on.
    expect(isFixedConnection(u44, ref("bus.mix1", "out"), ref("bus.stereo", "in"))).toBe(true);
    expect(isFixedConnection(u44, ref("bus.mix2", "out"), ref("bus.stereo", "in"))).toBe(true);
  });

  it("leaves the OSC feeds and output patches into STEREO removable", () => {
    expect(isFixedConnection(u44, ref("bus.osc", "out"), ref("bus.stereo", "in"))).toBe(false);
    expect(isFixedConnection(u44, ref("in.micline_1_2", "out"), ref("out.main", "in"))).toBe(false);
  });
});

describe("sendHasTap", () => {
  it("exposes PRE/POST on editable sends (CH/FX -> MIX/FX)", () => {
    expect(sendHasTap(u44, ref("ch1", "out"), ref("bus.mix1", "in"))).toBe(true);
    expect(sendHasTap(u44, ref("bus.fx1", "out"), ref("bus.mix1", "in"))).toBe(true);
    // OSC -> bus is an on/off assign switch (no PRE/POST), not a tapped send.
    expect(sendHasTap(u44, ref("bus.osc", "out"), ref("bus.stereo", "in"))).toBe(false);
  });

  it("drops PRE/POST on the fixed STEREO / FX-channel main-fader paths", () => {
    expect(sendHasTap(u44, ref("ch1", "out"), ref("bus.stereo", "in"))).toBe(false);
    expect(sendHasTap(u44, ref("ch_5_6", "out"), ref("bus.stereo", "in"))).toBe(false);
    expect(sendHasTap(u44, ref("bus.fx1", "out"), ref("bus.stereo", "in"))).toBe(false);
  });

  it("is false for non-send routes (source / patch / sendSwitch)", () => {
    expect(sendHasTap(u44, ref("in.micline_1_2", "out"), ref("ch1", "in"))).toBe(false);
    expect(sendHasTap(u44, ref("bus.stereo", "out"), ref("out.main", "in"))).toBe(false);
    expect(sendHasTap(u44, ref("bus.mix1", "out"), ref("bus.stereo", "in"))).toBe(false);
  });
});

describe("sendTapWritable", () => {
  it("is true for CH -> MIX and FX-channel -> MIX taps (broker max_value=1)", () => {
    expect(sendTapWritable(u44, ref("ch1", "out"), ref("bus.mix1", "in"))).toBe(true);
    expect(sendTapWritable(u44, ref("bus.fx1", "out"), ref("bus.mix1", "in"))).toBe(true);
  });

  it("is false for CH -> FX taps (read-only: broker max_value=0 rejects a PRE write)", () => {
    expect(sendTapWritable(u44, ref("ch1", "out"), ref("bus.fx1", "in"))).toBe(false);
    expect(sendTapWritable(u44, ref("ch_5_6", "out"), ref("bus.fx2", "in"))).toBe(false);
  });

  it("is false where there is no tap at all (STEREO main path, non-send)", () => {
    expect(sendTapWritable(u44, ref("ch1", "out"), ref("bus.stereo", "in"))).toBe(false);
    expect(sendTapWritable(u44, ref("in.micline_1_2", "out"), ref("ch1", "in"))).toBe(false);
  });
});

describe("sendIsPreFader", () => {
  const withTap = (p: Plan, from: string, to: string, tap: "pre" | "post"): PlanConnection => {
    const c = p.connections.find((x) => x.from === ref(from, "out") && x.to === ref(to, "in"))!;
    c.params = { ...c.params, tap };
    return c;
  };

  it("follows the tap into a VARI MIX bus and into an FX bus", () => {
    const p = defaultPlan("URX44");
    p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], busType: BUS_TYPE_VARI };
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.mix1", "pre"))).toBe(true);
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.mix1", "post"))).toBe(false);
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.fx1", "pre"))).toBe(true);
  });

  // A FIXED MIX bus takes every send after the channel fader whatever its tap holds.
  it("is false into a FIXED MIX bus, for a channel and an FX-channel source alike", () => {
    const p = defaultPlan("URX44");
    p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED };
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.mix1", "pre"))).toBe(false);
    expect(sendIsPreFader(u44, p, withTap(p, "bus.fx1", "bus.mix1", "pre"))).toBe(false);
    // Only the bus that is FIXED: the same channel into MIX 2 is still pre-fader.
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.mix2", "pre"))).toBe(true);
  });

  // The STEREO main path is the fader itself and carries no tap, so a stray `pre` on
  // it is not a pre-fader send.
  it("is false on a route with no tap, whatever its params hold", () => {
    const p = defaultPlan("URX44");
    expect(sendIsPreFader(u44, p, withTap(p, "ch1", "bus.stereo", "pre"))).toBe(false);
  });
});

describe("sendPansToSources", () => {
  // Pan Link on sets, and off leaves, every send pan into the MIX at its source's own pan — a
  // mono channel's PAN, a stereo channel's and an FX channel's BAL — and names each send it wrote.
  it("takes every send pan into the MIX to its source's main-path pan, and no other", () => {
    const p = defaultPlan("URX44");
    const conn = (from: string, to: string): PlanConnection =>
      p.connections.find((c) => c.from === ref(from, "out") && c.to === ref(to, "in"))!;
    for (const [src, pan] of [
      ["ch1", -20],
      ["ch_5_6", 30],
      ["bus.fx1", 10],
    ] as const) {
      conn(src, "bus.stereo").params = { ...conn(src, "bus.stereo").params, pan };
      conn(src, "bus.mix1").params = { ...conn(src, "bus.mix1").params, pan: 40 };
      conn(src, "bus.mix2").params = { ...conn(src, "bus.mix2").params, pan: 40 };
    }
    const keys = sendPansToSources(p, "bus.mix1");
    const into = [conn("ch1", "bus.mix1"), conn("ch_5_6", "bus.mix1"), conn("bus.fx1", "bus.mix1")];
    expect(into.map((c) => c.params?.pan)).toEqual([-20, 30, 10]);
    expect(conn("ch1", "bus.mix2").params?.pan).toBe(40);
    expect(keys).toContain(connParamContestKey(ref("ch1", "out"), ref("bus.mix1", "in"), "pan"));
    expect(keys).toContain(connParamContestKey(ref("bus.fx1", "out"), ref("bus.mix1", "in"), "pan"));
    // Every send into the MIX, and only those.
    const sends = p.connections.filter((c) => c.to === ref("bus.mix1", "in") && c.kind === "send");
    expect(keys).toHaveLength(sends.length);
  });
});

describe("alignLinkedSendPans", () => {
  const conn = (p: Plan, from: string, to: string): PlanConnection =>
    p.connections.find((c) => c.from === ref(from, "out") && c.to === ref(to, "in"))!;
  const setPan = (p: Plan, from: string, to: string, pan: number): void => {
    conn(p, from, to).params = { ...conn(p, from, to).params, pan };
  };
  const key = (from: string, to: string): string => connParamContestKey(ref(from, "out"), ref(to, "in"), "pan");

  // While a MIX's Pan Link is on the unit carries each send pan into it with its source's own
  // pan: a mono channel's PAN, a stereo channel's and an FX channel's BAL. The sends into a MIX
  // that is not linked keep what they hold, and so does a send from a source not named.
  it("takes a linked MIX's send pans from the named sources to their positions, and nothing else", () => {
    const p = defaultPlan("URX44");
    p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], panLink: true };
    p.nodeParams["bus.mix2"] = { ...p.nodeParams["bus.mix2"], panLink: false };
    for (const [src, pan] of [
      ["ch1", -13],
      ["ch_5_6", 30],
      ["bus.fx1", 10],
      ["ch2", 20],
    ] as const) {
      setPan(p, src, "bus.stereo", pan);
      setPan(p, src, "bus.mix1", 40);
      setPan(p, src, "bus.mix2", 40);
    }
    const keys = alignLinkedSendPans(p, new Set(["ch1", "ch_5_6", "bus.fx1"]));
    expect(["ch1", "ch_5_6", "bus.fx1"].map((s) => conn(p, s, "bus.mix1").params?.pan)).toEqual([-13, 30, 10]);
    expect(["ch1", "ch_5_6", "bus.fx1"].map((s) => conn(p, s, "bus.mix2").params?.pan)).toEqual([40, 40, 40]);
    expect(conn(p, "ch2", "bus.mix1").params?.pan).toBe(40);
    expect(keys.sort()).toEqual([key("ch1", "bus.mix1"), key("ch_5_6", "bus.mix1"), key("bus.fx1", "bus.mix1")].sort());
    // A second pass has nothing left to move and names nothing.
    expect(alignLinkedSendPans(p, new Set(["ch1", "ch_5_6", "bus.fx1"]))).toEqual([]);
  });

  // FIXED keeps the plan's Pan Link, and the unit's send pans go on following the source there.
  it("aligns a FIXED MIX that holds Pan Link on", () => {
    const p = defaultPlan("URX44");
    p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED, panLink: true };
    setPan(p, "ch1", "bus.stereo", -13);
    setPan(p, "ch1", "bus.mix1", 40);
    expect(alignLinkedSendPans(p, new Set(["ch1"]))).toEqual([key("ch1", "bus.mix1")]);
    expect(conn(p, "ch1", "bus.mix1").params?.pan).toBe(-13);
  });

  // A STEREO-linked pair: in PAN mode each member's send follows that member's own PAN, in BAL
  // mode both follow the pair's one balance, which the plan holds on both members' main paths.
  it("takes a linked pair's sends to each member's position in PAN mode and to the balance in BAL mode", () => {
    for (const [mode, pans, want] of [
      [PAN_BAL_PAN, [-20, 30], [-20, 30]],
      [PAN_BAL_BAL, [-25, -25], [-25, -25]],
    ] as const) {
      const p = defaultPlan("URX44");
      p.nodeParams.ch3 = { ...p.nodeParams.ch3, stereoLink: true, panBal: mode };
      p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], panLink: true };
      setPan(p, "ch3", "bus.stereo", pans[0]);
      setPan(p, "ch4", "bus.stereo", pans[1]);
      setPan(p, "ch3", "bus.mix1", 40);
      setPan(p, "ch4", "bus.mix1", 40);
      expect([...withLinkedPartner(u44, p, "ch3")].sort()).toEqual(["ch3", "ch4"]);
      alignLinkedSendPans(p, withLinkedPartner(u44, p, "ch3"));
      expect([conn(p, "ch3", "bus.mix1").params?.pan, conn(p, "ch4", "bus.mix1").params?.pan]).toEqual(want);
    }
  });

  // A send pan turned under Pan Link lands on the source's own main path into STEREO, and names
  // that path; a plan carrying no such path for the source is left as it is.
  it("puts a Pan Link send pan on the source's main path, and writes nothing where there is none", () => {
    const p = defaultPlan("URX44");
    setPan(p, "ch1", "bus.stereo", -13);
    expect(panLinkedSendPan(p, "ch1", 25)).toEqual([key("ch1", "bus.stereo")]);
    expect(conn(p, "ch1", "bus.stereo").params?.pan).toBe(25);
    p.connections = p.connections.filter((c) => !(c.from === ref("ch2", "out") && c.to === ref("bus.stereo", "in")));
    const before = JSON.stringify(p.connections);
    expect(panLinkedSendPan(p, "ch2", 25)).toEqual([]);
    expect(JSON.stringify(p.connections)).toBe(before);
  });

  it("names a channel alone when its pair is not linked", () => {
    const p = defaultPlan("URX44");
    p.nodeParams.ch3 = { ...p.nodeParams.ch3, stereoLink: false };
    expect([...withLinkedPartner(u44, p, "ch3")]).toEqual(["ch3"]);
  });
});

describe("partnerChannel", () => {
  it("pairs the mono channels (CH1/2, CH3/4) and leaves stereo channels unpaired", () => {
    expect(partnerChannel(u44, "ch1")).toBe("ch2");
    expect(partnerChannel(u44, "ch2")).toBe("ch1");
    expect(partnerChannel(u44, "ch3")).toBe("ch4");
    expect(partnerChannel(u44, "ch_5_6")).toBeUndefined();
  });
});

describe("applyPairTransition", () => {
  let plan: Plan;
  // A channel's CH_PAN is the pan of its fixed send into STEREO; the MIX send is a
  // second pan-carrying send, so the two together cover what the unit moves.
  const pans = (id: string) =>
    (["bus.stereo", "bus.mix1"] as const).map(
      (dest) => plan.connections.find((c) => c.from === ref(id, "out") && c.to === ref(dest, "in"))?.params?.pan,
    );

  beforeEach(() => {
    plan = defaultPlan("URX44");
  });

  it("links into BAL and centres both channels, as the unit does", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
    applyPairTransition(u44, plan, "ch1", { stereoLink: true });
    expect(plan.nodeParams.ch1?.panBal).toBe(PAN_BAL_BAL);
    expect(pans("ch1")).toEqual([0, 0]);
    expect(pans("ch2")).toEqual([0, 0]);
  });

  it("hard-pans odd left and even right in PAN mode", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_PAN };
    applyPairTransition(u44, plan, "ch1", { panBal: PAN_BAL_PAN });
    expect(pans("ch1")).toEqual([-63, -63]);
    expect(pans("ch2")).toEqual([63, 63]);
  });

  it("centres both channels and returns to PAN when the pair is unlinked", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_PAN };
    applyPairTransition(u44, plan, "ch1", { panBal: PAN_BAL_PAN });
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: false };
    applyPairTransition(u44, plan, "ch1", { stereoLink: false });
    expect(plan.nodeParams.ch1?.panBal).toBe(PAN_BAL_PAN);
    expect(pans("ch1")).toEqual([0, 0]);
    expect(pans("ch2")).toEqual([0, 0]);
  });

  // On the unit, the Signal Type transition clears the insert-FX selector and its ON on
  // both members, in either direction and whichever member was holding one.
  const heldInsertFx = (id: string) => [
    plan.nodeParams[id]?.insertFx,
    plan.nodeParams[id]?.insertFxOn,
    plan.nodeParams[id]?.insertFxParams,
  ];

  it("clears both channels' insert FX when the pair is linked", () => {
    // Held by the secondary: either member's effect goes.
    plan.nodeParams.ch2 = {
      ...plan.nodeParams.ch2,
      insertFx: INSERT_FX,
      insertFxOn: true,
      insertFxParams: { "0": 12 },
    };
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
    applyPairTransition(u44, plan, "ch1", { stereoLink: true });
    expect(heldInsertFx("ch1")).toEqual([INSERT_FX_NONE, false, undefined]);
    expect(heldInsertFx("ch2")).toEqual([INSERT_FX_NONE, false, undefined]);
  });

  it("clears both channels' insert FX when the pair is unlinked", () => {
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      stereoLink: true,
      panBal: PAN_BAL_BAL,
      insertFx: INSERT_FX,
      insertFxOn: true,
      insertFxParams: { "0": 12 },
    };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX, insertFxOn: true };
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: false };
    applyPairTransition(u44, plan, "ch1", { stereoLink: false });
    expect(heldInsertFx("ch1")).toEqual([INSERT_FX_NONE, false, undefined]);
    expect(heldInsertFx("ch2")).toEqual([INSERT_FX_NONE, false, undefined]);
  });

  // A loaded plan is dense, so a member left WITHOUT the selector key is one the write sends
  // nothing for. Linked and unlinked again offline, both members still have to write No
  // Effect, or a unit holding an effect keeps it while both panels show none.
  it("leaves both members writing No Effect after a link and an unlink", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX, insertFxOn: true };
    for (const stereoLink of [true, false]) {
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink };
      applyPairTransition(u44, plan, "ch1", { stereoLink });
      mirrorLinkedPair(u44, plan, "ch1");
      mirrorLinkedInsertFx(u44, plan, "ch1");
    }
    const selectors = planToCommands(u44, plan).filter((c) => c.name === "INSERT_FX" && c.node?.startsWith("ch"));
    for (const ch of ["ch1", "ch2"]) {
      expect(
        selectors.filter((c) => c.node === ch).map((c) => c.planValue),
        ch,
      ).toEqual([INSERT_FX_NONE]);
    }
  });

  // A PAN/BAL toggle on its own leaves the pair holding its effect — only a Signal Type
  // transition clears it.
  it("keeps the insert FX when only PAN/BAL switches", () => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL, insertFx: INSERT_FX };
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, insertFx: INSERT_FX, insertFxOn: true };
    applyPairTransition(u44, plan, "ch1", { panBal: PAN_BAL_PAN });
    expect(plan.nodeParams.ch1?.insertFx).toBe(INSERT_FX);
    expect(plan.nodeParams.ch2?.insertFx).toBe(INSERT_FX);
    expect(plan.nodeParams.ch2?.insertFxOn).toBe(true);
  });

  it("leaves a node that is not a pair primary alone", () => {
    const before = JSON.stringify(plan.connections);
    expect(applyPairTransition(u44, plan, "ch2", { stereoLink: true })).toEqual([]); // partner, not primary
    expect(applyPairTransition(u44, plan, "bus.mix1", { stereoLink: true })).toEqual([]);
    expect(JSON.stringify(plan.connections)).toBe(before);
  });

  // What it wrote, for a caller's write witness. Every one of these can be written
  // without moving — the pans it centres are already centred whenever the pair was in
  // BAL, and the insert-FX keys it clears are absent on a member that carried none — so
  // a caller that recovered them from the plan's own diff would recover nothing.
  describe("the keys it reports having written", () => {
    it("names both members' insert FX, the pair's PAN/BAL and every send pan it wrote", () => {
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
      const written = applyPairTransition(u44, plan, "ch1", { stereoLink: true });
      for (const ch of ["ch1", "ch2"])
        for (const key of INSERT_FX_PAIR_KEYS) expect(written).toContain(nodeParamContestKey(ch, key));
      expect(written).toContain(nodeParamContestKey("ch1", "panBal"));
      // Named for the pair, not only for the edited member.
      for (const ch of ["ch1", "ch2"])
        expect(written).toContain(connParamContestKey(ref(ch, "out"), ref("bus.stereo", "in"), "pan"));
    });

    // A member with no params object at all had nothing to delete, and the assertion is
    // the same either way: it carries no insert FX afterwards.
    it("names a member's insert FX even where there was nothing to clear", () => {
      delete plan.nodeParams.ch2;
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
      const written = applyPairTransition(u44, plan, "ch1", { stereoLink: true });
      for (const key of INSERT_FX_PAIR_KEYS) expect(written).toContain(nodeParamContestKey("ch2", key));
    });

    // A PAN/BAL toggle moves the pans and leaves the effect standing, so it names the
    // pans alone — claiming the insert-FX keys there would throw away a device read's
    // answer for a key this call never touched.
    it("names no insert FX when only PAN/BAL switches", () => {
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL };
      const written = applyPairTransition(u44, plan, "ch1", { panBal: PAN_BAL_PAN });
      expect(written).toContain(connParamContestKey(ref("ch1", "out"), ref("bus.stereo", "in"), "pan"));
      for (const ch of ["ch1", "ch2"])
        for (const key of INSERT_FX_PAIR_KEYS) expect(written).not.toContain(nodeParamContestKey(ch, key));
      expect(written).not.toContain(nodeParamContestKey("ch1", "panBal"));
    });
  });
});

describe("isBalLinkedPair / mirrorLinkedPair", () => {
  let plan: Plan;
  const stereoSend = (id: string): PlanConnection | undefined =>
    plan.connections.find((c) => c.from === ref(id, "out") && c.to === ref("bus.stereo", "in") && c.kind === "send");

  beforeEach(() => {
    plan = defaultPlan("URX44");
  });

  it("is true only when the pair is STEREO-linked in BAL mode", () => {
    expect(isBalLinkedPair(u44, plan, "ch1")).toBe(false); // unlinked
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_PAN };
    expect(isBalLinkedPair(u44, plan, "ch1")).toBe(false); // PAN mode
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_BAL };
    expect(isBalLinkedPair(u44, plan, "ch1")).toBe(true); // BAL mode
    expect(isBalLinkedPair(u44, plan, "ch2")).toBe(true); // partner sees the primary's flag
    expect(isBalLinkedPair(u44, plan, "ch3")).toBe(false); // other pair untouched
  });

  it("does not mirror when the pair is unlinked", () => {
    const before = plan.nodeParams.ch2?.hpfFreq;
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpfFreq: 120 };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(false);
    expect(plan.nodeParams.ch2?.hpfFreq).toBe(before); // partner untouched
  });

  it("mirrors node params in PAN mode too, which is what the unit does", () => {
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_PAN, hpfFreq: 120, on: false, eqOn: false };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(plan.nodeParams.ch2?.hpfFreq).toBe(120);
    expect(plan.nodeParams.ch2?.on).toBe(false);
    expect(plan.nodeParams.ch2?.eqOn).toBe(false);
  });

  // The polarity is the pair's exception in EITHER mode: each member keeps its own. The input
  // stage is no member's at all — it is on the jack each one reads — so the mirror writes
  // nothing on an input node.
  it.each([
    ["BAL", PAN_BAL_BAL],
    ["PAN", PAN_BAL_PAN],
  ])("leaves the partner its own polarity and the jacks alone, %s", (_label, panBal) => {
    const jacks = structuredClone(plan.nodeParams["in.micline_1_2"]);
    plan.nodeParams.ch1 = { stereoLink: true, panBal, phase: true, on: false };
    plan.nodeParams.ch2 = {};
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    // The partner carried no phase of its own, so it takes none rather than the source's.
    expect(plan.nodeParams.ch2?.phase).toBeUndefined();
    expect(plan.nodeParams.ch2?.on, "everything else still mirrors").toBe(false);
    expect(plan.nodeParams["in.micline_1_2"], "nothing written on the jacks").toEqual(jacks);
  });

  // Linking is its own rule, and on the unit it copies the secondary's state from the primary
  // — with the input stage left out. A pair on one MIC/LINE node reads two jacks, which are two
  // holders, so both keep their own preamp across the link.
  it("leaves both jacks of a linked pair their own A.Gain and +48V", () => {
    plan.nodeParams["in.micline_1_2"] = {
      ...plan.nodeParams["in.micline_1_2"],
      gainL: 12,
      phantomL: true,
      gainR: 40,
      phantomR: false,
    };
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal: PAN_BAL_BAL };
    applyPairTransition(u44, plan, "ch1", { stereoLink: true });
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(plan.nodeParams["in.micline_1_2"]).toMatchObject({ gainL: 12, phantomL: true, gainR: 40, phantomR: false });
    expect(inputStageOf(u44, plan, "ch1")).toMatchObject({ node: "in.micline_1_2", side: "L" });
    expect(inputStageOf(u44, plan, "ch2")).toMatchObject({ node: "in.micline_1_2", side: "R" });
  });

  // A linked pair on a digital source reads that source's one D.Gain.
  it("reads one D.Gain for a linked pair on a digital source", () => {
    for (const ch of ["ch1", "ch2"]) setExclusiveConnection(plan, "in.aux:out", `${ch}:in`, "source");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true };
    expect(inputStageOf(u44, plan, "ch1")).toMatchObject({ kind: "digital", node: "in.aux" });
    expect(inputStageOf(u44, plan, "ch2")).toMatchObject({ kind: "digital", node: "in.aux" });
  });

  it("carries a send's level / PRE-POST / ON in PAN, and leaves the partner's own pan", () => {
    // The pan is the one thing PAN mode keeps per member — which is what PAN means, and
    // what the unit does while everything around it moves together.
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_PAN };
    const a = stereoSend("ch1")!;
    const b = stereoSend("ch2")!;
    a.params = { ...a.params, level: -6, tap: "pre", on: false, pan: -63 };
    b.params = { ...b.params, pan: 63 };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(stereoSend("ch2")?.params?.level).toBe(-6);
    expect(stereoSend("ch2")?.params?.tap).toBe("pre");
    expect(stereoSend("ch2")?.params?.on).toBe(false);
    expect(stereoSend("ch2")?.params?.pan).toBe(63); // its own, not the source's -63
  });

  it("mirrors node params to the partner, dropping the pair-level fields", () => {
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_BAL, hpfFreq: 120, on: false, eqOn: false };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(plan.nodeParams.ch2?.hpfFreq).toBe(120);
    expect(plan.nodeParams.ch2?.on).toBe(false);
    expect(plan.nodeParams.ch2?.eqOn).toBe(false);
    // The pair-level flags stay on the primary only.
    expect(plan.nodeParams.ch2?.stereoLink).toBeUndefined();
    expect(plan.nodeParams.ch2?.panBal).toBeUndefined();
  });

  it("preserves the primary's pair flags when mirroring from the secondary", () => {
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_BAL };
    plan.nodeParams.ch2 = { hpfFreq: 40 };
    expect(mirrorLinkedPair(u44, plan, "ch2")).toBe(true);
    expect(plan.nodeParams.ch1?.hpfFreq).toBe(40);
    expect(plan.nodeParams.ch1?.stereoLink).toBe(true);
    expect(plan.nodeParams.ch1?.panBal).toBe(PAN_BAL_BAL);
  });

  it("mirrors a send's level / PRE-POST / ON and the shared BAL pan", () => {
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_BAL };
    const a = stereoSend("ch1")!;
    const b = stereoSend("ch2")!;
    a.params = { ...a.params, level: -6, tap: "pre", on: false, pan: -40 };
    b.params = { ...b.params, pan: 40 };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(stereoSend("ch2")?.params?.level).toBe(-6);
    expect(stereoSend("ch2")?.params?.tap).toBe("pre");
    expect(stereoSend("ch2")?.params?.on).toBe(false);
    expect(stereoSend("ch2")?.params?.pan).toBe(-40); // the BAL pan is one shared value
  });
});

// On the unit, the insert FX mirrors on Signal Type alone — a selector write on either
// member reaches the other in PAN mode as well as in BAL, both pointing at one engine
// instance. It takes a pass of its own beside mirrorLinkedPair above, which shares that
// gate and is what names the pair's three insert-FX keys on every edit.
describe("isStereoLinkedPair / mirrorLinkedInsertFx", () => {
  let plan: Plan;
  const link = (panBal: number): void => {
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, stereoLink: true, panBal };
  };

  beforeEach(() => {
    plan = defaultPlan("URX44");
  });

  it("is true in PAN as well as BAL, and false once the pair is unlinked", () => {
    expect(isStereoLinkedPair(u44, plan, "ch1")).toBe(false);
    link(PAN_BAL_PAN);
    expect(isStereoLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(isStereoLinkedPair(u44, plan, "ch2")).toBe(true); // the secondary reads the primary's flag
    expect(isBalLinkedPair(u44, plan, "ch1")).toBe(false); // ... while the BAL gate is shut
    link(PAN_BAL_BAL);
    expect(isStereoLinkedPair(u44, plan, "ch1")).toBe(true);
    expect(isStereoLinkedPair(u44, plan, "ch3")).toBe(false); // other pair untouched
    expect(isStereoLinkedPair(u44, plan, "ch_5_6")).toBe(false); // not a pair at all
  });

  it("copies the selector, its ON and the engine values to the partner in PAN mode", () => {
    link(PAN_BAL_PAN);
    plan.nodeParams.ch1 = {
      ...plan.nodeParams.ch1,
      insertFx: INSERT_FX,
      insertFxOn: true,
      insertFxParams: { "0": 12 },
    };
    expect(mirrorLinkedInsertFx(u44, plan, "ch1")).toBe(true);
    expect(plan.nodeParams.ch2?.insertFx).toBe(INSERT_FX);
    expect(plan.nodeParams.ch2?.insertFxOn).toBe(true);
    expect(plan.nodeParams.ch2?.insertFxParams).toEqual({ "0": 12 });
    // Deep, so a later in-place edit to one member's engine values cannot bleed.
    expect(plan.nodeParams.ch2?.insertFxParams).not.toBe(plan.nodeParams.ch1?.insertFxParams);
  });

  it("mirrors from the secondary, and drops a selection the source no longer holds", () => {
    plan.nodeParams.ch1 = { stereoLink: true, panBal: PAN_BAL_PAN, insertFx: INSERT_FX, insertFxOn: true };
    plan.nodeParams.ch2 = {}; // the source of this mirror holds nothing
    expect(mirrorLinkedInsertFx(u44, plan, "ch2")).toBe(true);
    expect(plan.nodeParams.ch1?.insertFx).toBeUndefined();
    expect(plan.nodeParams.ch1?.insertFxOn).toBeUndefined();
    expect("insertFx" in plan.nodeParams.ch1!).toBe(false); // absent, not held as undefined
    // The pair-level flags are untouched by this mirror.
    expect(plan.nodeParams.ch1?.stereoLink).toBe(true);
  });

  it("is a no-op for an unlinked pair and for a node outside one", () => {
    plan.nodeParams.ch1 = { insertFx: INSERT_FX };
    plan.nodeParams.ch2 = {};
    expect(mirrorLinkedInsertFx(u44, plan, "ch1")).toBe(false);
    expect(mirrorLinkedInsertFx(u44, plan, "bus.stereo")).toBe(false);
    expect(plan.nodeParams.ch2?.insertFx).toBeUndefined();
  });

  it("agrees with the BAL mirror when both run", () => {
    link(PAN_BAL_BAL);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX, insertFxOn: false };
    expect(mirrorLinkedPair(u44, plan, "ch1")).toBe(true);
    const afterBal = structuredClone(plan.nodeParams.ch2);
    expect(mirrorLinkedInsertFx(u44, plan, "ch1")).toBe(true);
    expect(plan.nodeParams.ch2).toEqual(afterBal);
  });
});

// The routes the unit takes and holds when written over the link, beyond its own screen's
// lists: a channel at MAIN / LINE OUT and at a MONITOR, STREAMING and the other MONITOR at a
// MONITOR, a MONITOR at a USB output, STREAMING and a MONITOR at a record track pair.
describe("routes the unit holds over the link", () => {
  it("draws each as a rule, on every model that has the receiver", () => {
    for (const model of Object.values(MODELS)) {
      const has = (id: string) => model.nodes.some((n) => n.id === id);
      const kind = (from: string, to: string) => ruleKind(model, ref(from, "out"), ref(to, "in"));
      const channels = model.nodes.filter((n) => n.kind === "channel").map((n) => n.id);
      const analog = ["out.main", ...(has("out.line") ? ["out.line"] : [])];
      for (const c of channels) {
        for (const o of analog) expect(kind(c, o), `${model.id} ${c} -> ${o}`).toBe("patch");
        for (const mon of ["bus.mon1", "bus.mon2"]) expect(kind(c, mon), `${model.id} ${c} -> ${mon}`).toBe("source");
      }
      expect(kind("bus.stream", "bus.mon1"), model.id).toBe("source");
      expect(kind("bus.mon2", "bus.mon1"), model.id).toBe("source");
      expect(kind("bus.mon1", "bus.mon2"), model.id).toBe("source");
      // A MONITOR's own output never routes back into itself.
      expect(kind("bus.mon1", "bus.mon1"), model.id).toBeUndefined();
      expect(kind("bus.mon2", "bus.mon2"), model.id).toBeUndefined();
      for (const o of ["out.usbmain_a", "out.usbmain_b", "out.usbmain_c", "out.usbsub"])
        for (const mon of ["bus.mon1", "bus.mon2"]) expect(kind(mon, o), `${model.id} ${mon} -> ${o}`).toBe("patch");
      if (has("out.sdrec.t1"))
        for (const t of [1, 8])
          for (const b of ["bus.stream", "bus.mon1", "bus.mon2"])
            expect(kind(b, `out.sdrec.t${t}`), `${model.id} ${b} -> t${t}`).toBe("record");
    }
  });

  it("walks a MONITOR fed from the other MONITOR, both ways round, to an end", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push(
      { from: ref("bus.mon2", "out"), to: ref("bus.mon1", "in"), kind: "source" },
      { from: ref("bus.mon1", "out"), to: ref("bus.mon2", "in"), kind: "source" },
      { from: ref("bus.mon1", "out"), to: ref("out.main", "in"), kind: "patch" },
    );
    expect([...upstreamNodes(plan, "out.main", () => true)].sort()).toEqual(["bus.mon1", "bus.mon2", "out.main"]);
    expect(validatePlan(MODELS.URX44V, plan)).toEqual([]);
  });
});

describe("upstreamNodes", () => {
  // A small explicit chain: two inputs feed a channel each, both channels feed a
  // bus, the bus feeds an output. Ids are arbitrary — the walk only reads
  // connections, not the model.
  const chain: PlanConnection[] = [
    { from: ref("inA", "out"), to: ref("ch1", "in"), kind: "source" },
    { from: ref("inB", "out"), to: ref("ch2", "in"), kind: "source" },
    { from: ref("ch1", "out"), to: ref("bus", "in"), kind: "send" },
    { from: ref("ch2", "out"), to: ref("bus", "in"), kind: "send" },
    { from: ref("bus", "out"), to: ref("out", "in"), kind: "patch" },
  ];
  const planOf = (connections: PlanConnection[]): Plan => ({ ...emptyPlan("URX44"), connections });
  const all = () => true;

  it("collects the whole upstream closure of an output, inclusive", () => {
    const got = upstreamNodes(planOf(chain), "out", all);
    expect([...got].sort()).toEqual(["bus", "ch1", "ch2", "inA", "inB", "out"]);
  });

  it("returns only the node itself for a leaf input", () => {
    expect([...upstreamNodes(planOf(chain), "inA", all)]).toEqual(["inA"]);
  });

  it("does not follow connections rejected by the live predicate", () => {
    // Treat ch2's send into the bus as silent: ch2 and its input drop out.
    const live = (c: PlanConnection) => c.from !== ref("ch2", "out");
    const got = upstreamNodes(planOf(chain), "out", live);
    expect([...got].sort()).toEqual(["bus", "ch1", "inA", "out"]);
  });

  it("follows feeders that shape a node without a wire into it", () => {
    const feeders = (n: string): string[] => (n === "out" ? ["duck"] : []);
    const withKey: PlanConnection[] = [...chain, { from: ref("inA", "out"), to: ref("duck", "in"), kind: "key" }];
    const got = upstreamNodes(planOf(withKey), "out", all, feeders);
    expect([...got].sort()).toEqual(["bus", "ch1", "ch2", "duck", "inA", "inB", "out"]);
    expect([...upstreamNodes(planOf(withKey), "out", all)]).not.toContain("duck");
  });

  it("terminates on a cycle without revisiting", () => {
    const cyclic: PlanConnection[] = [
      { from: ref("a", "out"), to: ref("b", "in"), kind: "send" },
      { from: ref("b", "out"), to: ref("a", "in"), kind: "send" },
    ];
    expect([...upstreamNodes(planOf(cyclic), "a", all)].sort()).toEqual(["a", "b"]);
  });
});

describe("validatePlan on URX44", () => {
  it("passes a freshly seeded factory plan with no problems", () => {
    const plan = defaultPlan("URX44");
    expect(validatePlan(u44, plan)).toEqual([]);
  });

  it("flags a connection with no matching rule as noRule", () => {
    const plan = emptyPlan("URX44");
    const from = ref("in.micline_1_2", "out");
    const to = ref("out.main", "in"); // no such route
    plan.connections.push({ from, to, kind: "source" });
    expect(validatePlan(u44, plan)).toEqual([{ from, to, reason: "noRule" }]);
  });

  it("flags every wire into an over-subscribed single-input receiver as singleInput", () => {
    const plan = emptyPlan("URX44");
    const to = ref("ch1", "in");
    plan.connections.push({ from: ref("in.micline_1_2", "out"), to, kind: "source" });
    plan.connections.push({ from: ref("in.aux", "out"), to, kind: "source" });
    const problems = validatePlan(u44, plan);
    expect(problems.filter((p) => p.reason === "singleInput")).toHaveLength(2);
  });

  it("flags a repeated from->to pair as duplicate", () => {
    const plan = emptyPlan("URX44");
    const conn: PlanConnection = { from: ref("ch1", "out"), to: ref("bus.stereo", "in"), kind: "send" };
    plan.connections.push({ ...conn }, { ...conn });
    expect(validatePlan(u44, plan).some((p) => p.reason === "duplicate")).toBe(true);
  });
});

// isNodeInactive is the shared dim predicate the GRAPH and CONSOLE both read, yet
// had no direct coverage. Each node kind carries its off-state on a different param
// (duckerOn / osc.on / on), and the default polarity differs — a channel is on when
// absent, a ducker/oscillator is off when absent — so each branch needs its own case.
describe("isNodeInactive", () => {
  it("dims a channel / bus / FX / monitor only when its master on is explicitly false", () => {
    const plan = emptyPlan("URX44");
    // Absent params = device default ON, so nothing is dimmed out of the box.
    expect(isNodeInactive(plan, { id: "ch1", kind: "channel" })).toBe(false);
    expect(isNodeInactive(plan, { id: "bus.stereo", kind: "bus" })).toBe(false);
    expect(isNodeInactive(plan, { id: "bus.fx1", kind: "bus" })).toBe(false);
    expect(isNodeInactive(plan, { id: "bus.mon1", kind: "output" })).toBe(false);
    plan.nodeParams.ch1 = { on: false };
    plan.nodeParams["bus.fx1"] = { on: false };
    expect(isNodeInactive(plan, { id: "ch1", kind: "channel" })).toBe(true);
    expect(isNodeInactive(plan, { id: "bus.fx1", kind: "bus" })).toBe(true);
    // on: true reads as active again.
    plan.nodeParams.ch1 = { on: true };
    expect(isNodeInactive(plan, { id: "ch1", kind: "channel" })).toBe(false);
  });

  it("treats a ducker as inactive unless duckerOn is explicitly true (default off)", () => {
    const plan = emptyPlan("URX44");
    // A ducker reads its own duckerOn, not `on`; absent = bypassed = inactive.
    expect(isNodeInactive(plan, { id: "out.ducker1", kind: "ducker" })).toBe(true);
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    expect(isNodeInactive(plan, { id: "out.ducker1", kind: "ducker" })).toBe(false);
    plan.nodeParams["out.ducker1"] = { duckerOn: false };
    expect(isNodeInactive(plan, { id: "out.ducker1", kind: "ducker" })).toBe(true);
    // A stray top-level `on` must NOT flip a ducker (wrong param for this kind).
    plan.nodeParams["out.ducker1"] = { on: true, duckerOn: false };
    expect(isNodeInactive(plan, { id: "out.ducker1", kind: "ducker" })).toBe(true);
  });

  it("treats the oscillator as inactive unless osc.on is explicitly true (default off)", () => {
    const plan = emptyPlan("URX44");
    // The oscillator's off lives under osc.on, and its default polarity is OFF, so a
    // fresh plan shows it dimmed — the inverse of a channel.
    expect(isNodeInactive(plan, { id: "bus.osc", kind: "input" })).toBe(true);
    plan.nodeParams["bus.osc"] = { osc: { on: true } };
    expect(isNodeInactive(plan, { id: "bus.osc", kind: "input" })).toBe(false);
    plan.nodeParams["bus.osc"] = { osc: { on: false } };
    expect(isNodeInactive(plan, { id: "bus.osc", kind: "input" })).toBe(true);
    // osc present but with no `on` key resolves to inactive.
    plan.nodeParams["bus.osc"] = { osc: { level: -14 } };
    expect(isNodeInactive(plan, { id: "bus.osc", kind: "input" })).toBe(true);
  });

  it("tolerates a plan with no nodeParams map at all (optional-chaining guard)", () => {
    // The predicate reads plan.nodeParams?.[id]; a malformed plan missing the map
    // must not throw. Each kind then falls to its default polarity.
    const bare = { ...emptyPlan("URX44"), nodeParams: undefined as never };
    expect(isNodeInactive(bare, { id: "ch1", kind: "channel" })).toBe(false); // default on
    expect(isNodeInactive(bare, { id: "out.ducker1", kind: "ducker" })).toBe(true); // default off
    expect(isNodeInactive(bare, { id: "bus.osc", kind: "input" })).toBe(true); // default off
  });
});

describe("duckerKeySource", () => {
  it("classifies a channel key as pre-fader and a bus key as post-fader", () => {
    expect(duckerKeySource(u44, ref("ch1", "out"), ref("out.ducker1", "in"))).toBe("channel");
    expect(duckerKeySource(u44, ref("ch_5_6", "out"), ref("out.ducker2", "in"))).toBe("channel");
    expect(duckerKeySource(u44, ref("bus.stereo", "out"), ref("out.ducker1", "in"))).toBe("bus");
    expect(duckerKeySource(u44, ref("bus.mix1", "out"), ref("out.ducker1", "in"))).toBe("bus");
  });

  it("is null when the wire is not a ducker key", () => {
    expect(duckerKeySource(u44, ref("ch1", "out"), ref("bus.stereo", "in"))).toBeNull();
    expect(duckerKeySource(u44, ref("ch1", "out"), ref("out.usbmain_b", "in"))).toBeNull();
  });
});

// A USB output takes one source, or the two channels of a MONO IN pair as two wires —
// the unit's "CH 1/2" / "CH 3/4", written L = the primary's slot, R = the partner's. No
// other set of wires is a selection the unit's list offers.
describe("USB output mono pair", () => {
  const USB_OUTS = ["out.usbmain_a", "out.usbmain_b", "out.usbmain_c", "out.usbsub"];
  const into = (plan: Plan, to: string, ...froms: string[]) => {
    for (const f of froms) plan.connections.push({ from: ref(f, "out"), to: ref(to, "in"), kind: "patch" });
  };

  it("takes exactly the model's channel pairs, on the USB and analog outputs and nowhere else", () => {
    for (const model of Object.values(MODELS)) {
      const outs = [...USB_OUTS, "out.main", ...(model.nodes.some((n) => n.id === "out.line") ? ["out.line"] : [])];
      for (const out of outs)
        expect(monoPairsInto(model, ref(out, "in")), `${model.id} ${out}`).toEqual(model.channelPairs);
      // The receivers the same channels reach under another kind take no pair: a MONITOR's
      // source, a channel's own input, a ducker's key, an SD Rec track.
      const others = model.rules.map((r) => r.to).filter((to) => !outs.some((o) => to === ref(o, "in")));
      for (const to of new Set(others)) expect(monoPairsInto(model, to), `${model.id} ${to}`).toEqual([]);
    }
    expect(MODELS.URX22.channelPairs).toEqual([["ch1", "ch2"]]);
  });

  it("names the pair primary first whichever order the wires are in", () => {
    const to = ref("out.usbmain_a", "in");
    expect(monoPairOf(u44, to, [ref("ch3", "out"), ref("ch4", "out")])).toEqual(["ch3", "ch4"]);
    expect(monoPairOf(u44, to, [ref("ch4", "out"), ref("ch3", "out")])).toEqual(["ch3", "ch4"]);
    expect(monoPairOf(u44, to, [ref("ch2", "out"), ref("ch3", "out")])).toBeNull();
    expect(monoPairOf(u44, to, [ref("ch3", "out")])).toBeNull();
    expect(monoPairOf(u44, to, [ref("ch3", "out"), ref("ch4", "out"), ref("ch1", "out")])).toBeNull();
    expect(monoPairOf(u44, ref("out.main", "in"), [ref("ch4", "out"), ref("ch3", "out")])).toEqual(["ch3", "ch4"]);
    expect(monoPairOf(u44, ref("bus.mon1", "in"), [ref("ch3", "out"), ref("ch4", "out")])).toBeNull();
  });

  it("takes the partner as a second wire, and refuses every other second wire", () => {
    const to = ref("out.usbmain_a", "in");
    for (const [held, partner] of [
      ["ch3", "ch4"],
      ["ch4", "ch3"],
    ]) {
      const plan = emptyPlan("URX44");
      into(plan, "out.usbmain_a", held);
      expect(canConnect(u44, plan, ref(partner, "out"), to), `${held} then ${partner}`).toEqual({ ok: true });
      for (const other of ["ch1", "ch2", "ch_5_6", "bus.stereo"])
        expect(canConnect(u44, plan, ref(other, "out"), to).reason, `${held} then ${other}`).toBe("monoPairOnly");
      // The partner is the one legal source a drag back from the port offers.
      expect([...legalSources(u44, plan, to)]).toEqual([ref(partner, "out")]);
    }
  });

  it("takes no third wire, and no channel beside a bus", () => {
    const to = ref("out.usbmain_a", "in");
    const pair = emptyPlan("URX44");
    into(pair, "out.usbmain_a", "ch3", "ch4");
    expect(canConnect(u44, pair, ref("ch1", "out"), to).reason).toBe("monoPairOnly");
    expect(canConnect(u44, pair, ref("ch3", "out"), to).reason).toBe("duplicate");
    expect(legalSources(u44, pair, to).size).toBe(0);
    const bus = emptyPlan("URX44");
    into(bus, "out.usbmain_a", "bus.stereo");
    expect(canConnect(u44, bus, ref("ch3", "out"), to).reason).toBe("monoPairOnly");
    expect(canConnect(u44, bus, ref("bus.mix1", "out"), to).reason).toBe("monoPairOnly");
  });

  it("does not read the pair's Signal Type: two wires are the pair linked or not", () => {
    const to = ref("out.usbmain_a", "in");
    for (const stereoLink of [false, true]) {
      const plan = emptyPlan("URX44");
      plan.nodeParams.ch3 = { stereoLink };
      into(plan, "out.usbmain_a", "ch3");
      expect(canConnect(u44, plan, ref("ch4", "out"), to).ok, `stereoLink ${stereoLink}`).toBe(true);
      into(plan, "out.usbmain_a", "ch4");
      expect(validatePlan(u44, plan), `stereoLink ${stereoLink}`).toEqual([]);
    }
  });

  it("holds a loaded plan to the same sets", () => {
    const u22 = MODELS.URX22;
    const check = (model: typeof u44, froms: string[]) => {
      const plan = emptyPlan(model.id);
      into(plan, "out.usbmain_a", ...froms);
      return validatePlan(model, plan).map((p) => `${p.reason} ${p.from}`);
    };
    expect(check(u44, ["ch3", "ch4"])).toEqual([]);
    expect(check(u44, ["ch4", "ch3"])).toEqual([]);
    expect(check(u44, ["ch1", "ch2"])).toEqual([]);
    expect(check(u22, ["ch1", "ch2"])).toEqual([]);
    // Every wire into the port is named, so every one is something the author can see.
    expect(check(u44, ["ch2", "ch3"])).toEqual(["monoPairOnly ch2:out", "monoPairOnly ch3:out"]);
    expect(check(u44, ["ch3", "ch4", "ch1"])).toEqual([
      "monoPairOnly ch3:out",
      "monoPairOnly ch4:out",
      "monoPairOnly ch1:out",
    ]);
    expect(check(u44, ["bus.stereo", "ch3"])).toEqual(["monoPairOnly bus.stereo:out", "monoPairOnly ch3:out"]);
    expect(check(u22, ["ch_3_4", "ch1"])).toEqual(["monoPairOnly ch_3_4:out", "monoPairOnly ch1:out"]);
    // MAIN OUT takes a pair too; a receiver that takes no pair still says so in its own words.
    const main = emptyPlan("URX44");
    into(main, "out.main", "ch4", "ch3");
    expect(validatePlan(u44, main)).toEqual([]);
    const mon = emptyPlan("URX44");
    for (const f of ["bus.stereo", "bus.mix1"])
      mon.connections.push({ from: ref(f, "out"), to: ref("bus.mon1", "in"), kind: "source" });
    expect(validatePlan(u44, mon).map((p) => p.reason)).toEqual(["singleInput", "singleInput"]);
  });

  // The unit leaves a USB output's source where it was when the pair is linked or
  // unlinked, so the app's transition leaves both wires too.
  it("keeps a USB output's wires through a Signal Type transition", () => {
    const plan = defaultPlan("URX44");
    plan.connections = plan.connections.filter((c) => !USB_OUTS.some((o) => c.to === ref(o, "in")));
    into(plan, "out.usbmain_a", "ch3", "ch4");
    into(plan, "out.usbmain_b", "ch3");
    into(plan, "out.usbmain_c", "ch4");
    const wires = () => plan.connections.filter((c) => c.kind === "patch").map((c) => `${c.from}>${c.to}`);
    const before = wires();
    expect(before.filter((w) => w.includes("usbmain")).length).toBe(4);
    for (const stereoLink of [true, false]) {
      applyPairTransition(u44, plan, "ch3", { stereoLink });
      plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, stereoLink };
      mirrorLinkedPair(u44, plan, "ch3");
      expect(wires(), `stereoLink ${stereoLink}`).toEqual(before);
    }
  });
});

// A receiver that stores its L and R halves apart holds wires carrying `lanes` wherever it holds
// something other than one source's L and R in order: a swap, two sources, one half clear.
describe("an output's halves held apart (lanes)", () => {
  const u44v = MODELS.URX44V;
  const laned = (
    from: string,
    to: string,
    lanes: PlanConnection["lanes"],
    kind = ruleKind(u44v, from, to) ?? "patch",
  ) => ({ from, to, kind, lanes }) as PlanConnection;
  const withWires = (to: string, ...wires: PlanConnection[]): Plan => {
    const plan = emptyPlan("URX44V");
    plan.connections = plan.connections.filter((c) => c.to !== to);
    plan.connections.push(...wires);
    return plan;
  };
  const reasons = (plan: Plan) => validatePlan(u44v, plan).map((p) => `${p.reason} ${p.from} -> ${p.to}`);

  it("names the receivers the selectors and the record tracks write as two halves, and no other", () => {
    for (const model of Object.values(MODELS)) {
      const expected = [
        ...ROUTING_SELECTORS.map(([to]) => to).filter((to) => model.nodes.some((n) => n.id === to)),
        ...recordSlots(model).map((s) => s.id),
      ]
        .map((id) => ref(id, "in"))
        .sort();
      const taking = [...new Set(model.rules.map((r) => r.to))].filter((to) => takesLanes(model, to)).sort();
      expect(taking, model.id).toEqual(expected);
    }
  });

  // A mono channel never shows an L or an R: one part, `M`, at a record track pair as at an output.
  it("gives a mono channel one part wherever it feeds, and every other source an L and an R", () => {
    for (const model of Object.values(MODELS)) {
      for (const rule of model.rules) {
        if (!takesLanes(model, rule.to)) continue;
        const node = parseRef(rule.from).nodeId;
        const mono = model.nodes.find((n) => n.id === node)?.kind === "channel" && !isStereoChannel(node);
        expect(laneSourcesOf(model, rule.from), `${model.id} ${rule.from} -> ${rule.to}`).toEqual(
          mono ? ["M"] : ["L", "R"],
        );
      }
    }
  });

  // The record list names a MONO IN pair by its first channel, so its second channel has no rule
  // into a record track pair; the unit still holds it on one track, and a lane from it is the one
  // route no rule names that a wire may take — never a plain wire, and never a drag.
  it("lets a MONO IN pair's second channel reach a record track pair as a lane only", () => {
    const t1 = "out.sdrec.t1:in";
    for (const model of Object.values(MODELS)) {
      for (const [primary, partner] of model.channelPairs) {
        for (const r of model.rules.filter((x) => x.kind === "record" && x.from === ref(primary, "out")))
          expect(laneWireKind(model, ref(partner, "out"), r.to), `${model.id} ${partner} -> ${r.to}`).toBe("record");
        expect(laneWireKind(model, ref(primary, "out"), "bus.stream:in"), model.id).toBeUndefined();
      }
    }
    expect(laneWireKind(u44v, "ch2:out", "out.usbmain_a:in"), "its own rule there").toBe("patch");
    expect(laneWireKind(u44v, "ch2:out", "out.main:in"), "its own rule there too").toBe("patch");
    expect(laneWireKind(u44v, "ch2:out", "bus.stream:in"), "no record pair, no route").toBeUndefined();
    expect(laneWireKind(u44v, "ch_5_6:out", "bus.stream:in")).toBeUndefined();
    expect(canConnect(u44v, emptyPlan("URX44V"), "ch2:out", t1).reason, "no drag draws it").toBe("noRule");
    const plain = withWires(t1, { from: "ch2:out", to: t1, kind: "record" });
    expect(reasons(plain)).toEqual([`noRule ch2:out -> ${t1}`]);
    const lane = withWires(t1, laned("ch2:out", t1, { L: "M" }, "record"));
    expect(reasons(lane)).toEqual([]);
  });

  it("collapses the shapes a plan holds without lanes, and nothing else", () => {
    const main = "out.main:in";
    const usb = "out.usbmain_a:in";
    expect(collapseLanes(u44v, main, [laned("bus.stereo:out", main, { L: "L", R: "R" })])).toEqual([
      { from: "bus.stereo:out", to: main, kind: "patch" },
    ]);
    expect(collapseLanes(u44v, usb, [laned("ch1:out", usb, { L: "M", R: "M" })])).toEqual([
      { from: "ch1:out", to: usb, kind: "patch" },
    ]);
    expect(collapseLanes(u44v, usb, [laned("ch3:out", usb, { L: "M" }), laned("ch4:out", usb, { R: "M" })])).toEqual([
      { from: "ch3:out", to: usb, kind: "patch" },
      { from: "ch4:out", to: usb, kind: "patch" },
    ]);
    // At a record track pair a MONO IN pair in order is the one wire from its primary, which the
    // record list names the pair by — and a stereo channel in order its one wire, as anywhere.
    const t1 = "out.sdrec.t1:in";
    expect(
      collapseLanes(u44v, t1, [laned("ch1:out", t1, { L: "M" }, "record"), laned("ch2:out", t1, { R: "M" }, "record")]),
    ).toEqual([{ from: "ch1:out", to: t1, kind: "record" }]);
    expect(collapseLanes(u44v, t1, [laned("ch_5_6:out", t1, { L: "L", R: "R" }, "record")])).toEqual([
      { from: "ch_5_6:out", to: t1, kind: "record" },
    ]);
    for (const wires of [
      [laned("bus.stereo:out", main, { L: "R", R: "L" })],
      [laned("bus.stereo:out", main, { L: "L", R: "L" })],
      [laned("bus.stereo:out", main, { L: "L" })],
      [laned("ch4:out", usb, { L: "M" }), laned("ch3:out", usb, { R: "M" })],
      [laned("ch2:out", usb, { L: "M" }), laned("ch3:out", usb, { R: "M" })],
      [laned("bus.mix1:out", main, { L: "L" }), laned("bus.mix2:out", main, { R: "R" })],
      // The plain primary wire at a record pair is the pair, so CH 1 on both tracks stays a lane.
      [laned("ch1:out", t1, { L: "M", R: "M" }, "record")],
      [laned("ch2:out", t1, { L: "M" }, "record"), laned("ch1:out", t1, { R: "M" }, "record")],
      [laned("ch1:out", t1, { L: "M" }, "record"), laned("ch4:out", t1, { R: "M" }, "record")],
    ])
      expect(collapseLanes(u44v, wires[0].to, wires), JSON.stringify(wires)).toBeNull();
  });

  it("takes a swap, two sources and a half clear, on every kind of receiver that takes lanes", () => {
    for (const plan of [
      withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "R", R: "L" })),
      withWires(
        "out.usbmain_a:in",
        laned("ch1:out", "out.usbmain_a:in", { L: "M" }),
        laned("bus.mix1:out", "out.usbmain_a:in", { R: "R" }),
      ),
      withWires("bus.mon1:in", laned("bus.mix2:out", "bus.mon1:in", { R: "L" })),
      withWires("bus.stream:in", laned("bus.stereo:out", "bus.stream:in", { L: "L", R: "L" })),
      withWires(
        "out.sdrec.t1:in",
        laned("bus.stereo:out", "out.sdrec.t1:in", { L: "L" }),
        laned("ch2:out", "out.sdrec.t1:in", { R: "M" }, "record"),
      ),
      withWires(
        "out.sdrec.t1:in",
        laned("ch2:out", "out.sdrec.t1:in", { L: "M" }, "record"),
        laned("ch1:out", "out.sdrec.t1:in", { R: "M" }),
      ),
      withWires("out.sdrec.t2:in", laned("ch3:out", "out.sdrec.t2:in", { L: "M", R: "M" })),
    ])
      expect(reasons(plan), JSON.stringify(plan.connections.filter((c) => c.lanes))).toEqual([]);
  });

  it("refuses lanes the receiver or its sources cannot hold, naming every wire into it", () => {
    const cases: Array<[string, Plan]> = [
      ["lanes on a channel's input source", withWires("ch1:in", laned("in.aux:out", "ch1:in", { L: "L", R: "L" }))],
      [
        "a wire beside lanes carrying none",
        withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "R" }), {
          from: "bus.mix1:out",
          to: "out.main:in",
          kind: "patch",
        }),
      ],
      [
        "one half fed twice",
        withWires(
          "out.main:in",
          laned("bus.stereo:out", "out.main:in", { L: "R" }),
          laned("bus.mix1:out", "out.main:in", { L: "L" }),
        ),
      ],
      ["a mono channel's L side", withWires("out.usbmain_a:in", laned("ch1:out", "out.usbmain_a:in", { L: "L" }))],
      ["a bus's M", withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "M" }))],
      [
        "a mono channel's R side at a record pair",
        withWires("out.sdrec.t1:in", laned("ch1:out", "out.sdrec.t1:in", { L: "R", R: "L" })),
      ],
      [
        "a pair's second channel's L side at a record pair",
        withWires("out.sdrec.t1:in", laned("ch2:out", "out.sdrec.t1:in", { L: "L" }, "record")),
      ],
      [
        "a MONO IN pair in order at a record pair",
        withWires(
          "out.sdrec.t1:in",
          laned("ch1:out", "out.sdrec.t1:in", { L: "M" }),
          laned("ch2:out", "out.sdrec.t1:in", { R: "M" }, "record"),
        ),
      ],
      ["one source in order", withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "L", R: "R" }))],
      [
        "a MONO IN pair in order",
        withWires(
          "out.usbmain_a:in",
          laned("ch3:out", "out.usbmain_a:in", { L: "M" }),
          laned("ch4:out", "out.usbmain_a:in", { R: "M" }),
        ),
      ],
    ];
    for (const [shape, plan] of cases) {
      const into = plan.connections.filter((c) => c.lanes || c.to === plan.connections.find((w) => w.lanes)!.to);
      expect(
        reasons(plan).filter((r) => r.startsWith("laneShape")),
        shape,
      ).toEqual(into.map((c) => `laneShape ${c.from} -> ${c.to}`));
    }
  });

  it("takes a drop onto a receiver holding lanes as a replacement, from the source a lane comes from too", () => {
    const plan = withWires(
      "out.usbmain_a:in",
      laned("ch3:out", "out.usbmain_a:in", { L: "M" }),
      laned("bus.mix1:out", "out.usbmain_a:in", { R: "R" }),
    );
    for (const from of ["ch3:out", "ch4:out", "bus.mix1:out", "bus.stereo:out"]) {
      expect(canConnect(u44v, plan, from, "out.usbmain_a:in").reason, from).toBe("monoPairOnly");
      const drop = dropWire(u44v, plan, from, "out.usbmain_a:in");
      expect(drop.ok && drop.replaces, from).toBe(true);
      if (drop.ok)
        expect(
          drop.connections.filter((c) => c.to === "out.usbmain_a:in"),
          from,
        ).toEqual([{ from, to: "out.usbmain_a:in", kind: "patch" }]);
    }
    const swap = withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "R", R: "L" }));
    expect(canConnect(u44v, swap, "bus.stereo:out", "out.main:in").reason).toBe("monoPairOnly");
    // At a record pair the pair's primary replaces the lanes, its second channel among them, with
    // the pair's one wire.
    const t1 = "out.sdrec.t1:in";
    const apart = withWires(t1, laned("ch2:out", t1, { L: "M" }, "record"), laned("ch1:out", t1, { R: "M" }));
    const drop = dropWire(u44v, apart, "ch1:out", t1);
    expect(drop.ok && drop.replaces).toBe(true);
    if (drop.ok)
      expect(drop.connections.filter((c) => c.to === t1)).toEqual([{ from: "ch1:out", to: t1, kind: "record" }]);
  });

  it("refuses an undo or a redo that leaves lanes the receiver cannot hold", () => {
    const before = withWires("out.main:in", laned("bus.stereo:out", "out.main:in", { L: "R" }));
    const after = structuredClone(before);
    after.connections.push({ from: "bus.mix1:out", to: "out.main:in", kind: "patch" });
    expect(wireShapeBroken(u44v, before, after)).toEqual(["out.main:in"]);
    // The control: the same second wire carrying the other half is a shape the unit holds.
    after.connections.at(-1)!.lanes = { R: "R" };
    expect(wireShapeBroken(u44v, before, after)).toEqual([]);
  });
});
