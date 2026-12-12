import { describe, expect, it } from "vitest";
import {
  EQ_TYPE_GEQ,
  EQ_TYPE_PEQ,
  flattenGeqSide,
  GEQ_BAND_COUNT,
  GEQ_LINK_L_TO_R,
  GEQ_LINK_OFF,
  GEQ_LINK_R_TO_L,
  GEQ_MAX_ACTIVE,
  geqBandMovable,
  geqClamp,
  geqFactory,
  geqLimitRange,
  geqLink,
  geqOffAtRate,
  geqSideState,
  eqTypeWritten,
  setEqType,
  setGeqGain,
  setGeqGains,
  setGeqLimit,
  setGeqLink,
  setGeqOn,
} from "./geq";
import type { NodeParams } from "./plan";
import { defaultPlan, factoryNodeParams } from "../models/initial-state";
import { getModel } from "../models";
import { planToCommands } from "./control/translate";

/** A bus holding the given gains on each side (an index → dB map), the given limits and link. */
function bus(
  nodeId: string,
  l: Record<number, number> = {},
  r: Record<number, number> = {},
  opts: { link?: number; limits?: [number, number] } = {},
): NodeParams {
  const f = geqFactory(nodeId);
  const fill = (side: number, gains: Record<number, number>) => ({
    on: true,
    limit: opts.limits?.[side] ?? 0,
    bands: Array.from({ length: GEQ_BAND_COUNT }, (_, x) => ({ gain: gains[x] ?? 0 })),
  });
  return { eqType: EQ_TYPE_GEQ, eqOn: true, geq: { link: opts.link ?? f.link, sides: [fill(0, l), fill(1, r)] } };
}
const gains = (np: NodeParams | null, side: number): number[] => geqSideState(np ?? undefined, side).gains;
const twelve = Object.fromEntries(Array.from({ length: GEQ_MAX_ACTIVE }, (_, x) => [x, -0.5]));

describe("geqClamp", () => {
  it("pulls a gain into the limit's range and onto 0.5 dB steps", () => {
    expect(geqClamp(10, 2)).toBe(6);
    expect(geqClamp(-10, 2)).toBe(-6);
    expect(geqClamp(6, 3), "-24 dB allows no boost").toBe(0);
    expect(geqClamp(-24, 3)).toBe(-24);
    expect(geqClamp(-24, 0)).toBe(-15);
    expect(geqClamp(0.3, 0)).toBe(0.5);
    expect(Object.is(geqClamp(-0.2, 0), 0), "never -0").toBe(true);
    expect(geqClamp(Infinity, 2)).toBe(6);
    expect(geqClamp(-Infinity, 2)).toBe(-6);
    expect(geqClamp(NaN, 2)).toBeNaN();
  });
});

describe("a document that names less", () => {
  it("reads a side, a link and a limit it does not carry as the unit's factory values", () => {
    expect(geqSideState(undefined, 1)).toEqual({ on: true, limit: 0, gains: Array(GEQ_BAND_COUNT).fill(0) });
    expect(geqSideState({ geq: { sides: [{ bands: [{ gain: -2 }] }] } }, 0).gains.slice(0, 2)).toEqual([-2, 0]);
    expect(geqLink(undefined, "bus.mix2")).toBe(GEQ_LINK_OFF);
    expect(geqLink(undefined, "ch1"), "not a GEQ bus").toBe(GEQ_LINK_OFF);
    expect(geqClamp(20, 9), "a limit off the menu clamps as ±15 dB").toBe(15);
    expect(geqLimitRange(9)).toEqual([-15, 15]);
    expect(geqFactory("ch1").link, "a node with no GEQ ships with no link").toBe(GEQ_LINK_OFF);
  });
});

describe("the factory GEQ", () => {
  it("is off on STEREO and on each MIX, both sides on, ±15 dB, 31 bands at 0", () => {
    expect(geqFactory("bus.stereo").link).toBe(GEQ_LINK_OFF);
    expect(geqFactory("bus.mix1").link).toBe(GEQ_LINK_OFF);
    expect(geqFactory("bus.mix2").link).toBe(GEQ_LINK_OFF);
    const s = geqFactory("bus.mix1").sides!;
    expect(s.map((x) => [x.on, x.limit, x.bands!.length, x.bands!.every((b) => b.gain === 0)])).toEqual([
      [true, 0, 31, true],
      [true, 0, 31, true],
    ]);
  });

  it("is what a new plan holds on all three buses", () => {
    const p = defaultPlan("URX44V");
    for (const id of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
      expect(p.nodeParams[id]?.eqType, id).toBe(EQ_TYPE_PEQ);
      expect(p.nodeParams[id]?.geq, id).toEqual(geqFactory(id));
    }
  });
});

describe("setGeqGain", () => {
  it("sets the band inside the side's limit, and leaves the other side alone while unlinked", () => {
    const np = setGeqGain(bus("bus.stereo", {}, {}, { limits: [2, 0] }), "bus.stereo", 0, 17, 10);
    expect(gains(np, 0)[17]).toBe(6);
    expect(gains(np, 1)[17]).toBe(0);
  });

  it("writes the other side too while the link is on", () => {
    const np = setGeqGain(bus("bus.mix1", {}, {}, { link: GEQ_LINK_L_TO_R }), "bus.mix1", 0, 7, -3);
    expect([gains(np, 0)[7], gains(np, 1)[7]]).toEqual([-3, -3]);
  });

  it("moves the shown side alone where the linked side has twelve away and that band at 0 dB", () => {
    const np = bus("bus.mix1", {}, twelve, { link: GEQ_LINK_L_TO_R });
    const moved = setGeqGain(np, "bus.mix1", 0, 20, -2)!;
    expect([gains(moved, 0)[20], gains(moved, 1)[20]]).toEqual([-2, 0]);
  });

  it("refuses a band at 0 dB once twelve are away from it, and lets a used band move", () => {
    const np = bus("bus.stereo", twelve);
    expect(geqBandMovable(gains(np, 0), 20)).toBe(false);
    expect(setGeqGain(np, "bus.stereo", 0, 20, 1)).toBeNull();
    expect(gains(setGeqGain(np, "bus.stereo", 0, 3, 2), 0)[3]).toBe(2);
    const freed = setGeqGain(np, "bus.stereo", 0, 3, 0)!;
    expect(geqBandMovable(gains(freed, 0), 20), "returning one to 0 dB frees a band").toBe(true);
  });
});

describe("setGeqLimit", () => {
  it("clamps that side's bands, and does not restore them when widened again", () => {
    const narrowed = setGeqLimit(bus("bus.stereo", { 7: -10, 17: 10 }), "bus.stereo", 0, 2);
    expect([gains(narrowed, 0)[7], gains(narrowed, 0)[17]]).toEqual([-6, 6]);
    const widened = setGeqLimit(narrowed, "bus.stereo", 0, 0);
    expect([gains(widened, 0)[7], gains(widened, 0)[17]]).toEqual([-6, 6]);
  });

  it("at -24 dB takes every boost to 0 and keeps the cuts", () => {
    const np = setGeqLimit(bus("bus.mix2", { 7: -6, 17: 6 }, {}, { link: GEQ_LINK_OFF }), "bus.mix2", 0, 3);
    expect([gains(np, 0)[7], gains(np, 0)[17]]).toEqual([-6, 0]);
  });

  it("moves the other side's limit too while linked", () => {
    const np = setGeqLimit(bus("bus.mix1", { 7: -15 }, { 7: -15 }, { link: GEQ_LINK_L_TO_R }), "bus.mix1", 0, 1);
    expect(geqSideState(np, 1).limit).toBe(1);
    expect([gains(np, 0)[7], gains(np, 1)[7]]).toEqual([-12, -12]);
  });
});

describe("setGeqLink", () => {
  it("copies the source side's bands and limit when it turns on", () => {
    const np = setGeqLink(bus("bus.stereo", { 7: -15 }, { 17: 3 }, { limits: [1, 0] }), "bus.stereo", GEQ_LINK_L_TO_R);
    expect(gains(np, 1)[7]).toBe(-15);
    expect(gains(np, 1)[17]).toBe(0);
    expect(geqSideState(np, 1).limit).toBe(1);
    const back = setGeqLink(bus("bus.stereo", { 7: -15 }, { 17: 3 }), "bus.stereo", GEQ_LINK_R_TO_L);
    expect([gains(back, 0)[7], gains(back, 0)[17]]).toEqual([0, 3]);
  });

  it("keeps both sides as they are when it turns off", () => {
    const np = setGeqLink(bus("bus.mix1", { 7: -12 }, { 7: -12 }, { link: GEQ_LINK_L_TO_R }), "bus.mix1", GEQ_LINK_OFF);
    expect([gains(np, 0)[7], gains(np, 1)[7], np.geq?.link]).toEqual([-12, -12, GEQ_LINK_OFF]);
  });
});

describe("the [GEQ] button and Gain Flat", () => {
  it("sets one side's button only", () => {
    const np = setGeqOn(bus("bus.mix1", {}, {}, { link: GEQ_LINK_L_TO_R }), "bus.mix1", 0, false);
    expect([geqSideState(np, 0).on, geqSideState(np, 1).on]).toEqual([false, true]);
  });

  it("zeroes the shown side, and the other one too while linked", () => {
    const unlinked = flattenGeqSide(bus("bus.stereo", { 7: -12, 17: 2 }, { 7: -12 }), "bus.stereo", 0);
    expect([gains(unlinked, 0).every((g) => g === 0), gains(unlinked, 1)[7]]).toEqual([true, -12]);
    const linked = flattenGeqSide(bus("bus.mix1", { 7: -3 }, { 7: -3 }, { link: GEQ_LINK_L_TO_R }), "bus.mix1", 0);
    expect(gains(linked, 1)[7]).toBe(0);
  });
});

describe("setEqType", () => {
  const factory = (nodeId: string) => factoryNodeParams("URX44V", nodeId);

  // The unit's own panel turns the EQ and both sides' [GEQ] on and a MIX's GEQ Link off on a switch either
  // way, and the plan does the same on the app's.
  it("switching either way turns EQ ON and both [GEQ] on, and on a MIX turns the link off", () => {
    const off = (nodeId: string, type: number, link: number): NodeParams => {
      const f = geqFactory(nodeId);
      return { eqType: type, eqOn: false, geq: { ...f, link, sides: f.sides!.map((s) => ({ ...s, on: false })) } };
    };
    const sidesOn = (np: NodeParams) => np.geq?.sides?.map((s) => s.on);
    for (const [from, to] of [
      [EQ_TYPE_PEQ, EQ_TYPE_GEQ],
      [EQ_TYPE_GEQ, EQ_TYPE_PEQ],
    ]) {
      const mix = setEqType(off("bus.mix1", from, GEQ_LINK_L_TO_R), "bus.mix1", to, factory("bus.mix1"));
      expect([mix.eqType, mix.eqOn, sidesOn(mix), mix.geq?.link], `MIX ${from} → ${to}`).toEqual([
        to,
        true,
        [true, true],
        GEQ_LINK_OFF,
      ]);
      const st = setEqType(off("bus.stereo", from, GEQ_LINK_R_TO_L), "bus.stereo", to, factory("bus.stereo"));
      expect([st.eqOn, sidesOn(st), st.geq?.link], `STEREO ${from} → ${to}: its link is left as it was`).toEqual([
        true,
        [true, true],
        GEQ_LINK_R_TO_L,
      ]);
    }
    // A STEREO with no Flex12GEQ in the plan gets none: absent is the factory's, both sides on.
    expect(setEqType({ eqType: EQ_TYPE_PEQ }, "bus.stereo", EQ_TYPE_GEQ, factory("bus.stereo")).geq).toBeUndefined();
  });

  it("switching back to 4band PEQ keeps the Flex12GEQ's bands", () => {
    const np = setEqType(bus("bus.mix1", { 7: -3 }), "bus.mix1", EQ_TYPE_PEQ, factory("bus.mix1"));
    expect([np.eqType, gains(np, 0)[7]]).toEqual([EQ_TYPE_PEQ, -3]);
  });

  // The unit's own panel puts the 4band PEQ and the EQ 1-knob back to their factory values on a
  // switch either way, and the plan does the same on the app's, from each model's factory bus.
  it("switching either way puts the 4band PEQ and EQ 1-knob back to the bus's factory values", () => {
    const tuned: NodeParams = {
      eqOn: true,
      eqOneKnob: { on: true, type: 2, level: 30 },
      eqBands: [
        { on: false, q: 2, freq: 200, gain: 0.5, type: 0 },
        { on: false, q: 3, freq: 630, gain: -0.5 },
        { on: false, q: 4, freq: 2500, gain: 0.5 },
        { on: false, q: 5, freq: 8000, gain: -0.5, type: 0 },
      ],
    };
    for (const modelId of ["URX44V", "URX22"] as const)
      for (const nodeId of ["bus.stereo", "bus.mix1", "bus.mix2"])
        for (const [from, to] of [
          [EQ_TYPE_PEQ, EQ_TYPE_GEQ],
          [EQ_TYPE_GEQ, EQ_TYPE_PEQ],
        ]) {
          const seed = factoryNodeParams(modelId, nodeId)!;
          const next = setEqType({ ...tuned, eqType: from }, nodeId, to, seed);
          expect([next.eqOneKnob, next.eqBands], `${modelId} ${nodeId} ${from} → ${to}`).toEqual([
            seed.eqOneKnob,
            seed.eqBands,
          ]);
          expect(next.eqBands, "a copy, not the factory's own").not.toBe(seed.eqBands);
        }
    // The factory's values, spelled out.
    expect(factory("bus.stereo")).toMatchObject({
      eqOneKnob: { on: false, type: 0, level: 0 },
      eqBands: [
        { on: true, type: 1, q: 0.71, freq: 125, gain: 0 },
        { on: true, q: 0.71, freq: 1000, gain: 0 },
        { on: true, q: 0.71, freq: 4000, gain: 0 },
        { on: true, type: 1, q: 0.71, freq: 10000, gain: 0 },
      ],
    });
  });

  it("the type the bus already runs leaves its 4band PEQ and EQ 1-knob as they were", () => {
    const tuned: NodeParams = { eqType: EQ_TYPE_GEQ, eqOneKnob: { on: false, type: 1, level: 20 } };
    expect(setEqType(tuned, "bus.stereo", EQ_TYPE_GEQ, factory("bus.stereo")).eqOneKnob).toEqual(tuned.eqOneKnob);
    const peq: NodeParams = { eqOneKnob: { on: false, type: 1, level: 20 } };
    expect(setEqType(peq, "bus.stereo", EQ_TYPE_PEQ, factory("bus.stereo")).eqOneKnob, "absent = 4band PEQ").toEqual(
      peq.eqOneKnob,
    );
  });

  it("a switch with no factory group to put back keeps none of the bus's own in its place", () => {
    const tuned: NodeParams = {
      eqType: EQ_TYPE_PEQ,
      eqOneKnob: { on: true, type: 2, level: 30 },
      eqBands: [{ on: false, q: 2, freq: 200, gain: 0.5, type: 0 }],
    };
    for (const missing of [undefined, {}] as (NodeParams | undefined)[]) {
      const next = setEqType(tuned, "bus.mix1", EQ_TYPE_GEQ, missing);
      expect([next.eqOneKnob, next.eqBands], JSON.stringify(missing)).toEqual([undefined, undefined]);
    }
  });
  // An edit names what it asserted, the values it set to what they already held included, so
  // the names are asked of the switch itself: EQ ON and [GEQ] already on and a MIX link already off
  // are still named when the type moves, and nothing past the type when it does not.
  it("names the type, and the EQ ON, [GEQ] and GEQ Link it switches with it", () => {
    const peq: NodeParams = { eqType: EQ_TYPE_PEQ, eqOn: true, geq: geqFactory("bus.mix1") };
    const on: NodeParams = { ...peq, eqType: EQ_TYPE_GEQ };
    const sides = ["geq.sides.0.on", "geq.sides.1.on"];
    expect(eqTypeWritten(peq, "bus.mix1", EQ_TYPE_GEQ)).toEqual(["eqType", "eqOn", ...sides, "geq.link"]);
    expect(eqTypeWritten(peq, "bus.stereo", EQ_TYPE_GEQ)).toEqual(["eqType", "eqOn", ...sides]);
    expect(eqTypeWritten(on, "bus.mix1", EQ_TYPE_PEQ)).toEqual(["eqType", "eqOn", ...sides, "geq.link"]);
    expect(eqTypeWritten(on, "bus.mix1", EQ_TYPE_GEQ), "already on Flex12GEQ").toEqual(["eqType"]);
    expect(eqTypeWritten(peq, "bus.mix1", EQ_TYPE_PEQ), "already on 4band PEQ").toEqual(["eqType"]);
    // Every path `setEqType` moves is named: from an EQ ON off, both [GEQ] off and a linked MIX, each one
    // moves.
    const at = (np: NodeParams, path: string): unknown =>
      path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], np);
    for (const [from, id, type] of [
      [peq, "bus.mix1", EQ_TYPE_GEQ],
      [peq, "bus.stereo", EQ_TYPE_GEQ],
      [on, "bus.mix1", EQ_TYPE_PEQ],
      [on, "bus.stereo", EQ_TYPE_PEQ],
    ] as const) {
      const sidesOff = from.geq!.sides!.map((s) => ({ ...s, on: false }));
      const was: NodeParams = { ...from, eqOn: false, geq: { ...from.geq, link: GEQ_LINK_L_TO_R, sides: sidesOff } };
      const next = setEqType(was, id, type, factory(id));
      const moved = ["eqType", "eqOn", ...sides, "geq.link"].filter((k) => at(next, k) !== at(was, k));
      expect(moved, `${id} → ${type}: the case moves the [GEQ]`).toEqual(expect.arrayContaining(sides));
      expect(eqTypeWritten(was, id, type), `${id} → ${type}`).toEqual(expect.arrayContaining(moved));
    }
  });
});

describe("geqOffAtRate", () => {
  it("above 48 kHz puts each bus on Flex12GEQ back to 4band PEQ with every band at 0, and names it", () => {
    const p = defaultPlan("URX44V");
    p.nodeParams["bus.stereo"] = { ...p.nodeParams["bus.stereo"], ...bus("bus.stereo", { 17: 2 }, { 3: -1 }) };
    p.nodeParams["bus.mix1"] = { ...p.nodeParams["bus.mix1"], eqType: EQ_TYPE_PEQ };
    expect(geqOffAtRate(p, 88_200)).toEqual(["bus.stereo"]);
    expect(p.nodeParams["bus.stereo"]?.eqType).toBe(EQ_TYPE_PEQ);
    expect(
      [...gains(p.nodeParams["bus.stereo"]!, 0), ...gains(p.nodeParams["bus.stereo"]!, 1)].every((g) => g === 0),
    ).toBe(true);
  });

  it("changes nothing at 48 kHz", () => {
    const p = defaultPlan("URX44V");
    p.nodeParams["bus.mix2"] = { ...p.nodeParams["bus.mix2"], ...bus("bus.mix2", { 17: 2 }) };
    expect(geqOffAtRate(p, 48_000)).toEqual([]);
    expect(p.nodeParams["bus.mix2"]?.eqType).toBe(EQ_TYPE_GEQ);
  });
});

describe("GEQ decimal midpoints across edit paths", () => {
  const requests = [0.25, -0.25, 0.75, -0.75];
  it.each([0, 1, 2, 3])("keeps limit %s edits and direct planning on the same lower steps", (limit) => {
    const expected = limit === 3 ? [0, -0.5, 0, -1] : [0, -0.5, 0.5, -1];
    for (const link of [GEQ_LINK_OFF, GEQ_LINK_L_TO_R, GEQ_LINK_R_TO_L]) {
      for (const side of [0, 1]) {
        const values = Object.fromEntries(requests.map((gain, x) => [x, gain]));
        const held = bus("bus.mix1", values, values, { link, limits: [limit, limit] });
        let single = held;
        for (const [x, gain] of requests.entries()) single = setGeqGain(single, "bus.mix1", side, x, gain)!;
        const edits = [
          held,
          setGeqLimit(held, "bus.mix1", side, limit),
          single,
          setGeqGains(
            held,
            "bus.mix1",
            requests.map((gain, x) => [side, x, gain] as const),
          )!,
        ];
        for (const edited of edits) {
          const plan = defaultPlan("URX44V");
          plan.nodeParams["bus.mix1"] = edited;
          const commands = planToCommands(getModel("URX44V"), plan);
          for (const targetSide of link === GEQ_LINK_OFF ? [side] : [0, 1]) {
            const sent = commands.filter(
              (c) =>
                c.setting?.id === "bus.geq.gain" &&
                "bus" in c.setting.target &&
                c.setting.target.bus === "mix-1" &&
                "side" in c.setting.target &&
                c.setting.target.side === (targetSide === 0 ? "left" : "right"),
            );
            expect(sent.slice(0, requests.length).map((c) => c.vdValue / 100)).toEqual(expected);
          }
        }
        expect(gains(held, side).slice(0, 4), "the held readback values are not edited in place").toEqual(requests);
      }
    }
  });

  it("counts the rounded batch gains before applying the twelve-band limit, including the mirror", () => {
    for (const link of [GEQ_LINK_OFF, GEQ_LINK_L_TO_R, GEQ_LINK_R_TO_L]) {
      const held = bus("bus.mix1", twelve, twelve, { link });
      const zero = setGeqGains(held, "bus.mix1", [[0, 20, 0.25]]);
      expect(zero).not.toBeNull();
      expect(gains(zero, 0)[20]).toBe(0);
      expect(gains(zero, 1)[20]).toBe(0);
      expect(setGeqGains(held, "bus.mix1", [[0, 20, -0.25]])).toBeNull();
    }
  });
});
