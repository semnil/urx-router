import { describe, it, expect } from "vitest";
import {
  applyBooleanParams,
  applyCompOneKnobs,
  applyLinkedSendPans,
  applyMbcOneKnobs,
  applyLoadRepairs,
  applyParamRange,
  applyRequiredSources,
  booleanParamProblems,
  compOneKnobProblems,
  insertFxPairProblems,
  insertFxLayoutProblems,
  insertFxSlotProblems,
  isRefusal,
  mbcOneKnobProblems,
  linkedPairProblems,
  linkedSendPanProblems,
  nodeColorProblems,
  needsDecision,
  paramRangeProblems,
  planProblems,
  prepareLoadedPlan,
  requiredSourceProblems,
  sendLevelProblems,
} from "./plan-validate";
import { trackCountAtRate } from "./constraints";
import { fxEffectTypes, fxParams } from "./control/fx-effect";
import { colorControl, nameControl, nodeLeafRules, planToCommands } from "./control/translate";
import { eqResponse } from "./eq-response";
import {
  insertFxDefaults,
  insertFxDriverSlots,
  insertFxFamilyOf,
  insertFxWritableSlots,
} from "./control/insert-fx-effect";
import { sendPansToSources, validatePlan } from "./routing";
import { deserialize, emptyPlan, ensureFixedConnections, fixedConnection, PLAN_VERSION, serialize } from "./plan";
import type { NodeParams, Plan, PlanConnection } from "./plan";
import { getModel, MODEL_IDS } from "../models";
import { defaultPlan } from "../models/initial-state";
import { ref } from "../models/types";
import { connParamContestKey, nodeColorContestKey, nodeNameContestKey, nodeParamContestPath } from "./plan-history";
import {
  BUS_TYPE_FIXED,
  COMP_EQ_SSMCS,
  COMP_ONE_KNOB_ON,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  OUTPUT_INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
} from "./control/params";
import type { InsertFxOption, InsertFxSlot } from "./control/params";

// The slot facts come off the catalog rather than being listed here, so a family
// added to INSERT_FX_OPTIONS with a new slot joins these cases without an edit.
const bySlot = (options: InsertFxOption[]): Map<InsertFxSlot, InsertFxOption[]> => {
  const map = new Map<InsertFxSlot, InsertFxOption[]>();
  for (const o of options) if (o.slot) map.set(o.slot, [...(map.get(o.slot) ?? []), o]);
  return map;
};
const INPUT_SLOTS = bySlot(INSERT_FX_OPTIONS);

describe("insertFxSlotProblems", () => {
  const u44v = getModel("URX44V");

  it("reports nothing for a plan with at most one holder per slot", () => {
    const plan = emptyPlan("URX44V");
    let ch = 1;
    for (const [, options] of INPUT_SLOTS) plan.nodeParams[`ch${ch++}`] = { insertFx: options[0].value };
    plan.nodeParams["bus.stereo"] = { insertFx: OUTPUT_INSERT_FX_OPTIONS.find((o) => o.slot === "out-dyn")!.value };
    expect(insertFxSlotProblems(u44v, plan)).toEqual([]);
    expect(planProblems(u44v, plan)).toEqual([]);
  });

  it("names the contended slot and every node claiming it", () => {
    for (const [slot, options] of INPUT_SLOTS) {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["ch1"] = { insertFx: options[0].value };
      plan.nodeParams["ch3"] = { insertFx: options[options.length - 1].value };
      const problems = insertFxSlotProblems(u44v, plan);
      expect(problems).toHaveLength(1);
      expect(problems[0].reason).toBe("insertFxSlot");
      expect(problems[0].slot).toBe(slot);
      expect([...problems[0].nodes].sort()).toEqual(["ch1", "ch3"]);
      // The wire validator knows nothing about slots; the loader composes the two — with the refusal of
      // two effects laying one engine out differently, where the slot's two ends are such a pair.
      expect(validatePlan(u44v, plan)).toEqual([]);
      expect(planProblems(u44v, plan)).toEqual([...insertFxLayoutProblems(u44v, plan), ...problems]);
    }
  });

  // Two holders of one engine with different layouts are a refusal: the unit keeps both
  // selections and runs the one written last, and the control package writes none of that engine's values.
  describe("insertFxLayoutProblems", () => {
    const u22 = getModel("URX22");
    it("refuses two guitar amp variants on two inputs, and not one variant on both", () => {
      const plan = emptyPlan("URX22");
      plan.nodeParams.ch1 = { insertFx: 256 };
      plan.nodeParams.ch2 = { insertFx: 257 };
      const problems = insertFxLayoutProblems(u22, plan);
      expect(problems).toEqual([
        { reason: "insertFxLayout", engine: 697, nodes: ["ch1", "ch2"], effects: ["clean", "crunch"] },
      ]);
      expect(problems.every(isRefusal)).toBe(true);
      plan.nodeParams.ch2 = { insertFx: 256 };
      expect(insertFxLayoutProblems(u22, plan)).toEqual([]);
    });

    it("takes the two Companders for one layout, and leaves their slot collision the warning", () => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams.ch1 = { insertFx: 1793 };
      plan.nodeParams.ch2 = { insertFx: 1794 };
      expect(insertFxLayoutProblems(u44v, plan)).toEqual([]);
      expect(planProblems(u44v, plan).map((p) => p.reason)).toEqual(["insertFxSlot"]);
    });

    it("refuses an output Compander beside the Multi-band compressor", () => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["bus.stereo"] = { insertFx: 1794 };
      plan.nodeParams["bus.mix2"] = { insertFx: 1792 };
      expect(insertFxLayoutProblems(u44v, plan).map((p) => p.effects)).toEqual([["compander-s", "multi-band-comp"]]);
    });

    it("counts a linked pair once, and an effect off a holder's menu as No Effect", () => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams.ch1 = { stereoLink: true, insertFx: 256 };
      plan.nodeParams.ch2 = { insertFx: 256 };
      plan.nodeParams.ch3 = { insertFx: 1792 };
      expect(insertFxLayoutProblems(u44v, plan)).toEqual([]);
      plan.nodeParams.ch3 = { insertFx: 258 };
      expect(insertFxLayoutProblems(u44v, plan).map((p) => p.nodes)).toEqual([["ch1", "ch3"]]);
    });
  });

  it("reports the output buses sharing their one slot", () => {
    const plan = emptyPlan("URX44V");
    const [a, b] = OUTPUT_INSERT_FX_OPTIONS.filter((o) => o.slot === "out-dyn");
    plan.nodeParams["bus.stereo"] = { insertFx: a.value };
    plan.nodeParams["bus.mix1"] = { insertFx: b.value };
    const problems = insertFxSlotProblems(u44v, plan);
    expect(problems).toHaveLength(1);
    expect(problems[0].slot).toBe("out-dyn");
    expect([...problems[0].nodes].sort()).toEqual(["bus.mix1", "bus.stereo"]);
  });

  // A STEREO-linked pair is one holder (the app mirrors the selection onto both members,
  // as the unit does in PAN and BAL alike), so reopening a file the app itself saved must
  // not read as a collision — while a third node claiming the same slot still does.
  it("counts a linked pair once in either PAN/BAL mode, and still reports a third node", () => {
    for (const panBal of [PAN_BAL_BAL, PAN_BAL_PAN]) {
      for (const [slot, options] of INPUT_SLOTS) {
        const plan = emptyPlan("URX44V");
        plan.nodeParams["ch1"] = { stereoLink: true, panBal, insertFx: options[0].value };
        plan.nodeParams["ch2"] = { insertFx: options[0].value };
        expect(planProblems(u44v, plan)).toEqual([]);
        plan.nodeParams["ch3"] = { insertFx: options[options.length - 1].value };
        const problems = insertFxSlotProblems(u44v, plan);
        expect(problems).toHaveLength(1);
        expect(problems[0].slot).toBe(slot);
        expect([...problems[0].nodes].sort()).toEqual(["ch1", "ch3"]);
      }
    }
  });

  // A linked pair holds ONE insert effect between its two channels. A document that gives
  // the two members different values describes no state the unit can be in — it keeps one
  // selector, one bypass and one engine for the pair — and nothing downstream repairs it:
  // `translate` emits each channel from its own params. So it is refused, not warned about.
  describe("a STEREO-linked pair that disagrees with itself", () => {
    const linked = (ch1: Record<string, unknown>, ch2: Record<string, unknown>): Plan => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["ch1"] = { stereoLink: true, ...ch1 };
      plan.nodeParams["ch2"] = { ...ch2 };
      return plan;
    };
    const AMP = INSERT_FX_OPTIONS.find((o) => o.label === "Clean")!.value;
    const COMP_H = INSERT_FX_OPTIONS.find((o) => o.label === "Compander-H")!.value;
    const COMP_S = INSERT_FX_OPTIONS.find((o) => o.label === "Compander-S")!.value;

    it.each([
      // The load gives each selected effect its own type's defaults, and the two companders
      // come up at different ones, so the engine values the write sends differ as well.
      ["the selector", { insertFx: COMP_H }, { insertFx: COMP_S }, ["insertFx", "insertFxParams"]],
      ["the bypass", { insertFx: COMP_H, insertFxOn: true }, { insertFx: COMP_H, insertFxOn: false }, ["insertFxOn"]],
      [
        // Slot 6 is the compander's Threshold — a slot the write SENDS. Slot 0 is the
        // engine's own type id and never goes out, so a pair differing only there is
        // covered below as a state the unit can satisfy.
        "the engine values",
        { insertFx: COMP_H, insertFxParams: { "6": -1200 } },
        { insertFx: COMP_H, insertFxParams: { "6": -1300 } },
        ["insertFxParams"],
      ],
      // The member the document leaves out is filled with the factory value, so omitting
      // one side is a disagreement too — and the report has to say so, since "I only set
      // it on one channel" is the likeliest way to author this by hand. The named side's
      // engine values are its type's defaults, which No Effect sends none of.
      ["one side omitted", { insertFx: COMP_H, insertFxOn: true }, {}, ["insertFx", "insertFxOn", "insertFxParams"]],
      // Several at once: every disagreeing key is named, not just the first.
      [
        "all three",
        { insertFx: AMP, insertFxOn: true, insertFxParams: { "6": 1 } },
        { insertFx: COMP_H },
        ["insertFx", "insertFxOn", "insertFxParams"],
      ],
    ])("refuses the document when %s disagrees", (_name, ch1, ch2, keys) => {
      const problems = insertFxPairProblems(u44v, linked(ch1, ch2));
      expect(problems).toHaveLength(1);
      expect(problems[0].nodes).toEqual(["ch1", "ch2"]);
      expect(problems[0].keys).toEqual(keys);
      // A refusal, not a decision: there is no state of the unit that satisfies it.
      expect(isRefusal(problems[0])).toBe(true);
      expect(needsDecision(problems[0])).toBe(false);
      expect(planProblems(u44v, linked(ch1, ch2))).toContainEqual(problems[0]);
    });

    it.each([
      ["both members agree", { insertFx: COMP_H, insertFxOn: true }, { insertFx: COMP_H, insertFxOn: true }],
      // Both omitted: the fill gives each the same factory value, so there is nothing to
      // disagree about — the everyday plan that simply says nothing about insert FX.
      ["neither member names one", {}, {}],
      // One side omitted and the other holds exactly what the fill would supply.
      ["the named side matches the factory value", { insertFx: INSERT_FX_NONE, insertFxOn: false }, {}],
      [
        "the engine values match",
        { insertFx: COMP_H, insertFxParams: { "0": 12 } },
        { insertFx: COMP_H, insertFxParams: { "0": 12 } },
      ],
      // The side that names no engine value is given the type's defaults, which is what the
      // other side wrote.
      [
        "one side writes the type's defaults and the other none",
        { insertFx: COMP_H, insertFxParams: { "compander:6": -1000, "compander:7": 350 } },
        { insertFx: COMP_H },
      ],
    ])("says nothing when %s", (_name, ch1, ch2) => {
      expect(insertFxPairProblems(u44v, linked(ch1, ch2))).toEqual([]);
    });

    // Documents that LOOK different and reach the unit as ONE state. Each is a refusal the
    // stored-value comparison this replaced would have made, and each would have been a load
    // the operator could not explain.
    it.each([
      // An off-menu selector is No Effect on the wire, which is what the partner holds.
      ["an off-menu selector beside No Effect", { insertFx: 4242 }, { insertFx: INSERT_FX_NONE }],
      // The bypass goes out as `? 1 : 0`, so every truthy value is one bypass.
      ["a boolean bypass beside a number", { insertFx: COMP_H, insertFxOn: true }, { insertFx: COMP_H, insertFxOn: 1 }],
      // With No Effect selected the unit ignores the switch and the write does not send it.
      [
        "two bypasses under No Effect",
        { insertFx: INSERT_FX_NONE, insertFxOn: true },
        { insertFx: INSERT_FX_NONE, insertFxOn: false },
      ],
      // Slot 0 is the engine's type id; the write skips it.
      [
        "an engine value the write skips",
        { insertFx: COMP_H, insertFxParams: { "0": 12 } },
        { insertFx: COMP_H, insertFxParams: { "0": 13 } },
      ],
      // …and a value under a family the selector does not name is not sent either.
      [
        "an engine value of another family",
        { insertFx: COMP_H, insertFxParams: { "amp:6": 12 } },
        { insertFx: COMP_H, insertFxParams: { "amp:6": 99 } },
      ],
    ])("says nothing about %s", (_name, ch1, ch2) => {
      expect(insertFxPairProblems(u44v, linked(ch1, ch2))).toEqual([]);
    });

    // The control for every case above: an UNLINKED pair holding two different effects is
    // two independent channels. Without it a check that fired on any pair would pass them.
    it("says nothing about a pair that is not linked", () => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["ch1"] = { insertFx: COMP_H, insertFxOn: true };
      plan.nodeParams["ch2"] = { insertFx: COMP_S, insertFxOn: false };
      expect(insertFxPairProblems(u44v, plan)).toEqual([]);
    });

    // …and the OTHER pair of the same model is judged on its own flag.
    it("judges each pair by its own Signal Type", () => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["ch3"] = { stereoLink: true, insertFx: COMP_H };
      plan.nodeParams["ch4"] = { insertFx: COMP_S };
      const problems = insertFxPairProblems(u44v, plan);
      expect(problems).toHaveLength(1);
      expect(problems[0].nodes).toEqual(["ch3", "ch4"]);
    });

    it("covers every model that has a pair", () => {
      for (const id of MODEL_IDS) {
        const model = getModel(id);
        const [a, b] = model.channelPairs[0];
        const plan = emptyPlan(id);
        plan.nodeParams[a] = { stereoLink: true, insertFx: COMP_H };
        plan.nodeParams[b] = { insertFx: COMP_S };
        expect(
          insertFxPairProblems(model, plan).map((p) => p.nodes),
          id,
        ).toEqual([[a, b]]);
      }
    });
  });

  it("ignores No Effect and an unset selection", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["ch1"] = { insertFx: INSERT_FX_NONE };
    plan.nodeParams["ch2"] = { insertFx: INSERT_FX_NONE };
    plan.nodeParams["ch3"] = {};
    expect(insertFxSlotProblems(u44v, plan)).toEqual([]);
  });
});

// The two classes the loader splits on, asked of the composed function the loader
// actually calls. `routing.test.ts` pins that validatePlan finds a ruleless wire;
// what is here is that the finding survives composition with the slot census and
// lands on the refusing side of the split — which is what makes a wire pointing at
// something the model cannot resolve unreachable rather than a hole in an adopted
// plan (`e2e/race/t2b-shape-change.spec.ts` skips its silent-hole case for exactly
// this reason, and `e2e/race/skip-ledger.json` names this test as what keeps that
// reason true).
// A stored value outside its own control's range means one thing on screen and another on
// the wire: the panel shows what the plan holds and translate.ts bounds what it sends. The
// app cannot author one — the sliders stop at the window — so it arrives from a file an
// older build saved, a hand edit or a ?plan= payload, and the loader repairs it.
describe("paramRangeProblems", () => {
  const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
  const fx2 = (params: Record<string, number>) => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params } };
    return plan;
  };

  it("names the value, what it would be sent as, and nothing else", () => {
    // v1.11.0 shipped this slider starting at raw 0, so a plan it saved can hold one below
    // the window; the unit's own encoder stops at the window, so nothing else can.
    expect(paramRangeProblems(fx2({ delayLpf: lpf.rawMin! - 1 }))).toEqual([
      {
        reason: "paramRange",
        node: "bus.fx2",
        where: "params",
        key: "delayLpf",
        stored: lpf.rawMin! - 1,
        action: "bound",
        bound: lpf.rawMin,
      },
    ]);
  });

  it("reports nothing for a value the window admits — including both of its ends", () => {
    for (const raw of [lpf.rawMin!, lpf.rawMax!, Math.round((lpf.rawMin! + lpf.rawMax!) / 2)]) {
      expect(paramRangeProblems(fx2({ delayLpf: raw })), String(raw)).toEqual([]);
    }
  });

  // The end the ends-are-admitted case cannot reach: it walks rawMax as a value the window
  // TAKES, which pins the ceiling only from inside. A shipped document can sit outside it —
  // 6b252e5 on this branch's own base moved the Mono delay ceiling from raw 40436 to 27000,
  // and v1.11.0 predates that commit, so a plan it saved can hold a delay time above what
  // this build writes.
  it("reports a value ABOVE the window as well as one below it", () => {
    const delay = fxParams(1024).find((d) => d.key === "delay")!;
    expect(paramRangeProblems(fx2({ delay: delay.rawMax! + 1 }))).toEqual([
      {
        reason: "paramRange",
        node: "bus.fx2",
        where: "params",
        key: "delay",
        stored: delay.rawMax! + 1,
        action: "bound",
        bound: delay.rawMax,
      },
    ]);
  });

  // The two descriptors that declare no window are the two that are not sliders, and a window
  // is a slider's answer alone: a toggle admits 0 and 1, a select admits its option values.
  // This case used to assert the opposite — that a value outside them is "left alone", which
  // is what `?? stored` does when there are no bounds to apply — and 9999 therefore reached
  // the unit on a two-state control and on a menu of fifteen.
  it("normalises a toggle and a select to their own admitted values, having no window", () => {
    const model = getModel("URX44V");
    const sync = fxParams(1024).find((x) => x.key === "sync")!;
    const note = fxParams(1024).find((x) => x.key === "note")!;
    expect([sync.rawMin, sync.rawMax, note.rawMin, note.rawMax]).toEqual([undefined, undefined, undefined, undefined]);
    expect(note.options!.at(-1)!.value, "the menu's last value is what 15 is past").toBe(14);

    for (const [key, stored, want] of [
      // Fractional, and rounding alone lands outside the control: 1.6 -> 2 is not a state a
      // toggle has, and 14.6 -> 15 is one past the menu's end.
      ["sync", 1.6, 1],
      ["note", 14.6, 14],
      // …and an integer already outside, which no rounding touches.
      ["sync", 9999, 1],
      ["note", 9999, 14],
      ["sync", -3, 0],
      ["note", -3, 0],
    ] as const) {
      const plan = fx2({ [key]: stored });
      expect(
        paramRangeProblems(plan).map((p) => [p.key, p.action, p.bound]),
        `${key} ${stored}`,
      ).toEqual([[key, "bound", want]]);
      applyParamRange(plan, paramRangeProblems(plan));
      expect(plan.nodeParams["bus.fx2"]?.fxEffect?.params?.[key], `${key} ${stored}`).toBe(want);
      const slot = key === "sync" ? sync.slot : note.slot;
      expect(planToCommands(model, plan).find((c) => c.paramId === 685 && c.y === slot)?.vdValue).toBe(want);
    }
    // The values they DO admit are untouched.
    for (const [key, ok] of [
      ["sync", 0],
      ["sync", 1],
      ["note", 0],
      ["note", 14],
    ] as const) {
      expect(paramRangeProblems(fx2({ [key]: ok })), `${key} ${ok}`).toEqual([]);
    }
  });

  // Whatever a control is, what the repair writes has to be a value that control admits — the
  // sweep below asserts the repair does not move the wire, which a repair to an inadmissible
  // value satisfies just as well when the emit is wrong in the same way.
  it("repairs every parameter of every type to a value its own control admits", () => {
    const offenders: string[] = [];
    for (const [node, fxIndex] of [
      ["bus.fx1", 0],
      ["bus.fx2", 1],
    ] as const) {
      for (const t of fxEffectTypes(fxIndex)) {
        for (const d of fxParams(t.value)) {
          for (const stored of [
            -9999,
            9999,
            0.6,
            1.6,
            14.6,
            // Far enough outside that every option is the same distance from it, which is
            // where a nearest-of search stops discriminating at all.
            Number.MAX_VALUE,
            -Number.MAX_VALUE,
            ((d.rawMin ?? 0) + (d.rawMax ?? 0)) / 2 + 0.6,
          ]) {
            const plan = emptyPlan("URX44V");
            plan.nodeParams[node] = { fxEffect: { type: t.value, params: { [d.key]: stored } } };
            applyParamRange(plan, paramRangeProblems(plan));
            const v = plan.nodeParams[node]!.fxEffect!.params![d.key]!;
            const admits =
              d.control === "toggle"
                ? v === 0 || v === 1
                : d.control === "select"
                  ? d.options!.some((o) => o.value === v)
                  : Number.isInteger(v) && v >= (d.rawMin ?? v) && v <= (d.rawMax ?? v);
            if (!admits) offenders.push(`${node} type ${t.value} ${d.key} (${d.control}) ${stored} -> ${v}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // Array slots 1 and 2 leave a document at the LOAD, at every version. The app neither reads
  // nor writes either, so a value there addresses nothing — and left in place it would survive
  // the load unreported (no window checks it), be written back into every later save, and then
  // be dropped without a word by the first device read, which rebuilds the section from what it
  // read. Asked of the whole funnel rather than of the migration alone, since what has to hold
  // is that a document loses it, and asked with the siblings as the control: the drop is that
  // key and not the section.
  // …and what a build that still carries a field would do with the result. A version-2 writer
  // sends the catalogue's 100 to slot 2 for an ABSENT level, and a version-3 writer sends 1 to
  // slot 1 for an absent on, so a file written here and tagged lower would load in such a build
  // and move a unit holding anything else at those addresses. The version is what stops it:
  // that build refuses a document tagged higher than its own. A version-4 writer sends the
  // factory input stage for a channel holding none, so the same holds for the channels, which
  // carry no input-stage key once it lives on the jacks and sources. And a version-5 build
  // opens a scene-scoped document keeping its own plan's output patches over the document's,
  // which carries them from version 6 on. A version-6 build drops a wire's `lanes` and loads a
  // swap as the ordinary wire, whose write puts the halves back in order, so a document that
  // can carry them is tagged 7.
  it("writes a version this change's own removal is safe under", () => {
    expect(PLAN_VERSION).toBe(7);
    const doc = JSON.parse(serialize(defaultPlan("URX44V"))) as {
      version: number;
      nodeParams: Record<string, { fxEffect?: Record<string, unknown> }>;
    };
    expect(doc.version, "a fresh save carries it").toBe(PLAN_VERSION);
    // …and neither FX section it writes carries either key, which is what makes the tag the
    // only signal an older reader gets. Read per section rather than over the whole document:
    // `level` and `on` are live keys elsewhere — every bus fader and channel ON, the oscillator,
    // each 1-knob EQ.
    for (const node of ["bus.fx1", "bus.fx2"]) {
      const fx = doc.nodeParams[node]?.fxEffect;
      expect(fx, `the premise: ${node} carries a section`).toBeTypeOf("object");
      expect(fx, node).not.toHaveProperty("level");
      expect(fx, node).not.toHaveProperty("on");
    }
    expect(doc.nodeParams["in.micline_1_2"], "the premise: the jacks carry the input stage").toHaveProperty("gainL");
    for (const node of ["ch1", "ch2", "ch3", "ch4", "ch_5_6", "ch_7_8"]) {
      for (const key of ["gain", "phantom", "clipSafe", "hiZ"])
        expect(doc.nodeParams[node], node).not.toHaveProperty(key);
    }
  });

  it.each([
    ["slot 1", "on", false],
    ["slot 2", "level", 100],
  ] as const)("drops the effect array's %s from a loaded document, and nothing beside it", (_slot, key, value) => {
    for (let version = 1; version <= PLAN_VERSION; version++) {
      const doc = JSON.stringify({
        format: "urx-router-plan",
        version,
        modelId: "URX44V",
        connections: [],
        nodeParams: { "bus.fx1": { fxEffect: { type: 0, [key]: value, params: { revxHpf: 9 } } } },
      });
      const fx = deserialize(doc).nodeParams["bus.fx1"]?.fxEffect as Record<string, unknown> | undefined;
      expect(fx, `the premise: the section survives a version-${version} load`).toBeTypeOf("object");
      expect(fx, `version ${version}`).not.toHaveProperty(key);
      // The control: the keys beside it are untouched, so the drop is that key rather than the
      // section being rebuilt or emptied.
      expect(fx, `version ${version}`).toEqual({ type: 0, params: { revxHpf: 9 } });
      // …and no problem is reported for it, because there is nothing to report: the value
      // addressed nothing and the document is not being repaired, it is being read.
      expect(paramRangeProblems(deserialize(doc)), `version ${version}`).toEqual([]);
    }
  });

  // A key the SELECTED type does not own. The migration leaves it exactly where it is, so a
  // walk over the selected type's descriptors alone never sees it — and selecting that type
  // later brings the unwritable raw back, with the load already past.
  it("reports a key the selected type does not own, so selecting it later cannot revive it", () => {
    const plan = emptyPlan("URX44V");
    // FX2 on Rev.R3 Hall, carrying a delay-family key from a document saved under a delay.
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 768, params: { delayLpf: 0 } } };
    expect(paramRangeProblems(plan).map((p) => [p.key, p.bound])).toEqual([["delayLpf", lpf.rawMin]]);
  });

  // Two at once, on both channels: the plural half of the message and the per-node walk are
  // each satisfied by a single-value plan, so neither is pinned by one.
  it("reports both channels in one pass", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 0, params: { revxLpf: 0 } } };
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayLpf: 0 } } };
    expect(paramRangeProblems(plan).map((p) => p.node)).toEqual(["bus.fx1", "bus.fx2"]);
    applyParamRange(plan, paramRangeProblems(plan));
    expect(paramRangeProblems(plan)).toEqual([]);
  });

  it("asks the window of the type the write path will resolve to, not the one stored", () => {
    // 768 is Rev.R3 Hall, which FX2 offers and FX1 does not; on FX1 the write path coerces
    // it to that channel's factory type, so its window is the one that decides — and the
    // stored type is itself reported, since the document says one effect and the unit gets
    // another.
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 768, params: { revxLpf: 0 } } };
    // Rev-X's own LPF starts at 34, so a stored 0 is out of range under the resolved type.
    expect(paramRangeProblems(plan).map((p) => p.key)).toEqual(["type", "revxLpf"]);
    applyParamRange(plan, paramRangeProblems(plan));
    // Dropped, not corrected: a menu has no nearest member, and the emit already answers the
    // channel's own default for an absent type.
    expect(plan.nodeParams["bus.fx1"]?.fxEffect?.type).toBeUndefined();
  });

  it("repairs the plan to exactly what it reported, and only that", () => {
    const plan = fx2({ delayLpf: 0, delayHpf: 40 });
    const problems = paramRangeProblems(plan);
    applyParamRange(plan, problems);
    expect(plan.nodeParams["bus.fx2"]?.fxEffect?.params).toEqual({ delayLpf: lpf.rawMin, delayHpf: 40 });
    // Idempotent: a repaired plan reports nothing, so a re-load cannot report it twice.
    expect(paramRangeProblems(plan)).toEqual([]);
  });

  // The property the repair exists to have, and the one that says the loader and the emit
  // are one rule rather than two: repairing a document must not change what the write path
  // sends. It failed on a boolean — the sanitiser keeps one and arithmetic reads `false` as
  // 0, so the level was repaired to the window's floor while the emit substituted 100, which
  // is the effect going silent.
  it("never changes what the write path would send", () => {
    const sent = (p: ReturnType<typeof emptyPlan>): (number | undefined)[] =>
      planToCommands(getModel("URX44V"), p)
        .filter((c) => c.paramId === 685)
        .map((c) => c.vdValue);
    for (const [name, params, level] of [
      ["a boolean under numeric keys", { delayLpf: false, note: false }, false],
      ["a value below the window", { delayLpf: 0 }, undefined],
      ["a value above the window", { delay: fxParams(1024).find((d) => d.key === "delay")!.rawMax! + 1 }, undefined],
      ["a value the window admits", { delayLpf: 110 }, 50],
    ] as const) {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["bus.fx2"] = {
        fxEffect: { type: 1024, ...(level === undefined ? {} : { level }), params: { ...params } },
      } as never;
      const before = sent(plan);
      applyParamRange(plan, paramRangeProblems(plan));
      expect(sent(plan), name).toEqual(before);
      // …and afterwards the document holds what it sends, so a second load reports nothing.
      expect(paramRangeProblems(plan), name).toEqual([]);
    }
  });

  // The plan every model ships with. One out-of-window value here would be repaired on every
  // load of a new document — and, once the write path takes the same rule, authored back into
  // the plan by every flush that reaches the device.
  it("finds nothing in any model's shipped default plan", () => {
    for (const id of MODEL_IDS) expect(paramRangeProblems(defaultPlan(id)), id).toEqual([]);
  });

  // The review's own sweep, kept. The repair must not change what the write path sends for
  // ANY key of ANY type either channel offers, in all three shapes a document can be wrong in.
  // Walking one type hid the defect this replaced: the window is shared across a channel's
  // types but the DEFAULT is not, so repairing a non-numeric leaf to "the first type that
  // names this key" changed the value for every type that was not first — 41 combinations.
  it("never changes what the write path sends, for any key of any type", () => {
    const model = getModel("URX44V");
    const offenders: string[] = [];
    for (const [node, arrId, fxIndex] of [
      ["bus.fx1", 681, 0],
      ["bus.fx2", 685, 1],
    ] as const) {
      for (const t of fxEffectTypes(fxIndex)) {
        for (const d of fxParams(t.value)) {
          for (const [shape, stored] of [
            ["not a number", false],
            ["below", (d.rawMin ?? 0) - 1],
            ["above", (d.rawMax ?? 0) + 1],
            // Inside the window and not a raw the unit has. It joins this invariant because
            // the emit rounds as well: what the repair writes down is what was already going
            // out, which is the whole claim of the repair.
            ["fractional", ((d.rawMin ?? 0) + (d.rawMax ?? 0)) / 2 + 0.6],
          ] as const) {
            const plan = emptyPlan("URX44V");
            plan.nodeParams[node] = { fxEffect: { type: t.value, params: { [d.key]: stored } } } as never;
            const sent = (): number | undefined =>
              planToCommands(model, plan).find((c) => c.paramId === arrId && c.y === d.slot)?.vdValue;
            const before = sent();
            applyParamRange(plan, paramRangeProblems(plan));
            const where = `${node} type ${t.value} ${d.key} (${shape})`;
            if (sent() !== before) offenders.push(`${where}: ${before} -> ${sent()}`);
            // …and the repair settles: a second load finds nothing left to do.
            if (paramRangeProblems(plan).length) offenders.push(`${where}: still reported after repair`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // The half a same-type sweep cannot see: a key stored under one type and read under another.
  // Dropping a non-numeric leaf rather than writing one type's default is what makes the later
  // selection land on ITS default instead of the one that happened to be repaired in.
  it("leaves a later type selection on its own default", () => {
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    // Saved under Rev-X Hall, whose reverbTime default is not Room's.
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 0, params: { reverbTime: false } } } as never;
    applyParamRange(plan, paramRangeProblems(plan));
    plan.nodeParams["bus.fx1"]!.fxEffect!.type = 1; // Rev-X Room
    const slot = fxParams(1).find((d) => d.key === "reverbTime")!;
    expect(planToCommands(model, plan).find((c) => c.paramId === 681 && c.y === slot.slot)?.vdValue).toBe(slot.def);
  });

  // The three shapes no descriptor describes: the effect object itself, its parameter map, and
  // its type. The sanitiser keeps a boolean and a non-empty object or array under any key —
  // node params legitimately carry toggles and groups — and every reader below then treats the
  // effect, or its whole parameter map, as absent. So a document can lose a channel's worth of
  // raws, or that channel's whole address set, with the load saying nothing. Each is measured
  // against the SAME document with the key simply left out: the repair has to land on the plan
  // that says what this one turned out to say.
  //
  // One of them moves the wire of the plan compared here, which is built without the load's
  // factory fill: an unreadable effect object that happens to be TRUTHY reaches the emit as that
  // channel's factory defaults, and dropped it emits nothing for the channel. The other three land
  // on the same wire they were already on. Through a real load the dropped key is completed from
  // the model's factory values like any other omission, so the write sends the channel's factory
  // effect and its confirm names the strip (main.device.write.test.ts).
  it("reports an unreadable effect, parameter map or type, and repairs to the plan without it", () => {
    const model = getModel("URX44V");
    const wire = (plan: Plan): string =>
      planToCommands(model, plan)
        .map((c) => `${c.paramId}/${c.x}/${c.y}=${c.vdValue}`)
        .join("\n");
    const control = (fx: unknown): Plan => {
      const plan = emptyPlan("URX44V");
      if (fx !== undefined) plan.nodeParams["bus.fx1"] = { fxEffect: fx } as never;
      return plan;
    };
    const cases: [string, unknown, unknown, string, boolean][] = [
      ["a falsy effect object", false, undefined, "fxEffect", false],
      ["a truthy effect object", [{}], undefined, "fxEffect", true],
      ["the parameter map", { type: 0, on: false, params: false }, { type: 0, on: false }, "params", false],
      ["the type", { type: 999, on: false }, { on: false }, "type", false],
    ];
    for (const [name, bad, good, key, movesWire] of cases) {
      const plan = control(bad);
      const before = wire(plan);
      expect(
        paramRangeProblems(plan).map((p) => [p.key, p.action]),
        name,
      ).toEqual([[key, "drop"]]);
      applyParamRange(plan, paramRangeProblems(plan));
      expect(wire(plan), name).toBe(wire(control(good)));
      expect(wire(plan) !== before, name).toBe(movesWire);
      // …and it settles: a second load finds nothing left to do.
      expect(paramRangeProblems(plan), name).toEqual([]);
    }
  });

  // A FRACTIONAL raw sits inside the window, so the window alone passes it through — while a
  // raw is a broker integer and every one of these controls steps by one, so 35.6 names no
  // setting the unit has. It is ROUNDED, not dropped: unlike a boolean it has a numeric
  // neighbour, and dropping it hands the key to the type's own default instead.
  //
  // The value is chosen so the two answers differ. `delayLpf` rounds to 36 and defaults to
  // 110, which is 118 Hz against 8.50 kHz — a case whose default happens to equal its rounded
  // value (revxHpf 3.5, def 4) cannot tell a drop from a bound, and one written that way is
  // why this reads as it does now.
  it("rounds a fractional raw rather than handing the key to the type's default", () => {
    const model = getModel("URX44V");
    const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
    expect(lpf.def, "the case needs a default that is not the rounded value").not.toBe(36);

    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayLpf: 35.6 } } };
    expect(paramRangeProblems(plan).map((p) => [p.key, p.action, p.bound])).toEqual([["delayLpf", "bound", 36]]);
    applyParamRange(plan, paramRangeProblems(plan));
    expect(plan.nodeParams["bus.fx2"]?.fxEffect?.params?.delayLpf).toBe(36);
    // …and the row reads the rounded raw rather than the default the drop would have left.
    expect(lpf.format!(36, {})).not.toBe(lpf.format!(lpf.def, {}));
    // The wire agrees with both, before the repair as well as after: the emit rounds too, so
    // the repair moves no value — it only writes down what was already being sent.
    const sent = (p: typeof plan): number | undefined =>
      planToCommands(model, p).find((c) => c.paramId === 685 && c.y === lpf.slot)?.vdValue;
    expect(sent(plan)).toBe(36);
    const raw = emptyPlan("URX44V");
    raw.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayLpf: 35.6 } } };
    expect(sent(raw)).toBe(36);
    // …and the integer beside it is untouched, so this is the fraction and not the window.
    const kept = emptyPlan("URX44V");
    kept.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayLpf: 36 } } };
    expect(paramRangeProblems(kept)).toEqual([]);
  });

  // An effect object that IS an object is left alone however little it carries: an empty one
  // says every value is the effect's own default, which is a document this app writes itself.
  it("leaves an empty effect object alone", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: {} };
    expect(paramRangeProblems(plan)).toEqual([]);
  });

  it("neither refuses the document nor asks the operator about it", () => {
    const [problem] = paramRangeProblems(fx2({ delayLpf: 0 }));
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
  });

  it("reaches the loader, which reads the one funnel rather than each check", () => {
    // planProblems is the single seat every load path takes; a check outside it is one a
    // load path can pick up half of, which is what the funnel exists to prevent.
    expect(planProblems(getModel("URX44V"), fx2({ delayLpf: 0 })).map((p) => p.reason)).toEqual(["paramRange"]);
  });
});

// A value of the wrong kind for its key: the sanitiser keeps an on/off and a non-empty group
// under any key and the fill keeps what the document wrote at a scalar, so without this the
// write encodes one (an on/off at A.Gain goes out as +1 dB, a group as the encoder's floor)
// and the Inspector's number formatters throw on it.
describe("paramRangeProblems — a value whose kind is not the factory value's", () => {
  const load = (nodeParams: unknown): Plan =>
    deserialize(JSON.stringify({ format: "urx-router-plan", version: PLAN_VERSION, modelId: "URX44V", nodeParams }));
  const kinds = (plan: Plan): string[] =>
    paramRangeProblems(plan)
      .filter((p) => p.where === "node")
      .map((p) => `${p.node}.${p.key} ${p.action}`);

  // A legacy channel key reaches the check on the jack the load moved it to.
  it("drops a non-number where the factory holds a number, and a group where it holds an on/off", () => {
    const plan = load({
      ch1: { gain: true, hpfFreq: { a: 1 }, comp: { oneKnobLevel: true }, hpf: { x: true } },
      "bus.stereo": { level: { a: 1 } },
      "bus.mon1": { phonesLevel: true },
      "bus.osc": { osc: { interval: true } },
    });
    expect(kinds(plan).sort()).toEqual(
      [
        "in.micline_1_2.gainL drop",
        "ch1.hpfFreq drop",
        "ch1.comp.oneKnobLevel drop",
        "ch1.hpf drop",
        "bus.stereo.level drop",
        "bus.mon1.phonesLevel drop",
        "bus.osc.osc.interval drop",
      ].sort(),
    );
  });

  it("drops a scalar where the factory holds a group, and an object where it holds an array", () => {
    const plan = load({ ch1: { eqOneKnob: true, eqBands: { a: { b: 1 } } }, "bus.stream": { delay: true } });
    expect(kinds(plan).sort()).toEqual(["bus.stream.delay drop", "ch1.eqBands drop", "ch1.eqOneKnob drop"]);
  });

  it("completes each dropped value from the factory values, so the write sends what the panel draws", () => {
    const plan = load({ ch1: { gain: true, eqOneKnob: true }, "bus.osc": { osc: { interval: true, level: -10 } } });
    const factory = defaultPlan("URX44V");
    prepareLoadedPlan(getModel("URX44V"), plan, planProblems(getModel("URX44V"), plan));
    expect(plan.nodeParams["in.micline_1_2"]?.gainL).toBe(factory.nodeParams["in.micline_1_2"]?.gainL);
    expect(plan.nodeParams.ch1?.eqOneKnob).toEqual(factory.nodeParams.ch1?.eqOneKnob);
    expect(plan.nodeParams["bus.osc"]?.osc).toEqual({ ...factory.nodeParams["bus.osc"]?.osc, level: -10 });
    expect(planToCommands(getModel("URX44V"), plan).filter((c) => typeof c.vdValue !== "number")).toEqual([]);
  });

  it("leaves a matching kind, a number at an on/off, and a key the factory does not carry alone", () => {
    const plan = load({ ch1: { gain: 12, hpf: 1, extra: { a: true } }, "bus.nope": { gain: true } });
    expect(kinds(plan)).toEqual([]);
    for (const id of MODEL_IDS) expect(paramRangeProblems(defaultPlan(id)), id).toEqual([]);
  });

  it("reads the node the drop leaves: a dropped HI-Z is not on", () => {
    const plan = load({ "in.micline_3_4": { hiZL: { a: 1 }, phantomL: true, gainL: 60 } });
    expect(paramRangeProblems(plan).map((p) => `${p.key} ${p.action}`)).toEqual(["hiZL drop"]);
  });
});

// Every leaf the write bounds is bounded at the load to the same value, through the one rule
// the emit itself uses (`nodeLeafRules` / `admitLeaf`), so the plan, the screen and the wire
// read one value.
describe("paramRangeProblems — the node-param leaves the write bounds", () => {
  const load = (nodeParams: unknown): Plan =>
    deserialize(JSON.stringify({ format: "urx-router-plan", version: PLAN_VERSION, modelId: "URX44V", nodeParams }));

  // The COMP Ratio became a stop ladder after documents had been saved on the linear field, so
  // a shipped document can hold a ratio the unit stops on nowhere.
  it("bounds a COMP Ratio between two stops to the stop the write sends", () => {
    expect(paramRangeProblems(load({ ch1: { comp: { ratio: 7.3 } } }))).toEqual([
      { reason: "paramRange", node: "ch1", where: "node", key: "comp.ratio", stored: 7.3, action: "bound", bound: 7.5 },
    ]);
  });

  // The time values became stop tables the same way, after documents had been saved on the
  // linear grid (attack 0.1 ms, the rest 1 ms), so a shipped document can hold one between two
  // stops — on each of the seven, the ducker's included. A value already on a stop is left, and
  // one exactly halfway goes to the lower stop (the ducker decay's 1050), as on the ratio ladder.
  it("bounds a time value between two stops to the stop the write sends", () => {
    const plan = load({
      ch1: { gate: { attack: 20.1, hold: 12, decay: 100 }, comp: { attack: 34.58, release: 200 } },
      "out.ducker1": { ducker: { attack: 25, decay: 1050 } },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)} (${p.action})`)
        .sort(),
    ).toEqual(
      [
        "ch1.gate.attack 20.1 -> 20.17 (bound)",
        "ch1.gate.hold 12 -> 11.8 (bound)",
        "ch1.gate.decay 100 -> 100.1 (bound)",
        "ch1.comp.release 200 -> 200.3 (bound)",
        "out.ducker1.ducker.attack 25 -> 24.87 (bound)",
        "out.ducker1.ducker.decay 1050 -> 1000 (bound)",
      ].sort(),
    );
  });

  // The unit's own GEQ screen keeps a band inside its side's GEQ Limit and stops at twelve bands
  // away from 0 dB; a document can say otherwise, and the load takes it to the nearest state the
  // screen can leave.
  it("bounds a Flex12GEQ band to its side's limit, and takes a side past twelve bands back to twelve", () => {
    const bands = (gains: Record<number, number>) => Array.from({ length: 31 }, (_, x) => ({ gain: gains[x] ?? 0 }));
    const plan = load({
      "bus.mix1": {
        eqType: 2,
        geq: {
          link: 0,
          sides: [
            { limit: 2, bands: bands({ 3: 10, 7: -6.2 }) },
            // Fourteen away from 0 dB: the two nearest it go, and of the two at 1 dB the higher band.
            {
              limit: 0,
              bands: bands({ 0: 1, 1: 3, 2: 3, 3: 3, 4: 3, 5: 3, 6: 3, 7: 3, 8: 3, 9: 3, 10: 3, 11: 3, 12: 1, 13: 20 }),
            },
          ],
        },
      },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(
      [
        "bus.mix1.geq.sides.0.bands.3.gain 10 -> 6",
        "bus.mix1.geq.sides.0.bands.7.gain -6.2 -> -6",
        "bus.mix1.geq.sides.1.bands.13.gain 20 -> 15",
        "bus.mix1.geq.sides.1.bands.12.gain 1 -> 0",
        "bus.mix1.geq.sides.1.bands.0.gain 1 -> 0",
      ].sort(),
    );
    // A band the limit moved and the twelve-band rule then takes is reported once, at 0 dB.
    const once = load({
      "bus.stereo": { geq: { sides: [{ limit: 2, bands: Array.from({ length: 31 }, () => ({ gain: 9 })) }] } },
    });
    const side = paramRangeProblems(once).filter((p) => p.key.startsWith("geq.sides.0.bands."));
    expect(side).toHaveLength(31);
    expect(side.filter((p) => p.bound === 6).map((p) => p.key)).toEqual(
      Array.from({ length: 12 }, (_, x) => `geq.sides.0.bands.${x}.gain`),
    );
  });

  it("bounds a raw to an integer inside its window, and an insert-FX slot by the family its key names", () => {
    const plan = load({
      ch1: { compEqType: 1, ssmcs: { compDrive: 10.5, comp: { ratio: 999 } }, gate: { threshold: -90 } },
      ch2: { insertFx: 1793, insertFxParams: { "6": 5, "compander:7": 99999 } },
      "bus.osc": { osc: { interval: 0 } },
      "bus.stereo": { eqOneKnob: { level: 150 } },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(
      [
        "ch1.ssmcs.compDrive 10.5 -> 11",
        "ch1.ssmcs.comp.ratio 999 -> 120",
        "ch1.gate.threshold -90 -> -72",
        "ch2.insertFxParams.compander:6 5 -> 0",
        "ch2.insertFxParams.compander:7 99999 -> 2000",
        "bus.osc.osc.interval 0 -> 1",
        "bus.stereo.eqOneKnob.level 150 -> 100",
      ].sort(),
    );
  });

  // The encoder clamps a gain only to the union of the A.Gain and D.Gain windows, so a document
  // past a channel's own range was sent as it stood: below -8 dB A.Gain the preamp keeps its
  // previous gain, and past ±24 dB D.Gain or below the A.Gain descriptor the write is refused.
  // The oscillator level's encoder clamps to int16 alone. Both go to the range the unit's own
  // panel sets, the HI-Z ceiling included.
  // A jack's A.Gain to -8..+70 dB (+40 while its HI-Z is on), a source's D.Gain to ±24 dB — and
  // a legacy channel key on the jack or source the load moved it to.
  it("bounds a gain to its jack's or source's own range and the oscillator level to -96..0 dB", () => {
    const plan = load({
      "in.micline_1_2": { gainL: -12, gainR: 80 },
      "in.micline_3_4": { hiZL: true, gainL: 60 },
      "in.usbmain_a": { dGain: -30, phantomL: true },
      ch_5_6: { gain: 30 },
      "bus.osc": { osc: { level: 5 } },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(
      [
        "in.micline_1_2.gainL -12 -> -8",
        "in.micline_1_2.gainR 80 -> 70",
        "in.micline_3_4.gainL 60 -> 40",
        "in.aux.dGain 30 -> 24",
        "in.usbmain_a.dGain -30 -> -24",
        "bus.osc.osc.level 5 -> 0",
      ].sort(),
    );
    expect(plan.nodeParams["in.usbmain_a"], "a jack key on a source is dropped at the load").not.toHaveProperty(
      "phantomL",
    );
    applyParamRange(plan, paramRangeProblems(plan));
    expect(plan.nodeParams["in.aux"]?.dGain).toBe(24);
    const sent = planToCommands(getModel("URX44V"), plan);
    expect(sent.find((c) => c.name === "OSC_LEVEL")?.vdValue).toBe(0);
  });

  it("drops a D.Gain that is not a number", () => {
    const plan = load({ "in.aux": { dGain: true } });
    expect(paramRangeProblems(plan).map((p) => `${p.node}.${p.key} ${p.action}`)).toEqual(["in.aux.dGain drop"]);
  });

  // PAN/BAL is a linked pair's mode: the unit's control and the app's exist only while the pair
  // is linked, and unlinking leaves PAN. A document holding BAL on an unlinked pair loads PAN.
  it("sets PAN on an unlinked pair, and leaves a linked pair's BAL alone", () => {
    expect(paramRangeProblems(load({ ch1: { stereoLink: false, panBal: 1 } }))).toEqual([
      { reason: "paramRange", node: "ch1", where: "node", key: "panBal", stored: 1, action: "bound", bound: 0 },
    ]);
    expect(paramRangeProblems(load({ ch1: { panBal: 1 } })).map((p) => p.key)).toEqual(["panBal"]);
    expect(paramRangeProblems(load({ ch1: { stereoLink: true, panBal: 1 } }))).toEqual([]);
    // A link written as a number is a link to every check that reads the converted document.
    const numbered = load({ ch1: { stereoLink: 1, panBal: 1 } });
    expect(planProblems(getModel("URX44V"), numbered).filter((p) => p.reason === "paramRange")).toEqual([]);
  });

  // A Rec Point stage a channel's own list does not offer: the write sends PRE FADER for a
  // mono-only stage on a stereo channel and PRE COMP for a PRE EQ in SSMCS mode, and the load
  // takes the document there, so the Inspector's menu has the value it holds.
  it("moves a Rec Point stage a channel does not offer to the one the write sends", () => {
    const plan = load({ ch_5_6: { recPoint: 0 }, ch1: { compEqType: 1, recPoint: 2 }, ch2: { recPoint: 2 } });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(["ch1.recPoint 2 -> 1", "ch_5_6.recPoint 0 -> 4"]);
  });

  // The HPF stops on the sixty frequencies of the unit's knob, 20 … 600 Hz. A document between
  // two of them was written as it stood, a cutoff the unit's own encoder cannot reach, while the
  // slider sat on a stop and the readout said the document's number; one past the range read
  // one value and sent another. Both go to the nearest stop. 120 Hz, a detent before System
  // 1.5, is between two: it goes to 118 Hz.
  it("moves an HPF frequency to the nearest stop of the unit's knob, inside 20..600 Hz", () => {
    const plan = load({
      ch1: { hpfFreq: 70 },
      ch2: { hpfFreq: 700 },
      ch3: { hpfFreq: 19 },
      ch4: { hpfFreq: 120 },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(["ch1.hpfFreq 70 -> 71", "ch2.hpfFreq 700 -> 600", "ch3.hpfFreq 19 -> 20", "ch4.hpfFreq 120 -> 118"]);
  });

  // A stop outside the window the control link writes is still a value the unit's knob sets, and
  // the plan keeps it as it stands.
  it("keeps an HPF frequency on a stop, inside the link's window or not", () => {
    const plan = load({ ch1: { hpfFreq: 250 }, ch2: { hpfFreq: 21.2 }, ch3: { hpfFreq: 42.5 }, ch4: { hpfFreq: 600 } });
    expect(paramRangeProblems(plan).filter((p) => p.key === "hpfFreq")).toEqual([]);
  });

  // An enum off its menu drew a blank select, and hid or mislabelled the rows that depend on it,
  // while the write sent the menu's default. The oscillator is in it, scene-external as it is.
  it("bounds an enum off its menu to the default the write sends", () => {
    const plan = load({
      ch1: { compEqType: 2, panBal: 2, comp: { knee: 7 }, eqOneKnob: { type: 5 } },
      ch2: { insertFx: 256, insertFxParams: { "guitar-clean:19": 3 } },
      "bus.mix1": { busType: 2 },
      "bus.osc": { osc: { mode: 3 } },
      "bus.stream": { delay: { frameRate: 9 } },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${String(p.bound)}`)
        .sort(),
    ).toEqual(
      [
        "ch1.compEqType 2 -> 0",
        "ch1.panBal 2 -> 0",
        "ch1.comp.knee 7 -> 1",
        "ch1.eqOneKnob.type 5 -> 0",
        "ch2.insertFxParams.guitar-clean:19 3 -> 2",
        "bus.mix1.busType 2 -> 0",
        "bus.osc.osc.mode 3 -> 0",
        "bus.stream.delay.frameRate 9 -> 5",
      ].sort(),
    );
  });

  // A band the write bounds (and a LOW / HIGH type off its menu, sent as Shelving) used to load
  // as written, so the response plot drew one filter while the unit ran another — and a Q of 0
  // blanked the whole curve. A type parked on a mid band is never sent, and goes.
  it("bounds an EQ band to what the write sends, and drops a type on a fixed-peaking band", () => {
    const factory = defaultPlan("URX44V").nodeParams.ch1!.eqBands!;
    const plan = load({
      ch1: {
        eqBands: [
          { ...factory[0], type: 7, gain: 30, freq: 30000, q: 0 },
          { ...factory[1], type: 2 },
          factory[2],
          factory[3],
        ],
      },
    });
    expect(
      paramRangeProblems(plan)
        .map((p) => `${p.node}.${p.key} ${String(p.stored)} -> ${p.action === "drop" ? "(dropped)" : String(p.bound)}`)
        .sort(),
    ).toEqual(
      [
        "ch1.eqBands.0.type 7 -> 1",
        "ch1.eqBands.0.q 0 -> 0.5",
        "ch1.eqBands.0.freq 30000 -> 20000",
        "ch1.eqBands.0.gain 30 -> 18",
        "ch1.eqBands.1.type 2 -> (dropped)",
      ].sort(),
    );
    applyParamRange(plan, paramRangeProblems(plan));
    expect(plan.nodeParams.ch1!.eqBands![1]).not.toHaveProperty("type");
    const curve = eqResponse(plan.nodeParams.ch1!.eqBands!.map((b, index) => ({ ...b, index }) as never));
    expect(Number.isFinite(curve(1000))).toBe(true);
  });

  // The claim the repair rests on: what the load writes down is what the write was already
  // sending, for every leaf of every node, in each shape a document can be outside it in.
  // One case per node, each running only that node's shapes.
  describe.each(["URX44V", "URX22"] as const)(
    "never changes what the write path sends, and settles in one pass on %s",
    (id) => {
      const model = getModel(id);
      const base = defaultPlan(id);
      ensureFixedConnections(model, base);
      const seeded = (node: string, np: Record<string, unknown>): Plan => {
        const plan = structuredClone(base);
        plan.nodeParams[node] = { ...plan.nodeParams[node], ...np } as never;
        return plan;
      };
      /** Every shape of every leaf of one node: its name, the plan holding it (built when asked
       *  for), whether it is outside what the write sends, and whether the repair may move the
       *  write. */
      const shapesOf = (nodeId: string): [string, () => Plan, boolean, boolean][] => {
        const cases: [string, () => Plan, boolean, boolean][] = [];
        const insertCases: Record<string, unknown>[] = [{}];
        if (nodeId === "ch1") for (const sel of [256, 512, 1793]) insertCases.push({ insertFx: sel });
        if (nodeId === "bus.stereo") for (const sel of [1792, 1794]) insertCases.push({ insertFx: sel });
        for (const extra of insertCases) {
          const at: NodeParams = { ...base.nodeParams[nodeId], ...extra };
          const withSlots: NodeParams =
            typeof extra.insertFx === "number" ? { ...at, insertFxParams: engineSlotsOf(extra.insertFx) } : at;
          for (const [path, rule] of nodeLeafRules(model, nodeId, withSlots)) {
            const shapes: [string, number, boolean][] =
              "unsent" in rule
                ? [["unsent", 1, true]]
                : "menu" in rule
                  ? [
                      ["off the menu", Math.max(...rule.menu) + 1, true],
                      ["between", rule.menu[0] + 0.5, true],
                    ]
                  : [
                      ["below", rule.min - 1.25, true],
                      ["above", rule.max + 1.25, true],
                      // Inside a plain window there is nothing to move.
                      [
                        "between",
                        (rule.min + rule.max) / 2 + 0.3,
                        rule.integer === true || rule.steps !== undefined || rule.grid !== undefined,
                      ],
                    ];
            for (const [shape, v, outside] of shapes) {
              const np = structuredClone(withSlots) as Record<string, unknown>;
              const keys = path.split(".");
              let holder = np;
              for (const k of keys.slice(0, -1)) holder = (holder[k] ??= {}) as Record<string, unknown>;
              holder[keys[keys.length - 1]] = v;
              cases.push([
                `${path} ${shape}`,
                () => seeded(nodeId, np),
                outside,
                driverPath(path) || LOAD_ONLY.has(path),
              ]);
            }
          }
        }
        return cases;
      };

      it("sweeps more than 100 shapes", () => {
        expect(model.nodes.reduce((n, node) => n + shapesOf(node.id).length, 0)).toBeGreaterThan(100);
      });

      // Each case emits the whole plan twice for every shape of one node's leaves, which under
      // coverage on a CI runner can take the ch1 and STEREO cases past the suite's 30 s — a hang
      // detector, not a budget (vitest.config.ts) — so each case carries its own bound.
      it.each(model.nodes.map((n) => n.id).filter((n) => shapesOf(n).length))("%s", { timeout: 120_000 }, (nodeId) => {
        const offenders: string[] = [];
        for (const [name, planOf, outside, driver] of shapesOf(nodeId)) {
          const plan = planOf();
          const before = planToCommands(model, plan).map((c) => `${c.paramId}:${c.y}=${c.vdValue}`);
          const problems = paramRangeProblems(plan);
          if (outside && !problems.length) offenders.push(`${name}: nothing reported`);
          applyParamRange(plan, problems);
          const after = planToCommands(model, plan).map((c) => `${c.paramId}:${c.y}=${c.vdValue}`);
          // A slot that decides which others are the unit's is read for that by its stored value,
          // which the repair moves to the value the write sends for the slot itself; and a value
          // the load bounds to a narrower window than its encoder's is one the repair moves.
          if (!driver && after.join() !== before.join()) offenders.push(`${name}: the write moved`);
          if (paramRangeProblems(plan).length) offenders.push(`${name}: still reported`);
        }
        expect(offenders).toEqual([]);
      });
    },
  );

  it("finds nothing in any model's shipped default plan", () => {
    for (const id of MODEL_IDS) expect(paramRangeProblems(defaultPlan(id)), id).toEqual([]);
  });
});

/** The leaves the load bounds to the range the unit's own panel can set, which is narrower than
 *  the window their encoder clamps the write to. */
const LOAD_ONLY: ReadonlySet<string> = new Set(["gain", "osc.level", "hpfFreq", "panBal"]);

/** Whether a path is an insert-FX slot that drives which other slots the unit owns. */
function driverPath(path: string): boolean {
  const m = /^insertFxParams\.(.+):([0-9]+)$/.exec(path);
  const fam = m ? (m[1] as Parameters<typeof insertFxDriverSlots>[0]) : null;
  return fam !== null && insertFxDriverSlots(fam).has(Number(m![2]));
}

/** One qualified engine key per writable slot of the family `selector` names, each at a value
 *  inside its window, for a case that needs every slot to exist. */
function engineSlotsOf(selector: number): Record<string, number> {
  const fam = insertFxFamilyOf(selector);
  return fam ? Object.fromEntries(insertFxWritableSlots(fam).map((s) => [`${fam}:${s.slot}`, s.rawMin])) : {};
}

// STREAMING's list on the unit has no None, so a document that gives it no wire is completed
// with the STEREO a new plan carries, and the load says so. Any wire into it counts, whatever
// kind it was written under — the install restates the kind — and a wire the sanitiser drops
// does not.
describe("requiredSourceProblems", () => {
  const STEREO_TO_STREAM = { from: "bus.stereo:out", to: "bus.stream:in", kind: "source" };
  const doc = (connections: unknown): Plan =>
    deserialize(JSON.stringify({ format: "urx-router-plan", version: PLAN_VERSION, modelId: "URX44V", connections }));
  const u44v = getModel("URX44V");

  it.each(MODEL_IDS)("%s: completes a document with no STREAMING wire with STEREO, and says so", (id) => {
    const m = getModel(id);
    const plan: Plan = { ...emptyPlan(id), connections: [] };
    const problems = requiredSourceProblems(m, plan);
    expect(problems).toEqual([{ reason: "requiredSource", from: "bus.stereo:out", to: "bus.stream:in" }]);
    expect(planProblems(m, plan)).toEqual(problems);
    applyRequiredSources(m, plan, problems);
    expect(plan.connections).toEqual([STEREO_TO_STREAM]);
    expect(requiredSourceProblems(m, plan)).toEqual([]);
    // What the write then sends is that source, and never NONE.
    const sent = planToCommands(m, plan).filter((c) => c.name === "STREAM_SRC_L" || c.name === "STREAM_SRC_R");
    expect(sent.map((c) => c.vdValue)).toEqual([(0x80000000 | 256) >>> 0, (0x80000000 | 257) >>> 0]);
  });

  it("leaves a document that names a STREAMING source alone, whichever it names", () => {
    for (const from of ["bus.stereo:out", "bus.mix1:out", "bus.mix2:out"]) {
      expect(requiredSourceProblems(u44v, doc([{ from, to: "bus.stream:in", kind: "source" }])), from).toEqual([]);
    }
  });

  it("counts a wire written under the wrong kind, which the install restates", () => {
    expect(requiredSourceProblems(u44v, doc([{ from: "bus.mix1:out", to: "bus.stream:in", kind: "send" }]))).toEqual(
      [],
    );
  });

  it("does not count a wire the sanitiser drops", () => {
    const plan = doc([{ from: "bus.mix1:out", to: "bus.stream:in", kind: "source", params: "x" }]);
    expect(plan.connections).toEqual([]);
    expect(requiredSourceProblems(u44v, plan).map((p) => p.to)).toEqual(["bus.stream:in"]);
  });

  it("finds nothing in a new plan or the factory plan", () => {
    for (const id of MODEL_IDS) {
      expect(requiredSourceProblems(getModel(id), emptyPlan(id)), id).toEqual([]);
      expect(requiredSourceProblems(getModel(id), defaultPlan(id)), id).toEqual([]);
    }
  });

  it("neither refuses the document nor asks the operator about it", () => {
    const [problem] = requiredSourceProblems(u44v, doc([]));
    expect(problem).toBeDefined();
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
  });
});

// A fixed send the document lists without a level: the write sends it at unity, while the CONSOLE's
// send rack and the MIDI feedback read a send with no level as off. The load gives it the level
// the write sends, records that level as the fill's, and says so.
describe("sendLevelProblems", () => {
  const u44v = getModel("URX44V");
  const doc = (connections: unknown, modelId = "URX44V"): Plan =>
    deserialize(JSON.stringify({ format: "urx-router-plan", version: PLAN_VERSION, modelId, connections }));
  // The one send the document lists is the only one with a level on the wire: a send a plan is
  // missing goes out as SEND_ON 0 alone.
  const sent = (m: ReturnType<typeof getModel>, plan: Plan) =>
    planToCommands(m, plan)
      .filter((c) => c.name === "SEND_LEVEL")
      .map((c) => `${c.paramId}:${c.vdValue}`);

  it.each(MODEL_IDS)("%s: completes a listed send with no level at the level the write sends", (id) => {
    const m = getModel(id);
    const rule = m.rules.find((r) => r.fixed && r.kind === "send" && r.to === "bus.mix1:in")!;
    expect(rule, "the premise: the model has a fixed send into MIX 1").toBeDefined();
    for (const params of [{ pan: -20 }, { tap: "pre" }, undefined]) {
      const plan = doc([{ from: rule.from, to: rule.to, kind: "send", ...(params ? { params } : {}) }], id);
      const before = sent(m, plan);
      expect(before.length, "the premise: the send reaches the wire").toBeGreaterThan(0);
      const problems = sendLevelProblems(m, plan);
      expect(problems, JSON.stringify(params)).toEqual([{ reason: "sendLevel", from: rule.from, to: rule.to }]);
      expect(planProblems(m, plan).filter((p) => p.reason === "sendLevel")).toEqual(problems);
      prepareLoadedPlan(m, plan, planProblems(m, plan));
      const wire = plan.connections.find((c) => c.from === rule.from && c.to === rule.to)!;
      expect(wire.params).toEqual({ ...params, level: 0 });
      // What the write sends does not move: the completion writes down the level it already sent.
      expect(sent(m, plan)).toEqual(before);
      expect(plan.paramSource?.get(connParamContestKey(rule.from, rule.to, "level"))).toBe("default");
      for (const key of Object.keys(params ?? {})) {
        expect(plan.paramSource?.get(connParamContestKey(rule.from, rule.to, key)), key).toBe("load");
      }
      expect(sendLevelProblems(m, plan)).toEqual([]);
    }
  });

  // A main path into STEREO is the channel's fader, which every reader takes at unity without a
  // level, as the write does — and which the app itself saves without one.
  it("leaves a send that carries a level, a main path, and a wire that is not a send, alone", () => {
    const plan = doc([
      { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -96.5 } },
      { from: "ch2:out", to: "bus.stereo:in", kind: "send", params: { pan: 10 } },
      { from: "bus.fx1:out", to: "bus.stereo:in", kind: "send" },
      { from: "bus.stereo:out", to: "bus.stream:in", kind: "source" },
      { from: "bus.mix1:out", to: "bus.stereo:in", kind: "sendSwitch", params: { on: true } },
    ]);
    expect(plan.connections, "the premise: every wire survives the sanitiser").toHaveLength(5);
    expect(sendLevelProblems(u44v, plan)).toEqual([]);
  });

  it("finds nothing in a new plan or the factory plan, as the app saves either", () => {
    for (const id of MODEL_IDS) {
      for (const plan of [emptyPlan(id), defaultPlan(id)]) {
        ensureFixedConnections(getModel(id), plan);
        expect(sendLevelProblems(getModel(id), plan), id).toEqual([]);
        expect(sendLevelProblems(getModel(id), deserialize(serialize(plan))), id).toEqual([]);
      }
    }
  });

  it("neither refuses the document nor asks the operator about it", () => {
    const [problem] = sendLevelProblems(u44v, doc([{ from: "ch1:out", to: "bus.mix1:in", kind: "send" }]));
    expect(problem).toBeDefined();
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
  });
});

// A STEREO-linked pair holds one set of values on the unit, which copies the odd channel's onto the
// even one when the pair is linked. A document whose members disagree is two values the unit cannot
// hold, so the load copies the primary's onto the secondary and says so — a document naming only the
// primary included, whose secondary would otherwise take its own factory values.
describe("linkedPairProblems", () => {
  const u44v = getModel("URX44V");
  const doc = (nodeParams: unknown, connections: unknown[] = []): Plan =>
    deserialize(
      JSON.stringify({ format: "urx-router-plan", version: PLAN_VERSION, modelId: "URX44V", nodeParams, connections }),
    );
  const load = (plan: Plan) => prepareLoadedPlan(u44v, plan, planProblems(u44v, plan));
  /** What the write sends for one param on each member, by the address's y. */
  const sentPair = (plan: Plan, name: string): number[] =>
    planToCommands(u44v, plan)
      .filter((c) => c.name === name && (c.node === "ch1" || c.node === "ch2"))
      .map((c) => c.vdValue);
  const send = (from: string, to: string, params?: Record<string, unknown>) => ({
    from: `${from}:out`,
    to: `${to}:in`,
    kind: "send",
    ...(params ? { params } : {}),
  });

  // The record follows the value the write sends: a range repair records its value as the fill's,
  // and the copy then hands the primary's record to the secondary along with the value.
  it.each<[string, number, number, number, "default" | "load"]>([
    ["the primary bounded, the secondary copied from it", 39, 100, 40, "default"],
    ["the secondary bounded, then replaced by the primary's own", 100, 39, 100, "load"],
    ["the secondary bounded onto what the copy then writes", 40, 39, 40, "load"],
  ])("records a linked secondary's copied value as the primary's: %s", (_, ch1, ch2, sent, record) => {
    const plan = doc({ ch1: { stereoLink: true, panBal: PAN_BAL_PAN, hpfFreq: ch1 }, ch2: { hpfFreq: ch2 } });
    load(plan);
    expect([plan.nodeParams.ch1?.hpfFreq, plan.nodeParams.ch2?.hpfFreq]).toEqual([sent, sent]);
    expect(plan.paramSource?.get(nodeParamContestPath("ch2", "hpfFreq"))).toBe(record);
  });

  it("copies the primary's shared values onto a secondary that disagrees, and says which", () => {
    const plan = doc({
      ch1: { stereoLink: true, panBal: PAN_BAL_PAN, gate: { threshold: -50 }, hpfFreq: 100, gain: 20 },
      ch2: { gate: { threshold: -30 }, hpfFreq: 60, gain: 40 },
    });
    expect(sentPair(plan, "GATE_THRESHOLD"), "the premise: the write sends two thresholds").toHaveLength(2);
    const problems = linkedPairProblems(u44v, plan);
    expect(problems.map((p) => [p.nodes, [...p.keys].sort(), p.sends])).toEqual([
      [["ch1", "ch2"], ["gate", "hpfFreq"], []],
    ]);
    expect(planProblems(u44v, plan).filter((p) => p.reason === "linkedPair")).toEqual(problems);
    const repairs = load(plan);
    expect(repairs.linkedPairs).toEqual(problems);
    expect(plan.nodeParams.ch2?.gate).toEqual(plan.nodeParams.ch1?.gate);
    expect(plan.nodeParams.ch2?.hpfFreq).toBe(100);
    // The input stage is each member's own jack's.
    expect(plan.nodeParams["in.micline_1_2"]?.gainR).toBe(40);
    for (const name of ["GATE_THRESHOLD", "HPF_FREQ"]) {
      const [a, b] = sentPair(plan, name);
      expect(b, name).toBe(a);
    }
    expect(linkedPairProblems(u44v, plan)).toEqual([]);
  });

  it("gives the secondary of a document naming only the primary the primary's values", () => {
    const plan = doc({ ch1: { stereoLink: true, panBal: PAN_BAL_BAL, gateOn: true, gate: { threshold: -40 } } });
    expect(plan.nodeParams.ch2, "the premise: the document names only the primary").toBeUndefined();
    const [problem] = linkedPairProblems(u44v, plan);
    expect(problem?.keys.sort()).toEqual(["gate", "gateOn"]);
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
    load(plan);
    expect(plan.nodeParams.ch2?.gateOn).toBe(true);
    expect(plan.nodeParams.ch2?.gate?.threshold).toBe(-40);
    expect(plan.nodeParams["in.micline_1_2"]?.gainR, "the factory input stage").toBe(
      defaultPlan("URX44V").nodeParams["in.micline_1_2"]?.gainR,
    );
  });

  it("leaves an agreeing pair, an unlinked one and a pair differing only in its own values alone", () => {
    const shared = { gate: { threshold: -40 }, hpfFreq: 100 };
    expect(linkedPairProblems(u44v, doc({ ch1: { stereoLink: true, ...shared }, ch2: shared }))).toEqual([]);
    expect(linkedPairProblems(u44v, doc({ ch1: { ...shared }, ch2: { hpfFreq: 60 } }))).toEqual([]);
    expect(linkedPairProblems(u44v, doc({ ch1: { stereoLink: false }, ch2: { hpfFreq: 60 } }))).toEqual([]);
    const own = doc({
      ch1: { stereoLink: true, gain: 10, phase: true, phantom: true },
      ch2: { gain: 30, phase: false, phantom: false },
    });
    expect(linkedPairProblems(u44v, own)).toEqual([]);
  });

  // The insert effect is the refusal's: a pair disagreeing about what the write sends there is
  // refused, and one agreeing about it keeps what each member stores.
  it("neither compares nor copies the insert effect", () => {
    const fx = INSERT_FX_OPTIONS[1].value;
    const plan = doc({
      ch1: { stereoLink: true, insertFx: fx, insertFxOn: true },
      ch2: { insertFx: fx, insertFxOn: true, insertFxParams: { stray: 5 } },
    });
    expect(linkedPairProblems(u44v, plan)).toEqual([]);
    const split = doc({
      ch1: { stereoLink: true, insertFx: fx, insertFxOn: true, hpfFreq: 100 },
      ch2: { insertFx: fx },
    });
    const [problem] = linkedPairProblems(u44v, split);
    expect(problem?.keys).toEqual(["hpfFreq"]);
    load(split);
    expect(split.nodeParams.ch2?.insertFxOn, "the secondary keeps its own").not.toBe(true);
  });

  it("copies each pair of sends the way the write reads them, the pan in BAL only", () => {
    const panMode = doc({ ch1: { stereoLink: true, panBal: PAN_BAL_PAN } }, [
      send("ch1", "bus.mix1", { level: -10 }),
      send("ch1", "bus.stereo", { pan: -63 }),
      send("ch2", "bus.stereo", { pan: 63 }),
      send("ch2", "bus.mix2", { level: -96.5, on: false }),
    ]);
    const [problem] = linkedPairProblems(u44v, panMode);
    // MIX 1: the secondary omits it and takes the seed. MIX 2: absent ON is on.
    expect(problem?.sends).toEqual(["bus.mix1:in", "bus.mix2:in"]);
    load(panMode);
    const wire = (from: string, to: string) => panMode.connections.find((c) => c.from === from && c.to === to);
    expect(wire("ch2:out", "bus.mix1:in")?.params?.level).toBe(-10);
    expect(wire("ch2:out", "bus.mix2:in")?.params?.on).toBeUndefined();
    expect(wire("ch1:out", "bus.mix2:in"), "the primary's seed, added to copy from").toBeDefined();
    expect(wire("ch2:out", "bus.mix2:in")?.params?.level).toBe(wire("ch1:out", "bus.mix2:in")?.params?.level);
    // Each member's own position outside BAL.
    expect([wire("ch1:out", "bus.stereo:in")?.params?.pan, wire("ch2:out", "bus.stereo:in")?.params?.pan]).toEqual([
      -63, 63,
    ]);

    const bal = doc({ ch1: { stereoLink: true, panBal: PAN_BAL_BAL } }, [
      send("ch1", "bus.stereo", { pan: -25 }),
      send("ch2", "bus.stereo", { pan: 40 }),
    ]);
    expect(linkedPairProblems(u44v, bal)[0]?.sends).toEqual(["bus.stereo:in"]);
    load(bal);
    expect(bal.connections.find((c) => c.from === "ch2:out" && c.to === "bus.stereo:in")?.params?.pan).toBe(-25);
  });

  // In BAL the copy moves the secondary's balance, which is the pan a linked MIX holds its send at,
  // so the send-pan repair reads the pair as the copy leaves it.
  it("comes before the send pans a Pan Link sets", () => {
    const plan = doc({ ch1: { stereoLink: true, panBal: PAN_BAL_BAL }, "bus.mix1": { panLink: true } }, [
      send("ch1", "bus.stereo", { pan: -25 }),
      send("ch2", "bus.stereo", { pan: 40 }),
      send("ch1", "bus.mix1", { pan: 10 }),
      send("ch2", "bus.mix1", { pan: 10 }),
    ]);
    const pans = planProblems(u44v, plan).filter((p) => p.reason === "linkedSendPan");
    expect(pans.map((p) => `${p.from} ${p.pan}`)).toEqual(["ch1:out -25", "ch2:out -25"]);
    load(plan);
    expect(plan.connections.find((c) => c.from === "ch2:out" && c.to === "bus.mix1:in")?.params?.pan).toBe(-25);
  });

  it("gives a copied send param the primary's record of where it came from", () => {
    const plan = doc({ ch1: { stereoLink: true } }, [
      send("ch1", "bus.mix1", { level: -10 }),
      send("ch2", "bus.mix1", { level: -20 }),
    ]);
    load(plan);
    expect(plan.paramSource?.get(connParamContestKey("ch2:out", "bus.mix1:in", "level"))).toBe("load");
    const seeded = doc({ ch1: { stereoLink: true } }, [send("ch2", "bus.mix1", { level: -20 })]);
    load(seeded);
    expect(seeded.paramSource?.has(connParamContestKey("ch2:out", "bus.mix1:in", "level"))).toBe(false);
  });

  it("finds nothing in a new plan or the factory plan", () => {
    for (const id of MODEL_IDS) {
      const factory = defaultPlan(id);
      for (const [a] of getModel(id).channelPairs)
        factory.nodeParams[a] = { ...factory.nodeParams[a], stereoLink: true };
      ensureFixedConnections(getModel(id), factory);
      expect(linkedPairProblems(getModel(id), factory), id).toEqual([]);
      expect(linkedPairProblems(getModel(id), emptyPlan(id)), id).toEqual([]);
    }
  });
});

// While a MIX bus's Pan Link is on, the unit holds every send pan into it at its source's own pan /
// balance and the write sends none of them, so a document carrying another value is set to the
// source's on load — the value `sendPansToSources` sets when the link turns on — and the load says
// so. An absent pan, send or main path counts as 0, the way every reader counts it.
describe("linkedSendPanProblems", () => {
  const u44v = getModel("URX44V");
  const conn = (from: string, to: string, pan?: number): PlanConnection => ({
    from,
    to,
    kind: "send",
    ...(pan === undefined ? {} : { params: { pan } }),
  });
  const main = (src: string, pan?: number) => conn(ref(src, "out"), ref("bus.stereo", "in"), pan);
  const send = (src: string, bus: string, pan?: number) => conn(ref(src, "out"), ref(bus, "in"), pan);
  const doc = (connections: PlanConnection[], nodeParams: Plan["nodeParams"] = { "bus.mix1": { panLink: true } }) => ({
    ...emptyPlan("URX44V"),
    connections,
    nodeParams,
  });
  const found = (plan: Plan) => linkedSendPanProblems(u44v, plan).map((p) => `${p.from} ${p.stored} -> ${p.pan}`);

  it("sets a mono, a stereo and an FX channel's send to its source's own pan, and nothing else", () => {
    const plan = doc(
      [
        main("ch1", -20),
        send("ch1", "bus.mix1", 40),
        main("ch_5_6", 25),
        send("ch_5_6", "bus.mix1", -10),
        main("bus.fx1", -30),
        send("bus.fx1", "bus.mix1", 0),
        // The same source into the MIX that is not linked keeps what it has.
        send("ch1", "bus.mix2", 40),
      ],
      { "bus.mix1": { panLink: true } },
    );
    const problems = linkedSendPanProblems(u44v, plan);
    expect(problems).toEqual([
      { reason: "linkedSendPan", from: "ch1:out", to: "bus.mix1:in", stored: 40, pan: -20 },
      { reason: "linkedSendPan", from: "ch_5_6:out", to: "bus.mix1:in", stored: -10, pan: 25 },
      { reason: "linkedSendPan", from: "bus.fx1:out", to: "bus.mix1:in", stored: 0, pan: -30 },
    ]);
    expect(planProblems(u44v, plan).filter((p) => p.reason === "linkedSendPan")).toEqual(problems);
    applyLinkedSendPans(u44v, plan, problems);
    const pans = (bus: string) =>
      Object.fromEntries(plan.connections.filter((c) => c.to === ref(bus, "in")).map((c) => [c.from, c.params?.pan]));
    expect(pans("bus.mix1")).toEqual({ "ch1:out": -20, "ch_5_6:out": 25, "bus.fx1:out": -30 });
    expect(pans("bus.mix2")).toEqual({ "ch1:out": 40 });
    expect(linkedSendPanProblems(u44v, plan)).toEqual([]);
  });

  // Each member takes the pan on its own main path, which is its own position in PAN mode and
  // the pair's one balance in BAL.
  it.each([
    ["PAN", PAN_BAL_PAN, -63, 63],
    ["BAL", PAN_BAL_BAL, -25, -25],
  ])("sets each member of a STEREO-linked pair in %s to its own main path's pan", (_mode, panBal, a, b) => {
    const plan = doc([main("ch1", a), main("ch2", b), send("ch1", "bus.mix1", 40), send("ch2", "bus.mix1", 40)], {
      ch1: { stereoLink: true, panBal },
      "bus.mix1": { panLink: true },
    });
    applyLinkedSendPans(u44v, plan, linkedSendPanProblems(u44v, plan));
    expect(plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")?.params?.pan).toBe(a);
    expect(plan.connections.find((c) => c.from === "ch2:out" && c.to === "bus.mix1:in")?.params?.pan).toBe(b);
  });

  it("counts a FIXED MIX whose Pan Link is on", () => {
    const plan = doc([main("ch1", 15), send("ch1", "bus.mix2", -5)], {
      "bus.mix2": { panLink: true, busType: BUS_TYPE_FIXED },
    });
    expect(found(plan)).toEqual(["ch1:out -5 -> 15"]);
  });

  it("reads an absent pan, send or main path as 0", () => {
    expect(found(doc([main("ch1", 30), send("ch1", "bus.mix1")]))).toEqual(["ch1:out undefined -> 30"]);
    expect(found(doc([main("ch1"), send("ch1", "bus.mix1", 20)]))).toEqual(["ch1:out 20 -> 0"]);
    expect(found(doc([send("ch1", "bus.mix1", 20)]))).toEqual(["ch1:out 20 -> 0"]);
    // …and a pair at 0 on both sides is nothing to set, however either is spelled.
    expect(found(doc([main("ch1"), send("ch1", "bus.mix1")]))).toEqual([]);
    expect(found(doc([main("ch1", 0), send("ch1", "bus.mix1")]))).toEqual([]);
    expect(found(doc([send("ch1", "bus.mix1", 0)]))).toEqual([]);
  });

  // The load adds every fixed send a document omits; one into a linked MIX is added carrying the
  // pan, with everything else the fixed seed gives it.
  it("adds a send the document omits, carrying the source's pan", () => {
    const plan = doc([main("ch1", 30)]);
    const problems = linkedSendPanProblems(u44v, plan);
    expect(problems).toEqual([{ reason: "linkedSendPan", from: "ch1:out", to: "bus.mix1:in", pan: 30 }]);
    applyLinkedSendPans(u44v, plan, problems);
    const rule = u44v.rules.find((r) => r.from === "ch1:out" && r.to === "bus.mix1:in")!;
    const seeded = fixedConnection(u44v, rule);
    expect(plan.connections.filter((c) => c.to === "bus.mix1:in")).toEqual([
      { ...seeded, params: { ...seeded.params, pan: 30 } },
    ]);
    // …and the load's own completion then adds nothing in its place.
    const before = plan.connections.length;
    ensureFixedConnections(u44v, plan);
    expect(plan.connections.filter((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")).toHaveLength(1);
    expect(plan.connections.length).toBeGreaterThan(before);
  });

  it("finds nothing for a MIX whose Pan Link is off, absent or not written as true", () => {
    const wires = [main("ch1", -20), send("ch1", "bus.mix1", 40)];
    expect(found(doc(wires, {}))).toEqual([]);
    expect(found(doc(wires, { "bus.mix1": { panLink: false } }))).toEqual([]);
    expect(found(doc(wires, { "bus.mix1": { panLink: 1 as unknown as boolean } }))).toEqual([]);
    // The positive control: the same wires under the link are found.
    expect(found(doc(wires))).toEqual(["ch1:out 40 -> -20"]);
  });

  it("finds nothing in a new plan or the factory plan", () => {
    for (const id of MODEL_IDS) {
      expect(linkedSendPanProblems(getModel(id), emptyPlan(id)), id).toEqual([]);
      expect(linkedSendPanProblems(getModel(id), defaultPlan(id)), id).toEqual([]);
    }
  });

  // The value is the one the link's own edge sets, on every model: the repaired document and the
  // same document with `sendPansToSources` run on each linked MIX hold the same send pans.
  it.each(MODEL_IDS)("%s: sets the value sendPansToSources sets", (id) => {
    const m = getModel(id);
    const base = defaultPlan(id);
    base.nodeParams["bus.mix1"] = { ...base.nodeParams["bus.mix1"], panLink: true };
    base.nodeParams["bus.mix2"] = { ...base.nodeParams["bus.mix2"], panLink: true, busType: BUS_TYPE_FIXED };
    let n = 0;
    for (const c of base.connections) {
      if (c.kind !== "send") continue;
      n += 7;
      c.params = { ...c.params, pan: (n % 127) - 63 };
    }
    const repaired = structuredClone(base);
    const problems = linkedSendPanProblems(m, repaired);
    expect(problems.length, "the premise: the document disagrees with the unit").toBeGreaterThan(0);
    applyLinkedSendPans(m, repaired, problems);
    const edged = structuredClone(base);
    for (const bus of ["bus.mix1", "bus.mix2"]) sendPansToSources(edged, bus);
    const pans = (p: Plan) => p.connections.map((c) => `${c.from} ${c.to} ${c.params?.pan ?? 0}`);
    expect(pans(repaired)).toEqual(pans(edged));
  });

  it("neither refuses the document nor asks the operator about it", () => {
    const [problem] = linkedSendPanProblems(u44v, doc([main("ch1", 30)]));
    expect(problem).toBeDefined();
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
  });
});

// A number written where the factory values hold an on/off is sent as on unless it is 0, and the
// load converts it to that on/off so every reader of the plan holds a boolean there.
describe("compOneKnobProblems", () => {
  const u44v = getModel("URX44V");
  const doc = (nodeParams: Plan["nodeParams"]): Plan => ({ ...emptyPlan("URX44V"), nodeParams });
  const factory = defaultPlan("URX44V").nodeParams.ch1!.comp as Record<string, unknown>;
  const found = (plan: Plan) =>
    compOneKnobProblems(u44v, plan).map(
      (p) => `${p.node} ${p.keys.map((k) => `${k.key}:${String(k.stored)}->${k.value}`).join(" ")}`,
    );

  it("sets attack, release and Auto Makeup to the knob's values on a channel whose 1-knob is on", () => {
    const plan = doc({
      ch1: { comp: { oneKnob: true, attack: 10, release: 100, autoMakeup: true, oneKnobLevel: 60 } },
      ch3: { comp: { oneKnob: true, attack: COMP_ONE_KNOB_ON.attack, release: COMP_ONE_KNOB_ON.release } },
    });
    const problems = compOneKnobProblems(u44v, plan);
    expect(problems).toEqual([
      {
        reason: "compOneKnob",
        node: "ch1",
        keys: [
          { key: "attack", stored: 10, value: COMP_ONE_KNOB_ON.attack },
          { key: "release", stored: 100, value: COMP_ONE_KNOB_ON.release },
          { key: "autoMakeup", stored: true, value: false },
        ],
      },
    ]);
    expect(planProblems(u44v, plan).filter((p) => p.reason === "compOneKnob")).toEqual(problems);
    expect(isRefusal(problems[0]) || needsDecision(problems[0])).toBe(false);
    applyCompOneKnobs(plan, problems);
    // The level is the operator's to move once the knob is on, and stays.
    expect(plan.nodeParams.ch1!.comp).toEqual({
      oneKnob: true,
      attack: COMP_ONE_KNOB_ON.attack,
      release: COMP_ONE_KNOB_ON.release,
      autoMakeup: false,
      oneKnobLevel: 60,
    });
    expect(compOneKnobProblems(u44v, plan)).toEqual([]);
  });

  // A key the document leaves out, or carries in a form the range check drops, is the factory
  // value the fill gives it, which is off the knob's attack and release and on its Auto Makeup.
  it("reads an absent or unreadable key as the factory value", () => {
    expect(factory.attack).not.toBe(COMP_ONE_KNOB_ON.attack);
    expect(factory.autoMakeup).toBe(false);
    expect(found(doc({ ch1: { comp: { oneKnob: true } } }))).toEqual([
      "ch1 attack:undefined->24.87 release:undefined->295.5",
    ]);
    expect(
      found(doc({ ch1: { comp: { oneKnob: true, attack: "fast", release: 295.5, autoMakeup: 1 } } as never })),
    ).toEqual(["ch1 attack:fast->24.87"]);
  });

  it("finds nothing while the knob is off, not written as true, or on a channel with no COMP", () => {
    const comp = { attack: 10, release: 100, autoMakeup: true };
    expect(found(doc({ ch1: { comp: { ...comp, oneKnob: false } } }))).toEqual([]);
    expect(found(doc({ ch1: { comp: { ...comp } } }))).toEqual([]);
    expect(found(doc({ ch1: { comp: { ...comp, oneKnob: "on" as unknown as boolean } } }))).toEqual([]);
    expect(found(doc({ ch1: { compEqType: COMP_EQ_SSMCS, comp: { ...comp, oneKnob: true } } }))).toEqual([]);
    expect(found(doc({ ch_5_6: { comp: { ...comp, oneKnob: true } } }))).toEqual([]);
  });

  // The check reads the plan as the on/off conversion and the linked-pair copy leave it, which
  // is the order the load applies them in.
  it("reads a 1-knob written as a number, and a STEREO-linked secondary the pair copy fills", () => {
    const plan = doc({ ch1: { stereoLink: true, comp: { oneKnob: 1 as unknown as boolean, attack: 10 } } });
    const problems = planProblems(u44v, plan).filter((p) => p.reason === "compOneKnob");
    expect(problems.map((p) => (p as { node: string }).node)).toEqual(["ch1", "ch2"]);
    const loaded = structuredClone(plan);
    prepareLoadedPlan(u44v, loaded, planProblems(u44v, loaded));
    for (const id of ["ch1", "ch2"])
      expect(loaded.nodeParams[id]!.comp, id).toMatchObject({
        oneKnob: true,
        attack: COMP_ONE_KNOB_ON.attack,
        release: COMP_ONE_KNOB_ON.release,
        autoMakeup: false,
      });
  });
});

describe("mbcOneKnobProblems", () => {
  const u44v = getModel("URX44V");
  const doc = (params: Record<string, unknown>, extra: Partial<NodeParams> = {}): Plan => ({
    ...emptyPlan("URX44V"),
    nodeParams: { "bus.stereo": { insertFx: 1792, insertFxOn: true, insertFxParams: params as never, ...extra } },
  });
  const found = (plan: Plan) =>
    mbcOneKnobProblems(u44v, plan).map(
      (p) => `${p.node} ${p.slots.map((s) => `${s.slot}:${String(s.stored)}->${s.value}`).join(" ")}`,
    );

  it("sets the fixed slots to the type's own values on an M.B.Comp whose 1-knob is on", () => {
    const plan = doc({ "mbc:6": 1, "mbc:7": 30, "mbc:8": 5, "12": 1, "mbc:26": 59, "mbc:9": 90 });
    const problems = mbcOneKnobProblems(u44v, plan);
    expect(problems).toEqual([
      {
        reason: "mbcOneKnob",
        node: "bus.stereo",
        slots: [
          { slot: 8, stored: 5, value: 17 },
          { slot: 12, stored: 1, value: 0 },
          { slot: 26, stored: 59, value: 68 },
        ],
      },
    ]);
    expect(planProblems(u44v, plan).filter((p) => p.reason === "mbcOneKnob")).toEqual(problems);
    expect(isRefusal(problems[0]) || needsDecision(problems[0])).toBe(false);
    applyMbcOneKnobs(plan, problems);
    // The Level and a value the Level recomputes are left as the document wrote them; a bare slot
    // the repair sets is re-keyed under the family.
    expect(plan.nodeParams["bus.stereo"]!.insertFxParams).toEqual({
      "mbc:6": 1,
      "mbc:7": 30,
      "mbc:8": 17,
      "mbc:12": 0,
      "mbc:26": 68,
      "mbc:9": 90,
    });
    expect(mbcOneKnobProblems(u44v, plan)).toEqual([]);
  });

  // A value is read the way the write would send it: bounded to its slot's window first, and a
  // slot the document leaves out is the type's own value the load completes it with.
  it("reads a value as the write would send it, and an absent slot as the type's own", () => {
    expect(found(doc({ "mbc:6": 1 }))).toEqual([]);
    expect(found(doc({ "mbc:6": 1, "mbc:26": 68.2, "mbc:8": 16.6 }))).toEqual([]);
    expect(found(doc({ "mbc:6": 1, "mbc:26": 100 }))).toEqual(["bus.stereo 26:100->68"]);
  });

  it("finds nothing while the knob is off, on another effect, or on a node with no such insert", () => {
    expect(found(doc({ "mbc:6": 0, "mbc:26": 59 }))).toEqual([]);
    expect(found(doc({ "mbc:26": 59 }))).toEqual([]);
    expect(found(doc({ "mbc:6": 1, "mbc:26": 59 }, { insertFx: 1793 }))).toEqual([]);
    const channel: Plan = {
      ...emptyPlan("URX44V"),
      nodeParams: { ch1: { insertFx: 1792, insertFxParams: { "mbc:6": 1, "mbc:26": 59 } } },
    };
    expect(found(channel), "the selector is off a channel's menu").toEqual([]);
  });
});

describe("booleanParamProblems", () => {
  /** Every on/off leaf of `value`, dotted, an array element by its index. */
  const booleanLeaves = (value: unknown, path: string[] = [], out: string[] = []): string[] => {
    if (typeof value === "boolean") out.push(path.join("."));
    else if (Array.isArray(value)) value.forEach((v, i) => booleanLeaves(v, [...path, String(i)], out));
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) booleanLeaves(v, [...path, k], out);
    return out;
  };
  const at = (np: unknown, path: string): unknown =>
    path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], np);
  /** Every on/off leaf of the plan written as the next of 1, 0, 2, -1, 0.5, in place. */
  const numbersEverywhere = (plan: Plan): { node: string; path: string; n: number }[] => {
    const written: { node: string; path: string; n: number }[] = [];
    const cycle = [1, 0, 2, -1, 0.5];
    for (const [node, np] of Object.entries(plan.nodeParams))
      for (const path of booleanLeaves(np)) {
        const keys = path.split(".");
        const holder = (keys.length > 1 ? at(np, keys.slice(0, -1).join(".")) : np) as Record<string, unknown>;
        const n = cycle[written.length % cycle.length];
        holder[keys[keys.length - 1]] = n;
        written.push({ node, path, n });
      }
    return written;
  };

  // The set is read off the factory values, so it follows a new on/off the day the factory
  // carries one. Spelled out here so the change shows in a diff and is looked at: these are the
  // NodeParams on/off fields, an array element's written once.
  it("reads its on/off leaves off the factory values: the NodeParams on/off fields", () => {
    const patterns = new Set<string>();
    for (const id of MODEL_IDS)
      for (const np of Object.values(defaultPlan(id).nodeParams))
        for (const path of booleanLeaves(np)) patterns.add(path.replace(/\.\d+(?=\.|$)/g, "[]"));
    expect([...patterns].sort()).toEqual(
      [
        "on",
        "hpf",
        "insertFxOn",
        "stereoLink",
        "panLink",
        "eqOn",
        "eqOneKnob.on",
        "eqBands[].on",
        "geq.sides[].on",
        "comp.autoMakeup",
        "comp.oneKnob",
        "ssmcs.on",
        "ssmcs.sc.on",
        "ssmcs.eq.low.on",
        "ssmcs.eq.mid.on",
        "ssmcs.eq.high.on",
        "duckerOn",
        "gateOn",
        "compOn",
        "phantomL",
        "phantomR",
        "phase",
        "phaseL",
        "phaseR",
        "clipSafeL",
        "clipSafeR",
        "hiZL",
        "hiZR",
        "osc.on",
        "cueInterrupt",
        "mono",
        "delay.on",
      ].sort(),
    );
  });

  it.each(MODEL_IDS)("%s: converts every on/off leaf written as a number, 0 to off and anything else to on", (id) => {
    const m = getModel(id);
    const plan = deserialize(serialize(defaultPlan(id)));
    const written = numbersEverywhere(plan);
    expect(written.length, "the premise: the factory carries on/off leaves").toBeGreaterThan(0);
    const problems = booleanParamProblems(m, plan);
    expect(problems.map((p) => [p.node, p.path, p.stored, p.value])).toEqual(
      written.map((w) => [w.node, w.path, w.n, w.n !== 0]),
    );
    applyBooleanParams(plan, problems);
    for (const w of written) expect(at(plan.nodeParams[w.node], w.path), `${w.node}.${w.path}`).toBe(w.n !== 0);
    expect(booleanParamProblems(m, plan)).toEqual([]);
  });

  it("leaves a boolean, a number where the factory holds no on/off, and a leaf it does not carry alone", () => {
    const u44v = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    expect(booleanParamProblems(u44v, plan)).toEqual([]);
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: 1 };
    // ch2 is the pair's secondary, which carries no Signal Type of its own.
    plan.nodeParams.ch2 = { ...plan.nodeParams.ch2, stereoLink: 1 as unknown as boolean };
    // An EQ band past the four the factory carries.
    plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, eqBands: [...plan.nodeParams.ch3!.eqBands!, { on: 1 } as never] };
    expect(booleanParamProblems(u44v, plan)).toEqual([]);
    // The positive control: the same number at an on/off the factory carries is found.
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpf: 1 as unknown as boolean };
    expect(booleanParamProblems(u44v, plan)).toEqual([
      { reason: "booleanParam", node: "ch1", path: "hpf", stored: 1, value: true },
    ]);
  });

  // The other checks read the document the way the load leaves it: a link or a pair written as 1
  // is linked to them, as it is to the write.
  it("hands the other checks the document converted", () => {
    const u44v = getModel("URX44V");
    const linked = defaultPlan("URX44V");
    linked.nodeParams["bus.mix1"] = { ...linked.nodeParams["bus.mix1"], panLink: 1 as unknown as boolean };
    linked.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!.params = { pan: -20 };
    linked.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")!.params = { pan: 40 };
    expect(linkedSendPanProblems(u44v, linked), "the premise: the check reads 1 as unlinked").toEqual([]);
    expect(planProblems(u44v, linked).filter((p) => p.reason === "linkedSendPan")).toHaveLength(1);

    const [compander] = INPUT_SLOTS.get("compander")!;
    const pair = defaultPlan("URX44V");
    pair.nodeParams.ch1 = { ...pair.nodeParams.ch1, stereoLink: 1 as unknown as boolean, insertFx: compander.value };
    expect(insertFxPairProblems(u44v, pair), "the premise: the check reads 1 as unlinked").toEqual([]);
    expect(planProblems(u44v, pair).filter((p) => p.reason === "insertFxPair")).toHaveLength(1);
    // …and the document itself is not converted by being asked about.
    expect(pair.nodeParams.ch1!.stereoLink).toBe(1);
  });

  it("neither refuses the document nor asks the operator about it", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, on: 0 as unknown as boolean };
    const [problem] = booleanParamProblems(getModel("URX44V"), plan);
    expect(problem).toBeDefined();
    expect(isRefusal(problem)).toBe(false);
    expect(needsDecision(problem)).toBe(false);
  });
});

// The loader's order, in the one function it calls: the repairs, on/off conversion first, then
// the completion from the factory values, then the rate rule.
describe("prepareLoadedPlan", () => {
  const u44v = getModel("URX44V");
  const load = (plan: Plan) => prepareLoadedPlan(u44v, plan, planProblems(u44v, plan));

  it("records a value it moves into what the write sends as the fill's, and the document's own as the document's", () => {
    const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.mix1"] = { eqType: 2, geq: { link: 3 } }; // an enum off its menu
    plan.nodeParams["bus.mix2"] = { eqType: 2, geq: { link: 2 } }; // on its menu
    plan.nodeParams["ch1"] = { hpfFreq: 601.25 }; // past the knob's last stop
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayLpf: lpf.rawMin! - 1, delayHpf: 40 } } };
    const repairs = load(plan);
    expect(repairs.ranged.map((p) => [p.node, p.key, p.action]).sort()).toEqual([
      ["bus.fx2", "delayLpf", "bound"],
      ["bus.mix1", "geq.link", "bound"],
      ["ch1", "hpfFreq", "bound"],
    ]);
    const source = (node: string, path: string) => plan.paramSource?.get(nodeParamContestPath(node, path));
    expect([plan.nodeParams["bus.mix1"]!.geq!.link, source("bus.mix1", "geq.link")]).toEqual([0, "default"]);
    expect([plan.nodeParams["ch1"]!.hpfFreq, source("ch1", "hpfFreq")]).toEqual([600, "default"]);
    expect(source("bus.fx2", "fxEffect.params.delayLpf")).toBe("default");
    expect(source("bus.mix2", "geq.link"), "a value the load keeps").toBe("load");
    expect(source("bus.fx2", "fxEffect.params.delayHpf"), "a value the load keeps").toBe("load");
  });

  // The factory values carry only the factory effect's parameters, so a parameter of another effect
  // the load removed is one the fill cannot give back: the load gives it the default the write
  // would send for it, recorded as the fill's.
  it.each([
    ["one parameter of a selected effect the channel does not ship with", "param"],
    ["the whole parameter map", "map"],
  ])("gives back %s at its default, as the fill's", (_, shape) => {
    const pingPong = 1025;
    const descs = fxParams(pingPong);
    const first = descs[0]!;
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = {
      fxEffect: { type: pingPong, params: (shape === "param" ? { [first.key]: true } : true) as never },
    };
    load(plan);
    const params = plan.nodeParams["bus.fx2"]!.fxEffect!.params!;
    const record = (key: string) => plan.paramSource?.get(nodeParamContestPath("bus.fx2", `fxEffect.params.${key}`));
    // A key the factory effect shares with the selected one the fill already gives back, at the
    // factory effect's value; the rest come back at the selected effect's own default.
    const factory = new Set(fxParams(1024).map((d) => d.key));
    for (const d of shape === "param" ? [first] : descs) {
      expect(params[d.key], d.key).toBeTypeOf("number");
      if (!factory.has(d.key)) expect(params[d.key], d.key).toBe(d.def);
      expect(record(d.key), d.key).toBe("default");
    }
    expect(factory.has(first.key), "the premise: the removed parameter is one the fill cannot give back").toBe(false);
  });

  it("converts an on/off before the HI-Z rule bounds it", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["in.micline_3_4"] = { hiZL: 1 as unknown as boolean, phantomL: 1 as unknown as boolean };
    const repairs = load(plan);
    expect(repairs.booleans.map((p) => p.path).sort()).toEqual(["hiZL", "phantomL"]);
    expect(repairs.ranged.map((p) => [p.key, p.action])).toEqual([["phantomL", "bound"]]);
    expect(plan.nodeParams["in.micline_3_4"]!.hiZL).toBe(true);
    expect(plan.nodeParams["in.micline_3_4"]!.phantomL).toBe(false);
  });

  it("completes a value a repair dropped from the factory values, where the repairs alone leave it absent", () => {
    const factoryType = defaultPlan("URX44V").nodeParams["bus.fx1"]?.fxEffect?.type;
    expect(factoryType, "the premise: the factory selects an effect").toBeDefined();
    const doc = (): Plan => {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["bus.fx1"] = { fxEffect: { type: 999, on: false } } as never;
      return plan;
    };
    const repaired = doc();
    applyLoadRepairs(u44v, repaired, planProblems(u44v, repaired));
    expect(repaired.nodeParams["bus.fx1"]?.fxEffect?.type).toBeUndefined();
    const loaded = doc();
    load(loaded);
    expect(loaded.nodeParams["bus.fx1"]?.fxEffect?.type).toBe(factoryType);
  });

  // The unit fills an engine with the type's defaults only on the transition into it, so a slot
  // the document leaves out is one the write would send nothing for while the screen prints the
  // default. The load puts the default in the plan, recorded as the fill's.
  it("gives a selected insert effect every engine slot the document leaves out, recorded as the fill's", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams.ch1 = { insertFx: 1794, insertFxParams: { "compander:6": -900 } };
    plan.nodeParams["bus.stereo"] = { insertFx: 1792 };
    // An effect off the node's own menu reaches the unit as No Effect, so nothing is filled.
    plan.nodeParams.ch3 = { insertFx: 1792 };
    load(plan);
    const at = (node: string, key: string) => nodeParamContestPath(node, `insertFxParams.${key}`);
    const ch1 = plan.nodeParams.ch1!.insertFxParams!;
    expect(ch1["compander:6"]).toBe(-900);
    expect(plan.paramSource?.get(at("ch1", "compander:6"))).toBe("load");
    const defaults = insertFxDefaults("compander", 1794);
    for (const { slot } of insertFxWritableSlots("compander").filter((s) => s.slot !== 6)) {
      expect(ch1[`compander:${slot}`], `slot ${slot}`).toBe(defaults[slot]);
      expect(plan.paramSource?.get(at("ch1", `compander:${slot}`)), `slot ${slot}`).toBe("default");
    }
    expect(Object.keys(plan.nodeParams["bus.stereo"]!.insertFxParams ?? {})).toHaveLength(
      insertFxWritableSlots("mbc").length,
    );
    expect(plan.nodeParams.ch3!.insertFxParams).toBeUndefined();
    expect(plan.nodeParams.ch2!.insertFxParams, "No Effect, the factory selection").toBeUndefined();
  });

  // A name the write does not send is one the unit keeps, while every surface draws the node's
  // label there. The load gives each nameable node a document leaves unnamed — no entry, or an
  // empty one — its factory name, recorded as the fill's; a name the document wrote is its own.
  it.each(MODEL_IDS)("%s: names every nameable node a document leaves unnamed, recorded as the fill's", (id) => {
    const m = getModel(id);
    const factory = defaultPlan(id).nodeNames;
    const plan = deserialize(
      JSON.stringify({
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: id,
        nodeNames: { ch1: "Vox", ch2: "" },
      }),
    );
    expect(plan.nodeNames.ch2, "the premise: an empty entry survives the sanitiser").toBe("");
    prepareLoadedPlan(m, plan, planProblems(m, plan));
    expect(plan.nodeNames.ch1).toBe("Vox");
    expect(plan.paramSource?.get(nodeNameContestKey("ch1"))).toBe("load");
    const nameable = m.nodes.filter((n) => nameControl(m, n.id)).map((n) => n.id);
    expect(nameable.length, "the premise: the model has names to fill").toBeGreaterThan(2);
    for (const node of nameable.filter((n) => n !== "ch1")) {
      expect(plan.nodeNames[node], node).toBe(factory[node]);
      expect(plan.paramSource?.get(nodeNameContestKey(node)), node).toBe("default");
    }
    // Nothing is named that the unit has no name for.
    expect(Object.keys(plan.nodeNames).sort()).toEqual(nameable.sort());
  });

  // A name the load rewrote — cut to the unit's length, its trailing padding or a character the
  // file format refuses removed — is the load's, as a value it bounded is: recorded as the fill's,
  // so the write confirm names the strip when the write sends it.
  it.each(["ABCDEFGHIJKL", "ab   ", "a\u0001b"])("records the name %j the load rewrote as the fill's", (name) => {
    const m = getModel("URX44V");
    const doc = JSON.parse(serialize(defaultPlan("URX44V")));
    doc.nodeNames.ch2 = name;
    const plan = deserialize(JSON.stringify(doc));
    const problems = planProblems(m, plan);
    expect(problems.some((p) => p.reason === "documentText" && p.node === "ch2")).toBe(true);
    prepareLoadedPlan(m, plan, problems);
    expect(plan.nodeNames.ch2).not.toBe(name);
    expect(plan.paramSource?.get(nodeNameContestKey("ch2"))).toBe("default");
  });

  // A Track Count of the wrong kind is dropped, reported and refilled as every other kind mismatch
  // is, rather than coerced to 1, 0 or NaN by the rate rule the document goes through first.
  it.each([[true], [false], [[]], [[{}]], [{ a: 1 }]])("drops and reports a Track Count of %j", (value) => {
    const m = getModel("URX44V");
    const doc = JSON.parse(serialize(defaultPlan("URX44V")));
    doc.nodeParams["out.sdrec"] = { sdRecTrackCount: value };
    const plan = deserialize(JSON.stringify(doc));
    const problems = planProblems(m, plan);
    prepareLoadedPlan(m, plan, problems);
    expect(
      problems.some((p) => p.reason === "paramRange" && p.node === "out.sdrec" && p.key === "sdRecTrackCount"),
    ).toBe(true);
    expect(plan.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(
      defaultPlan("URX44V").nodeParams["out.sdrec"]?.sdRecTrackCount,
    );
  });

  // A colour is one of the unit's ten palette entries or its Off. Anything else is dropped and
  // reported, and a colourable node left without one — dropped or never written — takes its
  // factory colour, recorded as the fill's; Off and a palette hex in any case are the document's.
  it.each(MODEL_IDS)("%s: drops a colour the unit has not and colours every colourable node", (id) => {
    const m = getModel(id);
    const factory = defaultPlan(id).nodeColors;
    const plan = deserialize(
      JSON.stringify({
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: id,
        nodeColors: {
          ch1: "url(https://example.invalid/x)",
          ch2: "#FF0000",
          "bus.stereo": "off",
          "bus.mix1": "#4A78C0",
        },
      }),
    );
    const problems = planProblems(m, plan);
    const colors = problems.filter((p) => p.reason === "nodeColor");
    expect(colors.map((p) => p.node).sort()).toEqual(["ch1", "ch2"]);
    expect(colors.some(isRefusal)).toBe(false);
    expect(colors.some(needsDecision)).toBe(false);
    const repairs = prepareLoadedPlan(m, plan, problems);
    expect(repairs.colors).toEqual(colors);
    expect(plan.nodeColors["bus.stereo"]).toBe("off");
    expect(plan.nodeColors["bus.mix1"]).toBe("#4A78C0");
    expect(plan.paramSource?.get(nodeColorContestKey("bus.stereo"))).toBe("load");
    const colourable = m.nodes.filter((n) => colorControl(m, n.id)).map((n) => n.id);
    for (const node of colourable.filter((n) => n !== "bus.stereo" && n !== "bus.mix1")) {
      expect(plan.nodeColors[node], node).toBe(factory[node]);
      expect(plan.paramSource?.get(nodeColorContestKey(node)), node).toBe("default");
    }
    expect(nodeColorProblems(plan)).toEqual([]);
  });

  it("puts a Track Count the completion supplies back through the rate rule", () => {
    const factory = defaultPlan("URX44V").nodeParams["out.sdrec"]?.sdRecTrackCount;
    const atRate = trackCountAtRate(factory, 96000);
    expect(atRate, "the premise: the factory count does not fit the rate").not.toBe(factory);
    const plan = { ...emptyPlan("URX44V"), sampleRate: 96000 };
    delete plan.nodeParams["out.sdrec"];
    load(plan);
    expect(plan.nodeParams["out.sdrec"]?.sdRecTrackCount).toBe(atRate);
  });

  it("applies and returns each kind of repair the funnel reported, and leaves a refusal alone", () => {
    const plan: Plan = {
      ...emptyPlan("URX44V"),
      connections: [
        { from: "ch1:out", to: "bus.stereo:in", kind: "send", params: { pan: -20 } },
        { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { pan: 40 } },
        { from: "nope:out", to: "ch1:in", kind: "send" },
      ],
      nodeParams: { "bus.mix1": { panLink: 1 as unknown as boolean } },
    };
    const problems = planProblems(u44v, plan);
    expect(problems.filter(isRefusal), "the premise: the funnel reports a refusal").toHaveLength(1);
    const repairs = prepareLoadedPlan(u44v, plan, problems);
    expect(repairs.booleans.map((p) => `${p.node}.${p.path}`)).toEqual(["bus.mix1.panLink"]);
    expect(repairs.ranged).toEqual([]);
    expect(repairs.supplied.map((p) => `${p.from} -> ${p.to}`)).toEqual(["bus.stereo:out -> bus.stream:in"]);
    expect(repairs.linkedPans.map((p) => `${p.from} ${p.stored} -> ${p.pan}`)).toEqual(["ch1:out 40 -> -20"]);
    expect(plan.nodeParams["bus.mix1"]!.panLink).toBe(true);
    expect(plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix1:in")?.params?.pan).toBe(-20);
    expect(plan.connections.some((c) => c.to === "bus.stream:in")).toBe(true);
    expect(plan.connections.some((c) => c.from === "nope:out")).toBe(true);
  });
});

describe("planProblems", () => {
  const u44v = getModel("URX44V");
  const refused = (plan: ReturnType<typeof emptyPlan>) => planProblems(u44v, plan).filter(isRefusal);

  it("refuses a wire whose source resolves to no rule at all", () => {
    const plan = emptyPlan("URX44V");
    const from = ref("nope", "out");
    const to = ref("ch1", "in");
    plan.connections.push({ from, to, kind: "source" });
    expect(refused(plan)).toEqual([{ from, to, reason: "noRule" }]);
  });

  // A USB output's mono pair is two wires into one single-input receiver, and a document
  // holding it opens; any other second wire into a USB output is refused, every wire named.
  it("opens a document holding a USB output's mono pair, and refuses every other second wire there", () => {
    const into = (...froms: string[]) => {
      const plan = emptyPlan("URX44V");
      for (const f of froms)
        plan.connections.push({ from: ref(f, "out"), to: ref("out.usbmain_b", "in"), kind: "patch" });
      return refused(plan).map((p) => `${p.reason} ${"from" in p ? p.from : ""}`);
    };
    expect(into("ch3", "ch4")).toEqual([]);
    expect(into("ch4", "ch3")).toEqual([]);
    expect(into("ch2", "ch3")).toEqual(["monoPairOnly ch2:out", "monoPairOnly ch3:out"]);
    expect(into("ch1", "ch2", "ch3")).toEqual(["monoPairOnly ch1:out", "monoPairOnly ch2:out", "monoPairOnly ch3:out"]);
    expect(into("bus.mix1", "ch4")).toEqual(["monoPairOnly bus.mix1:out", "monoPairOnly ch4:out"]);
  });

  it("keeps a slot collision on the warning side, with no refusal to hide behind", () => {
    const plan = emptyPlan("URX44V");
    const [options] = [...INPUT_SLOTS.values()];
    plan.nodeParams["ch1"] = { insertFx: options[0].value };
    plan.nodeParams["ch3"] = { insertFx: options[0].value };
    expect(refused(plan)).toEqual([]);
    expect(planProblems(u44v, plan).map((p) => p.reason)).toEqual(["insertFxSlot"]);
  });
});
