// The stamp against what the emit actually depends on.
//
// `planToCommandOrigins` names the plan key each command's value came from, recorded as the
// command is built. That recording reads the emit's own order — a value is read immediately
// before the command carrying it is built — which is what keeps the two from drifting the way a
// second spelling kept by hand at each of a hundred-odd command sites would. What it cannot do
// is prove itself: the rule is about when a read belongs to a command, and a rule is not a
// measurement.
//
// So this measures. Every leaf of a factory-filled plan is moved — its node params, each wire's
// params and each node's colour — one at a time and in both directions, and the addresses whose value follows
// it are that leaf's. The stamp has to agree:
// a command stamped with a key must be one that key really moves, and one stamped as the emit's
// own constant must be a command no leaf moves at all. Both directions matter — the first is a
// warning about the wrong strip, the second a write that goes out unmentioned.
//
// It is the expensive reading (one emit per leaf) deliberately: the cheap one ships, and this
// says the cheap one is right.

import { beforeAll, describe, expect, it } from "vitest";
import { addrKey, planToCommandOrigins, planToCommands, cmdAddr } from "./translate";
import { connParamContestKey, nodeColorContestKey, nodeParamContestPath, walkParamLeaves } from "../plan-history";
import { isPlainRecord, type NodeParams, type Plan } from "../plan";
import { getModel } from "../../models";
import { COLOR_OFF, COLOR_PALETTE, COMP_EQ_SSMCS } from "./params";
import { MODEL_IDS } from "../../models";
import { defaultPlan, fillFactoryParams } from "../../models/initial-state";
import type { ModelId } from "../../models/types";

/** The plan a document naming nothing becomes, which is where every key is the fill's.
 *
 *  `ssmcs` selects the OTHER comp/EQ order, which the factory does not: that bank is where the
 *  emit INVERTS a switch (its COMP / EQ send ON as 0), and a plan left at the factory order
 *  emits none of it — so the reading below would never see a transform at all. */
function filled(modelId: ModelId, ssmcs = false): Plan {
  const plan = defaultPlan(modelId);
  plan.nodeParams = {};
  fillFactoryParams(modelId, plan);
  if (!ssmcs) return plan;
  for (const node of getModel(modelId).nodes) {
    const params = plan.nodeParams[node.id];
    if (params?.ssmcs) plan.nodeParams[node.id] = { ...params, compEqType: COMP_EQ_SSMCS };
  }
  return plan;
}

/** One leaf moved off its value: a step either way for a number, the other way for a switch or a
 *  send's PRE / POST tap, and — for `by` 0 — taken out altogether.
 *
 *  All three, because no one of them moves every value. A step does not move an enum whose
 *  neighbouring integers are not on its option list: `insertFx` sits at -1 (No Effect), where
 *  -2 and 0 both resolve back to -1. Taking the value out does move that one, since the emit
 *  skips the block without it. */
function shift(value: unknown, target: string, by: number, path: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v, i) => shift(v, target, by, [...path, String(i)]));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = shift(v, target, by, [...path, key]);
    return out;
  }
  if (path.join(".") !== target) return value;
  if (by === 0) return undefined;
  if (typeof value === "number") return value + by;
  if (typeof value === "boolean") return !value;
  // A send's tap is the one leaf written as a word.
  if (value === "pre" || value === "post") return value === "pre" ? "post" : "pre";
  return value;
}

describe.each(MODEL_IDS.flatMap((id) => [[id, false] as const, [id, true] as const]))(
  "planToCommandOrigins on %s, SSMCS %s",
  (modelId, ssmcs) => {
    let base: ReturnType<typeof planToCommands> = [];
    let origins: ReturnType<typeof planToCommandOrigins> = new Map();
    /** Every address each leaf actually moves, measured rather than declared. */
    const moves = new Map<number, Set<string>>();

    // In a hook rather than in this body, so the run reports the emits as this file's time: vitest times a file by
    // its tests and hooks, not by its collection, and the unit shards are cut by that time
    // (scripts/vitest-sequencer.ts). The timeout is the screen walk's: a hang detector, not a budget.
    beforeAll(() => {
      const model = getModel(modelId);
      const plan = filled(modelId, ssmcs);
      base = planToCommands(model, plan, "all");
      const held = new Map(base.map((c) => [cmdAddr(c), c.vdValue]));

      for (const [nodeId, params] of Object.entries(plan.nodeParams)) {
        const leaves: string[] = [];
        walkParamLeaves(params, (leaf) => leaves.push(leaf));
        for (const leaf of leaves) {
          for (const by of [1, -1, 0]) {
            const nodeParams = { ...plan.nodeParams, [nodeId]: shift(params, leaf, by) as NodeParams };
            const after = new Map(
              planToCommands(model, { ...plan, nodeParams }, "all").map((c) => [cmdAddr(c), c.vdValue]),
            );
            for (const [addr, value] of held) {
              // A different value, or — where the leaf was taken out — an address the emit no
              // longer sends at all. Both are the command following that leaf.
              const moved = after.has(addr) ? after.get(addr) !== value : by === 0;
              if (!moved) continue;
              if (!moves.has(addr)) moves.set(addr, new Set());
              moves.get(addr)!.add(nodeParamContestPath(nodeId, leaf));
            }
          }
        }
      }

      // …and each wire's params, the values a fader, a pan, a send and an assign come off.
      plan.connections.forEach((conn, i) => {
        if (!conn.params) return;
        const leaves: string[] = [];
        walkParamLeaves(conn.params, (leaf) => leaves.push(leaf));
        for (const leaf of leaves) {
          for (const by of [1, -1, 0]) {
            const connections = plan.connections.map((c, j) =>
              j === i ? { ...c, params: shift(c.params, leaf, by) as typeof c.params } : c,
            );
            const after = new Map(
              planToCommands(model, { ...plan, connections }, "all").map((c) => [cmdAddr(c), c.vdValue]),
            );
            for (const [addr, value] of held) {
              const moved = after.has(addr) ? after.get(addr) !== value : by === 0;
              if (!moved) continue;
              if (!moves.has(addr)) moves.set(addr, new Set());
              moves.get(addr)!.add(connParamContestKey(conn.from, conn.to, leaf));
            }
          }
        }
      });

      // …and each node's colour, which the emit writes as a palette index: moved onto another
      // palette entry, onto Off, and taken out.
      for (const [nodeId, color] of Object.entries(plan.nodeColors)) {
        const other = COLOR_PALETTE.map((c) => c.hex).find((hex) => hex !== color)!;
        for (const next of [other, COLOR_OFF, undefined]) {
          const nodeColors = { ...plan.nodeColors };
          if (next === undefined) delete nodeColors[nodeId];
          else nodeColors[nodeId] = next;
          const after = new Map(
            planToCommands(model, { ...plan, nodeColors }, "all").map((c) => [cmdAddr(c), c.vdValue]),
          );
          for (const [addr, value] of held) {
            const moved = after.has(addr) ? after.get(addr) !== value : next === undefined;
            if (!moved) continue;
            if (!moves.has(addr)) moves.set(addr, new Set());
            moves.get(addr)!.add(nodeColorContestKey(nodeId));
          }
        }
      }

      origins = planToCommandOrigins(model, plan, "all");
    }, 300_000);

    it("stamps every command it emits", () => {
      expect(base.length).toBeGreaterThan(100);
      // Absent is the third answer — a command that went through no factory — and nothing here
      // may produce one, or the caller has to treat a whole plan as unvouched.
      expect(base.filter((c) => origins.get(cmdAddr(c)) === undefined)).toEqual([]);
    });

    it("names a key only where that key really moves the command", () => {
      const wrong = base.filter((c) => {
        const stamped = origins.get(cmdAddr(c));
        if (typeof stamped !== "string") return false;
        // An address NO leaf moves is one no key owns, so a name on it is wrong for the same
        // reason a mismatched name is — and reading an absent measurement as "nothing to check"
        // is what let a fader that comes off a connection be named for whichever parameter had
        // last been read carrying a zero.
        return !(moves.get(cmdAddr(c))?.has(stamped) ?? false);
      });
      expect(wrong.map((c) => `${c.node} ${c.name}`)).toEqual([]);
    });

    it("calls a command the emit's own only where no key moves it", () => {
      const missed = base.filter((c) => origins.get(cmdAddr(c)) === null && (moves.get(cmdAddr(c))?.size ?? 0) > 0);
      expect(missed.map((c) => `${c.node} ${c.name}`)).toEqual([]);
    });

    // The input stage is named on its holder: jack 1's A.Gain on the MIC/LINE node's `gainL`,
    // and AUX's D.Gain, sent once at its representative instance, on the source's `dGain`.
    it("names the jack or the source an input-stage command takes its value from", () => {
      const at = (paramId: number, y: number) => origins.get(addrKey(paramId, 0, y));
      const jack = nodeParamContestPath("in.micline_1_2", "gainL");
      const aux = nodeParamContestPath("in.aux", "dGain");
      expect(at(1, 0)).toBe(jack);
      expect(moves.get(addrKey(1, 0, 0))?.has(jack)).toBe(true);
      expect([at(9, 0), at(9, 1)]).toEqual([aux, undefined]);
    });

    // The positive control: both readings above are satisfied by a run that measured nothing, so
    // this states that the two kinds are each a real population on this model.
    it("finds both kinds", () => {
      const stamped = base.map((c) => origins.get(cmdAddr(c)));
      expect(stamped.filter((s) => typeof s === "string").length).toBeGreaterThan(100);
      expect(stamped.filter((s) => s === null).length).toBeGreaterThan(10);
      expect(moves.size).toBeGreaterThan(100);
    });
  },
);
