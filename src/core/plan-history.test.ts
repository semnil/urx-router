import { describe, expect, it } from "vitest";
import {
  applyPatch,
  clonePlanState,
  diffPlans,
  invertPatch,
  nodeOfNameContest,
  patchContestNames,
  patchTouch,
  PlanHistoryStack,
} from "./plan-history";
import { emptyPlan } from "./plan";
import type { Plan } from "./plan";
import { defaultPlan } from "../models/initial-state";
import { MODEL_IDS } from "../models";

const seed = (): Plan => defaultPlan("URX44V");

/** Diff before -> after, apply the patch to a third copy of `before`, and assert it
 *  reaches `after`; then apply the inverse and assert it is back at `before`. This
 *  is the round-trip every field has to survive. */
function roundTrip(before: Plan, mutate: (p: Plan) => void): void {
  const after = clonePlanState(before);
  mutate(after);
  const patch = diffPlans(before, after);
  expect(patch.length, "the mutation produced no patch").toBeGreaterThan(0);
  const forward = clonePlanState(before);
  applyPatch(forward, patch);
  expect(forward).toStrictEqual(after);
  applyPatch(forward, invertPatch(patch));
  expect(forward).toStrictEqual(clonePlanState(before));
}

// Per-field round-trips live in plan-history.contract.test.ts, which drives one real
// mutation per HISTORY_FIELDS entry. What is here is the cases that table does not
// reach: a wire's params, a wire disappearing, and the set-semantics of `hidden`.
describe("diffPlans / applyPatch round-trip", () => {
  it("reports nothing for an unchanged plan", () => {
    const p = seed();
    expect(diffPlans(p, clonePlanState(p))).toEqual([]);
  });

  it("carries a send level on an existing wire", () => {
    const before = seed();
    const wire = before.connections.find((c) => c.params?.level !== undefined)!;
    roundTrip(before, (p) => {
      const c = p.connections.find((x) => x.from === wire.from && x.to === wire.to)!;
      c.params = { ...c.params, level: -12 };
    });
  });

  it("carries a wire deletion and re-creation", () => {
    const before = seed();
    const wire = before.connections[0];
    roundTrip(before, (p) => {
      p.connections = p.connections.filter((c) => !(c.from === wire.from && c.to === wire.to));
    });
  });

  it("treats a reordered hidden array as unchanged", () => {
    const before = seed();
    before.hidden = ["ch1", "ch2"];
    const after = clonePlanState(before);
    after.hidden = ["ch2", "ch1"];
    expect(diffPlans(before, after)).toEqual([]);
  });
});

describe("absence is a state of its own", () => {
  it("undoes absent -> present by deleting the key again", () => {
    const before = seed();
    delete before.nodeParams.ch1?.hpf;
    const after = clonePlanState(before);
    after.nodeParams.ch1 = { ...after.nodeParams.ch1, hpf: true };
    const patch = diffPlans(before, after);
    const p = clonePlanState(after);
    applyPatch(p, invertPatch(patch));
    expect("hpf" in (p.nodeParams.ch1 ?? {})).toBe(false);
  });

  it("undoes present -> absent by restoring the key", () => {
    const before = seed();
    before.nodeParams.ch1 = { ...before.nodeParams.ch1, hpfFreq: 100 };
    const after = clonePlanState(before);
    delete after.nodeParams.ch1!.hpfFreq;
    const patch = diffPlans(before, after);
    const p = clonePlanState(after);
    applyPatch(p, invertPatch(patch));
    expect(p.nodeParams.ch1!.hpfFreq).toBe(100);
  });

  it("creates a whole nodeParams entry and removes it again", () => {
    const before = emptyPlan("URX44V");
    const after = clonePlanState(before);
    after.nodeParams.ch1 = { hpf: true };
    const patch = diffPlans(before, after);
    const p = clonePlanState(before);
    applyPatch(p, patch);
    expect(p.nodeParams.ch1).toEqual({ hpf: true });
    applyPatch(p, invertPatch(patch));
    // Removed, not left as an empty husk: an empty record changes what a
    // scene-scoped save writes.
    expect("ch1" in p.nodeParams).toBe(false);
  });

  it("removes a whole nodeParams entry and restores it", () => {
    const before = emptyPlan("URX44V");
    before.nodeParams.ch1 = { hpf: true, hpfFreq: 80 };
    const after = clonePlanState(before);
    delete after.nodeParams.ch1;
    const patch = diffPlans(before, after);
    const p = clonePlanState(after);
    applyPatch(p, invertPatch(patch));
    expect(p.nodeParams.ch1).toEqual({ hpf: true, hpfFreq: 80 });
  });

  it("drops a connection's params record when the last key goes absent", () => {
    const before = emptyPlan("URX44V");
    before.connections = [{ from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -6 } }];
    const after = clonePlanState(before);
    delete after.connections[0].params!.level;
    const p = clonePlanState(before);
    applyPatch(p, diffPlans(before, after));
    expect("params" in p.connections[0]).toBe(false);
  });

  it("does not confuse an empty nodeParams husk with an absent entry", () => {
    const a = emptyPlan("URX44V");
    const b = clonePlanState(a);
    b.nodeParams.ch1 = {};
    // A husk carries nothing, so there is nothing to undo — the console creates
    // these on read (plan.nodeParams[id] ??= {}).
    expect(diffPlans(a, b)).toEqual([]);
  });
});

describe("sparse arrays", () => {
  it("keeps eqBands holes across a round-trip", () => {
    const before = emptyPlan("URX44V");
    before.nodeParams.ch1 = {};
    const after = clonePlanState(before);
    const bands = [] as NonNullable<Plan["nodeParams"][string]["eqBands"]>;
    bands[3] = { gain: 4 };
    after.nodeParams.ch1 = { eqBands: bands };
    const patch = diffPlans(before, after);
    const p = clonePlanState(before);
    applyPatch(p, patch);
    const applied = p.nodeParams.ch1!.eqBands!;
    expect(0 in applied).toBe(false);
    expect(applied[3]).toEqual({ gain: 4 });
    expect(applied.length).toBe(4);
    applyPatch(p, invertPatch(patch));
    expect("eqBands" in (p.nodeParams.ch1 ?? {})).toBe(false);
  });

  it("tells a hole apart from an explicit undefined element", () => {
    const before = emptyPlan("URX44V");
    const holes = [] as unknown[];
    holes[1] = { gain: 1 };
    before.nodeParams.ch1 = { eqBands: holes as never };
    const after = clonePlanState(before);
    const explicit = [undefined, { gain: 1 }] as unknown[];
    after.nodeParams.ch1 = { eqBands: explicit as never };
    expect(diffPlans(before, after).length).toBe(1);
  });
});

describe("connections", () => {
  it("keys wires by (from, to) uniquely in every model's factory plan", () => {
    for (const id of MODEL_IDS) {
      const plan = defaultPlan(id);
      const keys = plan.connections.map((c) => `${c.from} -> ${c.to}`);
      expect(new Set(keys).size, `${id} has duplicate wires`).toBe(keys.length);
    }
  });

  it("restores both wires of a paired delete", () => {
    const before = emptyPlan("URX44V");
    before.connections = [
      { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -3 } },
      { from: "ch2:out", to: "bus.mix1:in", kind: "send", params: { level: -3 } },
    ];
    roundTrip(before, (p) => {
      p.connections = [];
    });
  });

  // The delete path used to re-derive (from, to) by splitting the key it had just
  // matched on. That split is correct only while no ref can contain the NUL the key is
  // joined with — which is true, but true because of a refusal implemented two modules
  // away (`planProblems` finds no rule for such a ref, so no document carrying one ever
  // loads). A guard this file cannot see and does not state; when it holds, re-deriving
  // buys nothing, and when it does not, the wire is found and then not removed, leaving
  // the plan and the history silently disagreeing with nothing reported.
  it("removes the wire it matched, not one re-derived from the key", () => {
    const before = emptyPlan("URX44V");
    before.connections = [{ from: "a\u0000b:out", to: "c:in", kind: "send" }];
    const after = clonePlanState(before);
    after.connections = [];
    const forward = clonePlanState(before);
    applyPatch(forward, diffPlans(before, after));
    expect(forward.connections).toEqual([]);
  });

  it("replaces a wire whole when its kind changed", () => {
    const before = emptyPlan("URX44V");
    before.connections = [{ from: "ch1:out", to: "bus.mix1:in", kind: "send" }];
    const after = clonePlanState(before);
    after.connections = [{ from: "ch1:out", to: "bus.mix1:in", kind: "record", params: { tap: "pre" } }];
    const patch = diffPlans(before, after);
    expect(patch.map((e) => e.field)).toEqual(["connections"]);
    const p = clonePlanState(before);
    applyPatch(p, patch);
    expect(p.connections[0]).toEqual(after.connections[0]);
  });

  // The halves a wire feeds belong to the wire's shape, and a read that turns a swap into the
  // ordinary wire changes nothing else about it: the patch has to carry that change, and its
  // inverse has to put the swap back.
  it("replaces a wire whole when the halves it feeds changed, and undoes it", () => {
    const before = emptyPlan("URX44V");
    before.connections = [{ from: "bus.stereo:out", to: "out.main:in", kind: "patch", lanes: { L: "R", R: "L" } }];
    const after = clonePlanState(before);
    delete after.connections[0].lanes;
    expect(diffPlans(before, after).map((e) => e.field)).toEqual(["connections"]);
    roundTrip(before, (p) => {
      delete p.connections[0].lanes;
    });
    roundTrip(before, (p) => {
      p.connections[0].lanes = { L: "L" };
    });
  });

  it("falls back to a whole-array entry when a plan holds duplicate wires", () => {
    const before = emptyPlan("URX44V");
    before.connections = [
      { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -3 } },
      { from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -9 } },
    ];
    const after = clonePlanState(before);
    after.connections[0].params = { level: 0 };
    const patch = diffPlans(before, after);
    expect(patch.map((e) => e.field)).toEqual(["connectionsAll"]);
    const p = clonePlanState(before);
    applyPatch(p, patch);
    expect(p.connections).toEqual(after.connections);
    applyPatch(p, invertPatch(patch));
    expect(p.connections).toEqual(before.connections);
  });

  it("reports a connParams entry whose wire has since been removed", () => {
    const before = emptyPlan("URX44V");
    before.connections = [{ from: "ch1:out", to: "bus.mix1:in", kind: "send", params: { level: -3 } }];
    const after = clonePlanState(before);
    after.connections[0].params = { level: 0 };
    const patch = diffPlans(before, after);
    const p = clonePlanState(before);
    p.connections = [];
    expect(applyPatch(p, patch).length).toBe(1);
  });
});

describe("patchTouch", () => {
  it("names the node a nodeParams entry belongs to", () => {
    const before = seed();
    const after = clonePlanState(before);
    after.nodeParams.ch1 = { ...after.nodeParams.ch1, hpf: true };
    const touch = patchTouch(diffPlans(before, after));
    expect([...touch.fields]).toEqual(["nodeParams"]);
    expect([...touch.nodes]).toEqual(["ch1"]);
  });

  it("names both ends of a wire", () => {
    const before = emptyPlan("URX44V");
    const after = clonePlanState(before);
    after.connections.push({ from: "ch1:out", to: "bus.mix1:in", kind: "send" });
    const touch = patchTouch(diffPlans(before, after));
    expect([...touch.nodes].sort()).toEqual(["bus.mix1", "ch1"]);
  });

  it("names no node for a rate change", () => {
    const before = seed();
    const after = clonePlanState(before);
    after.sampleRate = 96000;
    const touch = patchTouch(diffPlans(before, after));
    expect([...touch.fields]).toEqual(["sampleRate"]);
    expect(touch.nodes.size).toBe(0);
  });
});

describe("clonePlanState", () => {
  it("leaves the transient device provenance out", () => {
    const p = seed();
    p.unreadNodes = new Set(["ch1"]);
    expect("unreadNodes" in clonePlanState(p)).toBe(false);
  });

  it("keeps a field the differ has not been taught", () => {
    const p = seed() as Plan & { futureField?: number };
    p.futureField = 7;
    expect((clonePlanState(p) as Plan & { futureField?: number }).futureField).toBe(7);
  });
});

describe("PlanHistoryStack", () => {
  it("records one entry per commit and undoes it", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    expect(stack.canUndo()).toBe(false);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpf: true };
    expect(stack.record(plan)).not.toBeNull();
    expect(stack.canUndo()).toBe(true);
    applyPatch(plan, stack.takeUndo()!);
    // Back to the factory value the seeded plan carries, not to absent.
    expect(plan.nodeParams.ch1?.hpf).toBe(false);
    expect(stack.canRedo()).toBe(true);
  });

  it("records nothing when the plan did not change, and leaves redo alone", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    stack.record(plan);
    applyPatch(plan, stack.takeUndo()!);
    stack.rebase(plan);
    expect(stack.canRedo()).toBe(true);
    expect(stack.record(plan)).toBeNull();
    expect(stack.canRedo()).toBe(true);
  });

  it("clears redo on a fresh entry", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    stack.record(plan);
    applyPatch(plan, stack.takeUndo()!);
    stack.rebase(plan);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpf: true };
    stack.record(plan);
    expect(stack.canRedo()).toBe(false);
  });

  it("redoes what it undid", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    stack.record(plan);
    applyPatch(plan, stack.takeUndo()!);
    stack.rebase(plan);
    expect(plan.sampleRate).not.toBe(96000);
    applyPatch(plan, stack.takeRedo()!);
    expect(plan.sampleRate).toBe(96000);
  });

  it("walks a run of edits back one at a time", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    const rates = [96000, 48000, 88200];
    for (const rate of rates) {
      plan.sampleRate = rate;
      stack.record(plan);
    }
    for (const expected of [48000, 96000]) {
      applyPatch(plan, stack.takeUndo()!);
      stack.rebase(plan);
      expect(plan.sampleRate).toBe(expected);
    }
  });

  it("drops the oldest entry past the cap", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan, 3);
    for (let i = 0; i < 5; i++) {
      plan.notes.ch1 = `n${i}`;
      stack.record(plan);
    }
    expect(stack.depth().undo).toBe(3);
    for (let i = 0; i < 3; i++) {
      applyPatch(plan, stack.takeUndo()!);
      stack.rebase(plan);
    }
    expect(stack.canUndo()).toBe(false);
    // Only the capped window is reachable, so the oldest state is not.
    expect(plan.notes.ch1).toBe("n1");
  });

  it("peeks without consuming", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    stack.record(plan);
    expect(stack.peekUndo()).not.toBeNull();
    expect(stack.depth()).toEqual({ undo: 1, redo: 0 });
    expect(stack.peekRedo()).toBeNull();
  });

  it("keeps recorded entries across a rebase", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpf: true };
    stack.record(plan);
    // A device readback settled another node; the entry above still undoes ch1.
    plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, hpfFreq: 100 };
    stack.rebase(plan);
    expect(stack.canUndo()).toBe(true);
    applyPatch(plan, stack.takeUndo()!);
    // Back to the factory value the seeded plan carries, not to absent.
    expect(plan.nodeParams.ch1?.hpf).toBe(false);
    // The device's own value is untouched: the inverse only wrote ch1's keys.
    expect(plan.nodeParams.ch3?.hpfFreq).toBe(100);
  });

  it("drops the stacks when the model changed under it", () => {
    const plan = seed();
    const stack = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    stack.record(plan);
    const other = defaultPlan("URX22");
    expect(stack.record(other)).toBeNull();
    expect(stack.canUndo()).toBe(false);
  });
});

// What `absorb` is for: a device read that lands inside a gesture is not a boundary of it,
// so the entry stands and the baseline takes what the read authored. That is enough while
// every read lands INSIDE the gesture — and the park in front of a head write does not. The
// plan edit that triggers its flush is recorded first, so the entry's own before-image still
// carries the value the unit has since corrected, and undoing it sends the app's stale copy
// back to the unit. Which is the one thing the park exists to stop.
describe("PlanHistoryStack.absorb", () => {
  const HPF = "revxHpf";
  const fxOf = (plan: Plan): NonNullable<NonNullable<Plan["nodeParams"][string]>["fxEffect"]> =>
    plan.nodeParams["bus.fx1"]!.fxEffect!;
  const setHpf = (plan: Plan, raw: number): void => {
    const fx = fxOf(plan);
    plan.nodeParams["bus.fx1"] = {
      ...plan.nodeParams["bus.fx1"],
      fxEffect: { ...fx, params: { ...fx.params, [HPF]: raw } },
    };
  };
  const setType = (plan: Plan, type: number): void => {
    plan.nodeParams["bus.fx1"] = { ...plan.nodeParams["bus.fx1"], fxEffect: { ...fxOf(plan), type } };
  };
  /** A read of the unit that found one leaf the plan did not have, applied the way the app
   *  applies one: the patch measures from the plan as it stands, and the plan takes it. */
  const deviceRead = (plan: Plan, read: (p: Plan) => void): ReturnType<typeof diffPlans> => {
    const seen = clonePlanState(plan);
    read(seen);
    const patch = diffPlans(plan, seen);
    applyPatch(plan, patch);
    return patch;
  };

  it("keeps a leaf a device read corrected out of the undo that follows it", () => {
    const plan = seed();
    setHpf(plan, 5);
    const history = new PlanHistoryStack(plan);
    const wasType = fxOf(plan).type;

    setType(plan, 1); // the operator's own edit
    history.record(plan);
    history.absorb(deviceRead(plan, (p) => setHpf(p, 9))); // …and then the park

    applyPatch(plan, history.takeUndo()!);
    expect(fxOf(plan).type, "the gesture's own key, undone").toBe(wasType);
    expect(fxOf(plan).params?.[HPF], "the value the unit was holding, kept").toBe(9);
  });

  it("still undoes a leaf the gesture itself moved", () => {
    const plan = seed();
    setHpf(plan, 5);
    const history = new PlanHistoryStack(plan);

    setHpf(plan, 7); // the operator moved this very leaf
    history.record(plan);
    history.absorb(deviceRead(plan, (p) => setHpf(p, 9)));

    applyPatch(plan, history.takeUndo()!);
    expect(fxOf(plan).params?.[HPF], "the operator's own previous value").toBe(5);
  });

  // What the fold may NOT reach: a value the gesture itself put there. The read measures from
  // the plan as it stands, which is whatever the last gesture left — so its own `before` is
  // equal to that gesture's `after`, and a fold that asks only "does this side hold what the
  // read measured from" takes the operator's own value out of their history.
  const setGain = (plan: Plan, db: number): void => {
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: db };
  };

  it("redoes the value the gesture chose, not the one the device made after it", () => {
    const plan = seed();
    setGain(plan, 5);
    const history = new PlanHistoryStack(plan);

    setGain(plan, 7);
    history.record(plan);
    history.absorb(deviceRead(plan, (p) => setGain(p, 9)));

    applyPatch(plan, history.takeUndo()!);
    expect(plan.nodeParams["in.micline_1_2"]?.gainL, "the value the gesture started from").toBe(5);
    applyPatch(plan, history.takeRedo()!);
    expect(plan.nodeParams["in.micline_1_2"]?.gainL, "and the value it chose").toBe(7);
  });

  it("walks the operator's own values back through consecutive undos", () => {
    const plan = seed();
    setHpf(plan, 5);
    const history = new PlanHistoryStack(plan);
    for (const raw of [7, 8, 7]) {
      setHpf(plan, raw);
      history.record(plan);
    }
    // The unit's own hand, on the value the last gesture left.
    history.absorb(deviceRead(plan, (p) => setHpf(p, 9)));

    const seen = [fxOf(plan).params?.[HPF]];
    for (let i = 0; i < 3; i++) {
      applyPatch(plan, history.takeUndo()!);
      seen.push(fxOf(plan).params?.[HPF]);
    }
    // The 7 in the middle is the same number the read measured from, and it is STILL the
    // second gesture's own starting value — which is why one side of an entry is no evidence
    // that a leaf is the device's.
    expect(seen).toEqual([9, 8, 7, 5]);
  });

  it("leaves a group's own moved leaf to the gesture that moved it", () => {
    const plan = seed();
    setHpf(plan, 5);
    const history = new PlanHistoryStack(plan);

    setHpf(plan, 7); // inside `fxEffect`, so the entry carries the group
    setType(plan, 1); // …and the same gesture moves a sibling, which keeps the group in one entry
    history.record(plan);
    history.absorb(deviceRead(plan, (p) => setHpf(p, 9)));

    applyPatch(plan, history.takeUndo()!);
    expect(fxOf(plan).params?.[HPF], "undone to what the gesture started from").toBe(5);
    applyPatch(plan, history.takeRedo()!);
    expect(fxOf(plan).params?.[HPF], "redone to what the gesture chose").toBe(7);
  });

  it("carries the correction into a redo as well", () => {
    const plan = seed();
    setHpf(plan, 5);
    const history = new PlanHistoryStack(plan);

    setType(plan, 1);
    history.record(plan);
    applyPatch(plan, history.takeUndo()!); // the entry is on the redo stack now
    history.absorb(deviceRead(plan, (p) => setHpf(p, 9)));

    applyPatch(plan, history.takeRedo()!);
    expect(fxOf(plan).type, "the gesture, redone").toBe(1);
    expect(fxOf(plan).params?.[HPF], "and still the unit's own value").toBe(9);
  });
});

// A device read that refuses an edit made while it was in flight (the +48V / HI-Z rule) takes
// the edit's keys back to the unit's values; the history then has to lose the edit too, or an
// undo / redo puts it back.
describe("PlanHistoryStack.retract", () => {
  const setCh3 = (plan: Plan, patch: Record<string, unknown>): void => {
    plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, ...patch };
  };
  /** The read's refusal, applied the way readIntoPlan applies it: plan → unit on these keys. */
  const refuse = (plan: Plan, unit: Record<string, unknown>): ReturnType<typeof diffPlans> => {
    const seen = clonePlanState(plan);
    setCh3(seen, unit);
    const patch = diffPlans(plan, seen);
    applyPatch(plan, patch);
    return patch;
  };

  it("drops the entry that recorded the refused edit, gain and all", () => {
    const plan = seed();
    setCh3(plan, { hiZ: false, gain: 60, clipSafe: false });
    const history = new PlanHistoryStack(plan);
    setCh3(plan, { clipSafe: true });
    history.record(plan);
    setCh3(plan, { hiZ: true, gain: 40 });
    history.record(plan);

    history.retract(refuse(plan, { hiZ: false, gain: 55 }));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    // What is left undoes the edit before it, and nothing re-applies the refused one.
    applyPatch(plan, history.takeUndo()!);
    expect(plan.nodeParams.ch3).toMatchObject({ hiZ: false, gain: 55, clipSafe: false });
    applyPatch(plan, history.takeRedo()!);
    expect(plan.nodeParams.ch3).toMatchObject({ hiZ: false, gain: 55, clipSafe: true });
  });

  it("keeps the other keys the entry carries", () => {
    const plan = seed();
    setCh3(plan, { phantom: false, clipSafe: false });
    const history = new PlanHistoryStack(plan);
    setCh3(plan, { phantom: true, clipSafe: true });
    history.record(plan);

    history.retract(refuse(plan, { phantom: false }));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    applyPatch(plan, history.takeUndo()!);
    expect(plan.nodeParams.ch3).toMatchObject({ phantom: false, clipSafe: false });
  });

  it("leaves an older entry alone when the newest one on the key does not hold the refused value", () => {
    const plan = seed();
    setCh3(plan, { phantom: false });
    const history = new PlanHistoryStack(plan);
    setCh3(plan, { phantom: true });
    history.record(plan);
    setCh3(plan, { phantom: false });
    history.record(plan);
    // A value the newest entry never put there: the refusal names no edit this history holds.
    setCh3(plan, { phantom: true });

    history.retract(refuse(plan, { phantom: false }));
    expect(history.depth()).toEqual({ undo: 2, redo: 0 });
  });

  it("does not record the refusal as an edit of its own", () => {
    const plan = seed();
    setCh3(plan, { phantom: false });
    const history = new PlanHistoryStack(plan);
    setCh3(plan, { phantom: true });
    history.record(plan);

    history.retract(refuse(plan, { phantom: false }));
    expect(history.record(plan)).toBeNull();
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });
  });
});

// A rate written under Follow USB on is taken back by the unit to the computer's. The read that
// finds it takes the rate out of the entry that wrote it, and leaves the rest of that entry.
describe("PlanHistoryStack.takeBackRate", () => {
  /** The read, applied the way a reconcile merges it: the plan's rate becomes the unit's. */
  const unitAt = (plan: Plan, rate: number): ReturnType<typeof diffPlans> => {
    const seen = clonePlanState(plan);
    seen.sampleRate = rate;
    const patch = diffPlans(plan, seen);
    applyPatch(plan, patch);
    return patch;
  };

  it("takes the rate out of the entry that moved it, and keeps the rest of the entry", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    const name = plan.nodeNames.ch1;
    plan.sampleRate = 96000;
    plan.nodeNames = { ...plan.nodeNames, ch1: "vox" };
    history.record(plan);

    history.takeBackRate(unitAt(plan, 48000));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    expect(history.peekUndo()!.map((e) => e.field)).toEqual(["nodeNames"]);
    applyPatch(plan, history.takeUndo()!);
    expect({ rate: plan.sampleRate, name: plan.nodeNames.ch1 }).toEqual({ rate: 48000, name });
    applyPatch(plan, history.takeRedo()!);
    expect({ rate: plan.sampleRate, name: plan.nodeNames.ch1 }).toEqual({ rate: 48000, name: "vox" });
  });

  it("drops an entry that moved nothing but the rate", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.nodeNames = { ...plan.nodeNames, ch1: "vox" };
    history.record(plan);
    plan.sampleRate = 96000;
    history.record(plan);

    history.takeBackRate(unitAt(plan, 48000));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    expect(history.peekUndo()!.map((e) => e.field)).toEqual(["nodeNames"]);
  });

  it("keeps the rate in the entry when the unit moved it to another value", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    history.record(plan);

    history.takeBackRate(unitAt(plan, 44100));
    expect(history.peekUndo()).toEqual([{ field: "sampleRate", before: 96000, after: 48000 }]);
  });

  it("keeps the rate in the entry when the read did not find the plan at the rate the entry left", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    history.record(plan);

    history.takeBackRate(unitAt(plan, 192000));
    history.takeBackRate(unitAt(plan, 48000));
    expect(history.peekUndo()).toEqual([{ field: "sampleRate", before: 96000, after: 48000 }]);
  });

  it("takes the rate out of the newest entry carrying it, past an entry that does not", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    history.record(plan);
    plan.nodeNames = { ...plan.nodeNames, ch1: "vox" };
    history.record(plan);

    history.takeBackRate(unitAt(plan, 48000));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    expect(history.peekUndo()!.map((e) => e.field)).toEqual(["nodeNames"]);
  });

  // The same move made on the redo side: an entry undone, and then the unit moving the rate to
  // where its redo would.
  it("takes the rate out of the redo entry the unit made the move of, and keeps the rest", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    const name = plan.nodeNames.ch1;
    plan.sampleRate = 96000;
    plan.nodeNames = { ...plan.nodeNames, ch1: "vox" };
    history.record(plan);
    applyPatch(plan, history.takeUndo()!);

    history.takeBackRate(unitAt(plan, 96000));
    expect(history.depth()).toEqual({ undo: 0, redo: 1 });
    expect(history.peekRedo()!.map((e) => e.field)).toEqual(["nodeNames"]);
    applyPatch(plan, history.takeRedo()!);
    expect({ rate: plan.sampleRate, name: plan.nodeNames.ch1 }).toEqual({ rate: 96000, name: "vox" });
    applyPatch(plan, history.takeUndo()!);
    expect({ rate: plan.sampleRate, name: plan.nodeNames.ch1 }).toEqual({ rate: 96000, name });
  });

  it("drops a redo entry that moved nothing but the rate", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.nodeNames = { ...plan.nodeNames, ch1: "vox" };
    history.record(plan);
    plan.sampleRate = 96000;
    history.record(plan);
    applyPatch(plan, history.takeUndo()!);

    history.takeBackRate(unitAt(plan, 96000));
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
  });

  it("keeps the rate in the redo entry when the unit moved it to another value", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    history.record(plan);
    applyPatch(plan, history.takeUndo()!);

    history.takeBackRate(unitAt(plan, 44100));
    expect(history.peekRedo()).toEqual([{ field: "sampleRate", before: 48000, after: 96000 }]);
  });

  it("does not record the read as an edit of its own", () => {
    const plan = seed();
    plan.sampleRate = 48000;
    const history = new PlanHistoryStack(plan);
    plan.sampleRate = 96000;
    history.record(plan);

    history.takeBackRate(unitAt(plan, 44100));
    expect(history.record(plan)).toBeNull();
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
  });
});

// The node a name's contest name names, for a caller that tells a rename apart from other keys.
describe("nodeOfNameContest", () => {
  it("names the node of a name's contest name and nothing else", () => {
    expect(
      nodeOfNameContest(
        patchContestNames([
          {
            field: "nodeNames",
            key: "bus.mix1",
            before: { present: true, value: "A" },
            after: { present: true, value: "B" },
          },
        ])[0]!,
      ),
    ).toBe("bus.mix1");
    expect(
      nodeOfNameContest(
        patchContestNames([
          {
            field: "nodeColors",
            key: "ch1",
            before: { present: true, value: "#111" },
            after: { present: true, value: "#222" },
          },
        ])[0]!,
      ),
    ).toBeUndefined();
    expect(nodeOfNameContest("nodeNames")).toBeUndefined();
  });
});
