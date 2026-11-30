// Device-follow DIRECT path integrity. A device-side edit to a node-local scalar
// (fader / pan / on / gain / level …) is reflected with NO read-back: follow.ts
// routes the notify to readback.applyDirect, which decodes the raw and writes the
// owner node's plan slot. Unlike the scoped path (which reuses applyDeviceState
// verbatim, so it can never drift from a full read), applyDirect is a SEPARATE
// switch — its decoder + target slot must independently agree with what a full
// readback would produce, or a device-side change would land differently through
// direct vs. scoped follow. These pin two contracts the existing suites do not:
//
//  1. Every param the catalog flags follow: "direct" is actually handled by
//     applyDirect (returns true). A new direct param added to params.ts but
//     forgotten here would silently fall back to a scoped read — correct, but the
//     no-read-back optimization is lost and a decoder bug would be masked.
//  2. emit ∘ applyDirect is a fixed point: applying an emitted command's raw back
//     through applyDirect and re-emitting reproduces the same broker value. This
//     is the direct-path twin of completeness.test.ts's emit ∘ readback fixed
//     point, and catches a wrong decoder (e.g. vdToPan where vdToLevel is meant)
//     or a write to the wrong plan slot.

import { describe, expect, it } from "vitest";
import { getModel } from "../../models";
import { emptyPlan, ensureFixedConnections, setExclusiveConnection, type Plan } from "../plan";
import { applyDirect } from "./readback";
import { planToCommands } from "./translate";
import type { ParamName, ParamSpec } from "./params";
import { PARAMS } from "./params";
import { LEVEL_OFF_DB, VD_LEVEL_OFF } from "./vd";

const model = getModel("URX44V");

const DIRECT_NAMES: ParamName[] = (Object.entries(PARAMS as Record<string, ParamSpec>) as [ParamName, ParamSpec][])
  .filter(([, spec]) => spec.follow === "direct")
  .map(([name]) => name);

// CH 1 and CH 2 read jacks 1 and 2, so both jacks' A.Gain is emitted.
function base(): Plan {
  const plan = emptyPlan("URX44V");
  ensureFixedConnections(model, plan);
  setExclusiveConnection(plan, "in.micline_1_2:out", "ch1:in", "source");
  setExclusiveConnection(plan, "in.micline_1_2:out", "ch2:in", "source");
  return plan;
}

// A plan seeded so every follow: "direct" param is actually emitted (some are
// only emitted when the plan carries the value, e.g. bus master fader / OSC level).
function seeded(): Plan {
  const plan = base();
  plan.nodeParams["bus.stereo"] = { level: -3, pan: -10, on: false };
  plan.nodeParams["bus.mix1"] = { level: -5, on: false, pan: 5, panLink: true };
  plan.nodeParams["bus.mon1"] = { on: false, level: -6, phonesLevel: 5 };
  plan.nodeParams["bus.mon2"] = { on: true, level: -12, phonesLevel: 3 };
  plan.nodeParams["bus.osc"] = { osc: { on: true, level: -20, mode: 0 } };
  plan.nodeParams["bus.fx1"] = { level: -4, pan: 8, on: false };
  plan.nodeParams["ch1"] = { on: false };
  plan.nodeParams["in.micline_1_2"] = { gainL: 20, gainR: 31 };
  return plan;
}

describe("device-follow direct path is complete over the catalog", () => {
  it('every follow: "direct" param is handled by applyDirect (no silent scoped fallback)', () => {
    // Each param on a node that owns it: ch1 for a channel's, the MIC/LINE node that holds the jack
    // for A.Gain, and the bus for a bus's, whose value the control package decodes as that bus's. A
    // param missing from the switch returns false and would be caught here (it would silently
    // degrade to a scoped read at runtime).
    const OWNER: Partial<Record<string, string>> = {
      HA_GAIN: "in.micline_1_2",
      OUT_FADER: "bus.mix1",
      OUT_MASTER_BAL: "bus.mix1",
      OUT_MASTER_ON: "bus.mix1",
      TO_ST: "bus.mix1",
      PAN_LINK: "bus.mix1",
      MONITOR_ON: "bus.mon1",
      MONITOR_LEVEL: "bus.mon1",
      PHONES_LEVEL: "bus.mon1",
      STEREO_MASTER_FADER: "bus.stereo",
      STEREO_MASTER_ON: "bus.stereo",
      STEREO_MASTER_BAL: "bus.stereo",
      FX_CHANNEL_FADER: "bus.fx1",
      FX_CHANNEL_BAL: "bus.fx1",
      FX_CHANNEL_ON: "bus.fx1",
      OSC_ON: "bus.osc",
      OSC_LEVEL: "bus.osc",
    };
    for (const name of DIRECT_NAMES) {
      const owner = OWNER[name] ?? "ch1";
      expect.soft(applyDirect(base(), owner, name, 0), name).toBe(true);
    }
  });

  it("the seeded plan actually emits a command for every direct param", () => {
    // Guards the fixed-point test below against a false pass: if a direct param
    // stopped being emitted, its round trip would vanish silently. Every direct
    // ParamName must appear at least once in the seeded command set.
    const emitted = new Set(planToCommands(model, seeded()).map((c) => c.name));
    const missing = DIRECT_NAMES.filter((n) => !emitted.has(n));
    expect(missing).toEqual([]);
  });
});

describe("emit ∘ applyDirect fixed point (direct follow reflects a device edit correctly)", () => {
  it("applying each emitted direct command's raw back through applyDirect re-emits the same broker value", () => {
    const src = seeded();
    const directCmds = planToCommands(model, src).filter((c) => DIRECT_NAMES.includes(c.name) && c.node !== undefined);
    expect(directCmds.length).toBeGreaterThan(0);
    expect(
      directCmds.filter((c) => c.name === "HA_GAIN").map((c) => c.y),
      "the premise: both jacks of the pair are emitted",
    ).toEqual([0, 1]);

    for (const cmd of directCmds) {
      // Reflect the device-reported raw into a fresh plan through the direct path,
      // exactly as follow.ts does on a notify (no read-back).
      const dst = base();
      const ok = applyDirect(dst, cmd.node!, cmd.name, cmd.vdValue, cmd.y);
      expect.soft(ok, `${cmd.name}@${cmd.node}`).toBe(true);

      // Re-translate: the same address must carry the same broker value, i.e. the
      // decoder + target slot applyDirect chose invert the encoder translate used.
      const reEmit = planToCommands(model, dst).find(
        (c) => c.paramId === cmd.paramId && c.x === cmd.x && c.y === cmd.y,
      );
      expect.soft(reEmit?.vdValue, `${cmd.name}@${cmd.paramId}:${cmd.x}:${cmd.y}`).toBe(cmd.vdValue);
    }
  });

  it("a direct on/off toggle round-trips both states (polarity is not inverted)", () => {
    // Independent of the encoded default: force each boolean direct param through
    // both raw states and confirm the re-emit matches, so a flipped polarity in
    // applyDirect (e.g. treating 0 as ON) is caught.
    const boolNames = DIRECT_NAMES.filter((n) => (PARAMS as Record<string, ParamSpec>)[n].encoding === "bool");
    const src = seeded();
    for (const name of boolNames) {
      const sample = planToCommands(model, src).find((c) => c.name === name && c.node !== undefined);
      if (!sample) continue;
      for (const raw of [0, 1]) {
        const dst = base();
        applyDirect(dst, sample.node!, name, raw);
        const reEmit = planToCommands(model, dst).find(
          (c) => c.paramId === sample.paramId && c.x === sample.x && c.y === sample.y,
        );
        expect.soft(reEmit?.vdValue, `${name}=${raw}`).toBe(raw);
      }
    }
  });
});

// A channel's basic controls are decoded with the control package's channel number, which only a
// mixer channel has: on any other node the announcement is not applied directly, and the node's
// own read takes it.
describe("a basic channel control announced on a node that is no mixer channel", () => {
  it("is not applied directly", () => {
    for (const name of ["CH_FADER", "CH_PAN", "CH_ON"] as const)
      expect(applyDirect(base(), "bus.mix1", name, 0), name).toBe(false);
  });
});

describe("Pan Link turned off on the unit", () => {
  // The unit leaves every send pan into the MIX where Pan Link held it — at its source's pan —
  // and announces none of it, so the notify for the switch is what carries the send pans into
  // the plan. A send pan the plan held from before the link would otherwise go out on the next
  // write and move the send away from where the unit left it.
  const sendPan = (plan: Plan, from: string, to: string): number | undefined =>
    plan.connections.find((c) => c.from === `${from}:out` && c.to === `${to}:in`)?.params?.pan;
  const linked = (): Plan => {
    const plan = base();
    plan.nodeParams["bus.mix1"] = { panLink: true };
    for (const [src, pan] of [
      ["ch1", -20],
      ["ch_5_6", 30],
      ["bus.fx1", 10],
    ] as const) {
      for (const c of plan.connections) {
        if (c.from !== `${src}:out`) continue;
        if (c.to === "bus.stereo:in") c.params = { ...c.params, pan };
        if (c.to === "bus.mix1:in" || c.to === "bus.mix2:in") c.params = { ...c.params, pan: 40 };
      }
    }
    return plan;
  };

  it("takes each send pan into that MIX to its source's pan when the link goes off", () => {
    const plan = linked();
    expect(applyDirect(plan, "bus.mix1", "PAN_LINK", 0)).toBe(true);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(false);
    expect(sendPan(plan, "ch1", "bus.mix1")).toBe(-20);
    expect(sendPan(plan, "ch_5_6", "bus.mix1")).toBe(30);
    expect(sendPan(plan, "bus.fx1", "bus.mix1")).toBe(10);
    // Only the MIX whose link went off.
    expect(sendPan(plan, "ch1", "bus.mix2")).toBe(40);
  });

  // Turned on, the unit sets them to the same place, unannounced as well.
  it("takes each send pan into that MIX to its source's pan when the link goes on", () => {
    const plan = linked();
    plan.nodeParams["bus.mix1"] = { panLink: false };
    expect(applyDirect(plan, "bus.mix1", "PAN_LINK", 1)).toBe(true);
    expect(plan.nodeParams["bus.mix1"]?.panLink).toBe(true);
    expect(sendPan(plan, "ch1", "bus.mix1")).toBe(-20);
    expect(sendPan(plan, "ch_5_6", "bus.mix1")).toBe(30);
    expect(sendPan(plan, "bus.fx1", "bus.mix1")).toBe(10);
    expect(sendPan(plan, "ch1", "bus.mix2")).toBe(40);
  });

  it("leaves the send pans alone when the link stays where it was", () => {
    for (const [from, raw] of [
      [true, 1],
      [false, 0],
    ] as const) {
      const plan = linked();
      plan.nodeParams["bus.mix1"] = { panLink: from };
      applyDirect(plan, "bus.mix1", "PAN_LINK", raw);
      expect(sendPan(plan, "ch1", "bus.mix1"), `${from} -> ${raw}`).toBe(40);
    }
  });

  // While the link holds, a source moved on the unit carries its send pans into the MIX with
  // it, and the notify for the source is the only one that arrives: a mono channel's PAN, a
  // stereo channel's BAL (both CH_PAN) and an FX channel's BAL.
  it("carries a linked MIX's send pans with a source moved on the unit, and no other", () => {
    for (const [src, name] of [
      ["ch1", "CH_PAN"],
      ["ch_5_6", "CH_PAN"],
      ["bus.fx1", "FX_CHANNEL_BAL"],
    ] as const) {
      const plan = linked();
      expect(applyDirect(plan, src, name, -13)).toBe(true);
      expect(sendPan(plan, src, "bus.mix1"), src).toBe(-13);
      expect(sendPan(plan, src, "bus.mix2"), src).toBe(40);
      // Another source's send keeps what it held.
      expect(sendPan(plan, src === "ch1" ? "ch_5_6" : "ch1", "bus.mix1"), src).toBe(40);
    }
  });
});

// A jack's A.Gain is decoded as the control package reads the address: a raw its codec refuses is
// not taken from the notify, and is left to the node's read.
describe("applyDirect and the input stage", () => {
  it("takes no A.Gain from a notify whose raw the package's codec refuses", () => {
    const plan = emptyPlan(model.id);
    expect(applyDirect(plan, "in.micline_1_2", "HA_GAIN", 7100, 0)).toBe(false);
    expect(plan.nodeParams["in.micline_1_2"]?.gainL).toBeUndefined();
    expect(applyDirect(plan, "in.micline_1_2", "HA_GAIN", -750, 0)).toBe(true);
    expect(plan.nodeParams["in.micline_1_2"]?.gainL).toBe(-7.5);
  });
});

// A mixer channel's fader, pan, ON and STEREO assignment are decoded the same way.
describe("applyDirect and the basic channel controls", () => {
  const mainOf = (plan: Plan, node: string) =>
    plan.connections.find((c) => c.from === `${node}:out` && c.to === "bus.stereo:in");

  it("takes no channel value from a notify whose raw the package's codec refuses", () => {
    const plan = emptyPlan(model.id);
    ensureFixedConnections(model, plan);
    expect(applyDirect(plan, "ch1", "CH_FADER", 1001)).toBe(false);
    expect(applyDirect(plan, "ch1", "CH_PAN", 64)).toBe(false);
    expect(applyDirect(plan, "ch1", "CH_ON", 2)).toBe(false);
    expect(applyDirect(plan, "ch1", "STEREO_ASSIGN_ON", 2)).toBe(false);
    expect(mainOf(plan, "ch1")?.params?.level).toBeUndefined();
    expect(plan.nodeParams.ch1?.on).toBeUndefined();
  });

  it("takes one the codec reads, -inf as the -inf notch", () => {
    const plan = emptyPlan(model.id);
    ensureFixedConnections(model, plan);
    expect(applyDirect(plan, "ch1", "CH_FADER", VD_LEVEL_OFF)).toBe(true);
    expect(mainOf(plan, "ch1")?.params?.level).toBe(LEVEL_OFF_DB);
    expect(applyDirect(plan, "ch_5_6", "CH_PAN", -63)).toBe(true);
    expect(mainOf(plan, "ch_5_6")?.params?.pan).toBe(-63);
    expect(applyDirect(plan, "ch1", "CH_ON", 0)).toBe(true);
    expect(plan.nodeParams.ch1?.on).toBe(false);
    expect(applyDirect(plan, "ch1", "STEREO_ASSIGN_ON", 1)).toBe(true);
    expect(mainOf(plan, "ch1")?.params?.on).toBe(true);
  });
});

// A bus's controls — the STEREO and MIX masters, an FX return, TO ST, Pan Link and a MONITOR, its
// PHONES level included — and the oscillator's ON and level are decoded as the control package reads
// them: a raw its codec refuses is left to the node's read.
describe("applyDirect and the bus controls", () => {
  const mainOf = (plan: Plan, node: string) =>
    plan.connections.find((c) => c.from === `${node}:out` && c.to === "bus.stereo:in");
  const seededPlan = (): Plan => {
    const plan = emptyPlan(model.id);
    ensureFixedConnections(model, plan);
    return plan;
  };

  it.each([
    ["a STEREO master fader above +10 dB", "bus.stereo", "STEREO_MASTER_FADER", 1001],
    ["a MIX master ON at a value no switch holds", "bus.mix1", "OUT_MASTER_ON", 2],
    ["a MIX balance past ±63", "bus.mix2", "OUT_MASTER_BAL", 64],
    ["a TO ST at a value no switch holds", "bus.mix1", "TO_ST", 2],
    ["a Pan Link at a value no switch holds", "bus.mix1", "PAN_LINK", 2],
    ["an FX return fader above +10 dB", "bus.fx1", "FX_CHANNEL_FADER", 1001],
    ["an FX return's STEREO assignment at a value no switch holds", "bus.fx2", "STEREO_ASSIGN_ON", 2],
    ["a MONITOR level above +10 dB", "bus.mon1", "MONITOR_LEVEL", 1001],
    ["a PHONES level above 10", "bus.mon2", "PHONES_LEVEL", 101],
    ["a PHONES level on a node with no PHONES output", "bus.stereo", "PHONES_LEVEL", 25],
    ["an oscillator ON at a value no switch holds", "bus.osc", "OSC_ON", 2],
    ["an oscillator level below -96 dB", "bus.osc", "OSC_LEVEL", -9700],
  ] as const)("takes no value from %s", (_, node, name, raw) => {
    const plan = seededPlan();
    const before = JSON.stringify(plan);
    expect(applyDirect(plan, node, name, raw)).toBe(false);
    expect(JSON.stringify(plan), "the plan is left as it was").toBe(before);
  });

  it("takes one the codec reads, -inf as the -inf notch", () => {
    const plan = seededPlan();
    expect(applyDirect(plan, "bus.stereo", "STEREO_MASTER_FADER", VD_LEVEL_OFF)).toBe(true);
    expect(plan.nodeParams["bus.stereo"]?.level).toBe(LEVEL_OFF_DB);
    expect(applyDirect(plan, "bus.mix1", "OUT_FADER", -600)).toBe(true);
    expect(plan.nodeParams["bus.mix1"]?.level).toBe(-6);
    expect(applyDirect(plan, "bus.mix2", "OUT_MASTER_BAL", -63)).toBe(true);
    expect(plan.nodeParams["bus.mix2"]?.pan).toBe(-63);
    expect(applyDirect(plan, "bus.mix1", "TO_ST", 0)).toBe(true);
    expect(mainOf(plan, "bus.mix1")?.params?.on).toBe(false);
    expect(applyDirect(plan, "bus.fx1", "STEREO_ASSIGN_ON", 0)).toBe(true);
    expect(mainOf(plan, "bus.fx1")?.params?.on).toBe(false);
    expect(applyDirect(plan, "bus.fx2", "FX_CHANNEL_BAL", 20)).toBe(true);
    expect(mainOf(plan, "bus.fx2")?.params?.pan).toBe(20);
    expect(applyDirect(plan, "bus.mon2", "MONITOR_ON", 0)).toBe(true);
    expect(plan.nodeParams["bus.mon2"]?.on).toBe(false);
    expect(applyDirect(plan, "bus.mon1", "PHONES_LEVEL", 25)).toBe(true);
    expect(plan.nodeParams["bus.mon1"]?.phonesLevel).toBe(2.5);
    expect(applyDirect(plan, "bus.osc", "OSC_ON", 1)).toBe(true);
    expect(applyDirect(plan, "bus.osc", "OSC_LEVEL", -2050)).toBe(true);
    expect(plan.nodeParams["bus.osc"]?.osc).toMatchObject({ on: true, level: -20.5 });
  });
});
