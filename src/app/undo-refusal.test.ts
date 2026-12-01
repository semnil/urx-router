// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { undoRefusal } from "./undo-refusal";
import { getModel } from "../models";
import { defaultPlan } from "../models/initial-state";
import { ref } from "../models/types";
import type { Plan } from "../core/plan";
import { clonePlanState } from "../core/plan-history";
import { t } from "../i18n";

const model = getModel("URX44V");
const MON1 = ref("bus.mon1", "in");
const STREAM = Object.keys(model.requiredSources)[0];
const label = (id: string): string => id.toUpperCase();

/** The plan an entry would leave: a copy of `plan` with `edit` applied. */
const after = (plan: Plan, edit: (p: Plan) => void): Plan => {
  const next = clonePlanState(plan);
  edit(next);
  return next;
};

describe("why an undo or redo entry is held back", () => {
  it("lets an entry apply that leaves a shape the unit holds", () => {
    const plan = defaultPlan("URX44V");
    expect(
      undoRefusal(
        model,
        plan,
        after(plan, () => {}),
        label,
      ),
    ).toBeNull();
  });

  it("names the input an entry would leave with two sources", () => {
    const plan = defaultPlan("URX44V");
    expect(
      plan.connections.filter((c) => c.to === MON1),
      "the premise: MONITOR 1 holds one source",
    ).toHaveLength(1);
    const two = after(plan, (p) => p.connections.push({ from: ref("bus.mix1", "out"), to: MON1, kind: "source" }));
    expect(undoRefusal(model, plan, two, label)).toBe(t().status.undoWireShape("BUS.MON1"));
  });

  it("names STREAMING an entry would leave with no source", () => {
    const plan = defaultPlan("URX44V");
    const none = after(plan, (p) => (p.connections = p.connections.filter((c) => c.to !== STREAM)));
    expect(undoRefusal(model, plan, none, label)).toBe(
      t().status.undoWireShape(label(STREAM.slice(0, STREAM.indexOf(":")))),
    );
  });

  // CH 3 reads jack 3, which carries HI-Z; the jack is named by the channel reading it.
  it("names a channel an entry would leave with +48V and Hi-Z both on, ahead of any wiring", () => {
    const plan = defaultPlan("URX44V");
    const jack = "in.micline_3_4";
    plan.nodeParams[jack] = { ...plan.nodeParams[jack], hiZL: true, phantomL: false };
    const both = after(plan, (p) => {
      p.nodeParams[jack] = { ...p.nodeParams[jack], phantomL: true };
      p.connections.push({ from: ref("bus.mix1", "out"), to: MON1, kind: "source" });
    });
    expect(undoRefusal(model, plan, both, label)).toBe(t().status.undoPhantomHiZ("CH3"));
  });

  // The control link takes an HPF frequency only inside 40 … 120 Hz. A session sends what the
  // plan holds, so an entry that would put a frequency outside that window is one it cannot
  // send; offline the plan keeps it.
  it("holds back, during a session, an entry that would put an HPF frequency outside the link's window", () => {
    const plan = defaultPlan("URX44V");
    const out = after(plan, (p) => {
      p.nodeParams.ch1 = { ...p.nodeParams.ch1, hpfFreq: 250 };
      p.nodeParams.ch2 = { ...p.nodeParams.ch2, hpfFreq: 21.2 };
      p.nodeParams.ch3 = { ...p.nodeParams.ch3, hpfFreq: 118 };
    });
    expect(undoRefusal(model, plan, out, label, true)).toBe(t().status.undoHpfFreq("CH1 (250 Hz), CH2 (21.2 Hz)"));
    expect(undoRefusal(model, plan, out, label, false), "offline").toBeNull();
    expect(undoRefusal(model, plan, out, label), "offline is the default").toBeNull();
  });

  it("lets an entry apply during a session that leaves a frequency outside the window where it was", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpfFreq: 250 };
    // The unit's own knob put it there and the session read it; an entry about something else
    // does not move it.
    const other = after(plan, (p) => (p.nodeParams.ch2 = { ...p.nodeParams.ch2, hpfFreq: 100 }));
    expect(undoRefusal(model, plan, other, label, true)).toBeNull();
    // …and one that moves it to another stop outside the window is held back.
    const moved = after(plan, (p) => (p.nodeParams.ch1 = { ...p.nodeParams.ch1, hpfFreq: 300 }));
    expect(undoRefusal(model, plan, moved, label, true)).toBe(t().status.undoHpfFreq("CH1 (300 Hz)"));
  });

  // A session writes no output whose L and R the plan holds apart (`lanes`), so an entry that would
  // leave one held apart differently from now — an undo putting back lanes a drawn source replaced,
  // or removing one of two — would part the plan and the unit. Offline the plan keeps it.
  describe("an output whose L and R come from different sources", () => {
    const USB_A = ref("out.usbmain_a", "in");
    const MON2 = ref("bus.mon2", "in");
    /** CH 1 on the output's L, MIX 1's R side on its R. */
    const apart = (p: Plan, to: string, kind: "patch" | "source"): void => {
      p.connections = p.connections.filter((c) => c.to !== to);
      p.connections.push(
        { from: ref("ch1", "out"), to, kind, lanes: { L: "M" } },
        { from: ref("bus.mix1", "out"), to, kind, lanes: { R: "R" } },
      );
    };

    it("holds back, during a session, an entry that would put lanes back where one source stands", () => {
      const plan = defaultPlan("URX44V");
      const lanes = after(plan, (p) => apart(p, USB_A, "patch"));
      expect(undoRefusal(model, plan, lanes, label, true)).toBe(t().status.undoSplit("OUT.USBMAIN_A"));
      expect(undoRefusal(model, plan, lanes, label, false), "offline").toBeNull();
      expect(undoRefusal(model, plan, lanes, label), "offline is the default").toBeNull();
    });

    it("holds back an entry that would leave the output held apart another way", () => {
      const plan = after(defaultPlan("URX44V"), (p) => apart(p, USB_A, "patch"));
      const oneLeft = after(
        plan,
        (p) => (p.connections = p.connections.filter((c) => c.from !== ref("ch1", "out") || c.to !== USB_A)),
      );
      expect(undoRefusal(model, plan, oneLeft, label, true)).toBe(t().status.undoSplit("OUT.USBMAIN_A"));
    });

    it("lets an entry apply that leaves the lanes as they are, or puts one source in their place", () => {
      const plan = after(defaultPlan("URX44V"), (p) => apart(p, USB_A, "patch"));
      const other = after(plan, (p) => (p.nodeParams.ch2 = { ...p.nodeParams.ch2, hpfFreq: 100 }));
      expect(undoRefusal(model, plan, other, label, true), "the lanes untouched").toBeNull();
      const one = after(plan, (p) => {
        p.connections = p.connections.filter((c) => c.to !== USB_A);
        p.connections.push({ from: ref("bus.stereo", "out"), to: USB_A, kind: "patch" });
      });
      expect(undoRefusal(model, plan, one, label, true), "one source in order").toBeNull();
    });

    // MONITOR's source is outside a scene, so a session under Scene only writes none of it and an
    // entry there parts nothing that was not already apart.
    it("leaves an output the session's scope does not write to the entry", () => {
      const plan = defaultPlan("URX44V");
      const lanes = after(plan, (p) => apart(p, MON2, "source"));
      expect(undoRefusal(model, plan, lanes, label, true, "all")).toBe(t().status.undoSplit("BUS.MON2"));
      expect(undoRefusal(model, plan, lanes, label, true, "scene")).toBeNull();
    });
  });
});
