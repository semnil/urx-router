// @vitest-environment jsdom

// Every id an arming surface can hand to `arm()` is one the catalog binds.
//
// `MidiControl.arm` refuses an id `bindControl` cannot resolve, so drift fails at
// arm time rather than persisting a mapping that is dead on receive. That refusal
// is meant to be unreachable, and `e2e/race/t4b-midi.spec.ts` skips its case for
// exactly that reason — a reason that dates itself, since it holds only while the
// surfaces agree with the catalog.
//
// `src/core/midi/controls.test.ts` holds the catalog's own half: every id it LISTS,
// it binds. That is not this. The surfaces do not read `listControls` — console.ts
// composes ids from the strip it is drawing, and dyn-screen.ts asks the processor's
// `controlId` hook — so an id can reach `arm()` that the catalog never offered.
// This drives both surfaces and binds everything they produce.
//
// Enumeration goes through `.midi-target`, the class `markMidi` puts on a control
// while learn is on. That is the app's own answer to "is this armable", so a control
// added without one is invisible here — and also invisible to the operator, who
// cannot tell it is assignable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../core/meters", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/meters")>();
  return { ...real, subscribeMeters: () => Promise.resolve(() => {}) };
});

import { consoleHost } from "./console.test-util";
import type { ConsoleHost } from "./console.test-util";
import { dynHost } from "./dyn-screen.test-util";
import type { DynHost } from "./dyn-screen.test-util";
import { DynScreen } from "./dyn-screen";
import { DYN_PROCESSORS } from "./dyn-registry";
import type { DynCtx, DynProcessor } from "./dyn-screen";
import { bindControl, controlId } from "../core/midi/controls";
import { COMP_EQ_SSMCS, INSERT_FX_OPTIONS, OUTPUT_INSERT_FX_OPTIONS } from "../core/control/params";
import { defaultPlan } from "../models/initial-state";
import { getModel } from "../models";
import { isStereoChannel } from "../core/control/translate";
import { serialize, setExclusiveConnection } from "../core/plan";
import { setLang, t } from "../i18n";
import { setDisplayedSide } from "../core/stereo-side";
import { tipOf } from "./glyph";
import { READ_AS_ELEMENT } from "./spoken-mark";

/** Learn is on, nothing is armed or mapped: every armable control marks itself. */
const learnHooks = (armed: string[]) => ({
  learnActive: () => true,
  armedId: () => null,
  isMapped: () => false,
  addrOf: () => null,
  arm: (id: string) => void armed.push(id),
});

/** Press every control the surface marked as armable. Returns how many it marked and
 *  the distinct ids they armed — the count separately, because a surface that marks
 *  nothing arms nothing, and the two mean opposite things.
 *
 *  Marking and arming are separate calls at every site (`markMidi` and `armOnActivate`
 *  or the view's own handler), so a control can carry the ring and reach nothing. The
 *  callers below compare the two counts, which is the only way that shows. */
function armEverything(root: HTMLElement, armed: string[]): { marked: number; ids: string[] } {
  const targets = root.querySelectorAll<HTMLElement>(".midi-target");
  for (const el of targets) {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: 100, pointerId: 1 }));
    // A chip arms from its click, a fader from its pointerdown; sending both costs
    // nothing here and keeps this blind to which path a given control uses.
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  }
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
  return { marked: targets.length, ids: [...new Set(armed)] };
}

let ch: ConsoleHost | undefined;
let dh: DynHost | undefined;

beforeEach(() => {
  setLang("en");
  localStorage.clear();
});

afterEach(() => {
  ch?.restore();
  dh?.restore();
  ch = dh = undefined;
  document.body.replaceChildren();
});

describe("arming surfaces against the control catalog", () => {
  it.each(["URX22", "URX44", "URX44V"] as const)("CONSOLE arms only bindable ids on %s", (modelId) => {
    const armed: string[] = [];
    // One mono channel into the morphing bank BEFORE the view is built, so its own chip
    // is among the marked ones. Without it the strip carries no SSMCS chip and this case
    // cannot see whether that chip's id binds — the catalog offers it under the same
    // condition the chip appears under, and the two agreeing has nothing else checking it.
    const plan = defaultPlan(modelId);
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    ch = consoleHost({ modelId, plan, midi: learnHooks(armed) });
    let marked = 0;
    const first = armEverything(ch.host, armed);
    marked += first.marked;

    // The SEND PAN knobs exist only while their popover is open, and the view keeps one
    // open at a time — so each button is opened in turn and its own knobs pressed. They
    // are the case with two independent statements of the same rule (the popover asks
    // `isMixBus && hasSend`, the catalog lists mix1/mix2), which is exactly where a
    // drift shows up as a ring that arms nothing.
    const openers = [...ch.host.querySelectorAll<HTMLElement>(".con-panbtn")];
    expect(openers.length).toBeGreaterThan(0);
    const pop = (): HTMLElement => {
      const el = ch!.host.querySelector<HTMLElement>(".con-spop");
      if (!el) throw new Error(".con-spop is missing — the popover host is built with the view");
      return el;
    };
    for (const btn of openers) {
      // The click TOGGLES, so a popover already open would be closed by it and the pass
      // would contribute nothing while the totals still matched. Each button therefore
      // asserts its own contribution rather than trusting the run's total.
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      const opened = armEverything(pop(), armed);
      expect(opened.marked, "a SEND PAN popover opened with no armable control").toBeGreaterThan(0);
      marked += opened.marked;
    }

    const ids = [...new Set(armed)];
    expect(marked).toBeGreaterThan(0);
    expect(ids.length).toBeGreaterThan(0);
    // Every marked control armed something: marking and arming are separate calls, and
    // a ring on a control that arms nothing is the defect this file exists for.
    expect(ids.length).toBe(marked);
    expect(ids.filter((id) => !bindControl(ch!.model, ch!.plan, id))).toEqual([]);
    // STREAMING's DELAY chip and TIME knob are among them.
    expect(ids).toEqual(
      expect.arrayContaining([controlId("bus.stream", "delayOn"), controlId("bus.stream", "delayTime")]),
    );
  });

  // The strip's input-stage controls follow the channel's source wire, so the same pass is asked
  // of a rewired board: a mono channel on a source, one on no source, one on the other MIC/LINE
  // pair, and a stereo channel on MIC/LINE.
  it.each(["URX22", "URX44", "URX44V"] as const)("CONSOLE arms only bindable ids on %s, rewired", (modelId) => {
    const armed: string[] = [];
    const plan = defaultPlan(modelId);
    const m = getModel(modelId);
    const mono = m.nodes.filter((n) => n.kind === "channel" && !isStereoChannel(n.id)).map((n) => n.id);
    const stereo = m.nodes.filter((n) => isStereoChannel(n.id)).map((n) => n.id);
    setExclusiveConnection(plan, "in.aux:out", `${mono[0]}:in`, "source");
    plan.connections = plan.connections.filter((c) => !(c.to === `${mono.at(-1)}:in` && c.kind === "source"));
    if (m.nodes.some((n) => n.id === "in.micline_3_4") && mono.length > 2)
      setExclusiveConnection(plan, "in.micline_3_4:out", `${mono[1]}:in`, "source");
    setExclusiveConnection(plan, "in.micline_1_2:out", `${stereo[0]}:in`, "source");
    ch = consoleHost({ modelId, plan, midi: learnHooks(armed) });
    const { marked, ids } = armEverything(ch.host, armed);
    expect(ids, "the premise: a source's D.Gain is armable").toContain(`${mono[0]}/gain`);
    expect(ids, "and a channel on no source offers no gain").not.toContain(`${mono.at(-1)}/gain`);
    expect(ids.length).toBe(marked);
    expect(ids.filter((id) => !bindControl(ch!.model, ch!.plan, id))).toEqual([]);
  });

  // A stereo channel's one Ф and its input stage act on the side it shows, under the ids of
  // that side; with R shown, every id it arms still binds.
  it.each(["URX22", "URX44", "URX44V"] as const)("CONSOLE arms the shown side's ids on %s", (modelId) => {
    const armed: string[] = [];
    const plan = defaultPlan(modelId);
    const stereo = getModel(modelId).nodes.find((n) => isStereoChannel(n.id))!.id;
    setExclusiveConnection(plan, "in.micline_1_2:out", `${stereo}:in`, "source");
    ch = consoleHost({ modelId, plan, midi: learnHooks(armed) });
    setDisplayedSide(stereo, "R");
    ch.view.refresh();
    const { marked, ids } = armEverything(ch.host, armed);
    expect(ids).toContain(`${stereo}/phaseR`);
    expect(ids).not.toContain(`${stereo}/phaseL`);
    expect(ids, "the premise: the shown jack's gain is armable").toContain(`${stereo}/gain`);
    expect(ids.length).toBe(marked);
    expect(ids.filter((id) => !bindControl(ch!.model, ch!.plan, id))).toEqual([]);
  });

  // The case above compares two counts, and both of them count only controls that MARKED
  // themselves — so a chip carrying no id at all is absent from each side and the totals
  // still agree. That is the shape the FX strip's EFFECT face had: a toggle the CONSOLE
  // draws, in the row where every other face arms, offering nothing. It has to be named to
  // be seen, which is what this does.
  // The same shape on the other face in that row, and the same reason it has to be named: a
  // chip carrying no id is absent from both sides of the marked-versus-armed comparison, so
  // the counts agree and nothing is red. This one needs a plan HOLDING an effect — with none
  // the strip draws an opener where the face would be, and there is no bypass to switch.
  it("marks and binds the INS FX face by name, and only while an effect is held", () => {
    const armed: string[] = [];
    const plan = defaultPlan("URX44V");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, insertFx: INSERT_FX_OPTIONS[1].value };
    ch = consoleHost({ modelId: "URX44V", plan, midi: learnHooks(armed) });
    const face = ch.strip("ch1").root.querySelector<HTMLElement>(".con-ifxface");
    if (!face) throw new Error(".con-ifxface is missing — the strip draws no INS FX chip");
    expect(face.classList.contains("midi-target"), "the INS FX face offers itself").toBe(true);
    face.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(armed, "and arms exactly one id").toEqual(["ch1/insertFxOn"]);
    expect(bindControl(ch.model, ch.plan, armed[0]), "which the catalog binds").toBeTruthy();

    // The other half: a strip holding NOTHING draws the vacant chip, which opens the popover
    // rather than switching anything, and offers no id at all. Marked here would be a ring on
    // a control that reaches nothing — the defect this file exists for, the other way round.
    ch.restore();
    const empty: string[] = [];
    ch = consoleHost({ modelId: "URX44V", midi: learnHooks(empty) });
    const vacant = ch.strip("ch1").root.querySelector<HTMLElement>(".con-ifxface");
    expect(vacant?.classList.contains("vacant"), "the factory strip holds none").toBe(true);
    expect(vacant?.classList.contains("midi-target"), "so it offers nothing").toBe(false);
    expect(bindControl(ch.model, ch.plan, "ch1/insertFxOn"), "and the catalog has no such id").toBeNull();
  });

  // A +48V chip that HI-Z locks is read-only for a press and still a learn target: the bound
  // controller's ON is refused while the lock holds, so the binding is worth making. A chip the
  // RATE locks is the same: read-only, assignable, and its bound controller refused while the
  // rate holds. The whole-surface pass runs with both on screen, so the marked-versus-armed
  // equality is asked of a strip carrying the locked chips.
  it("keeps a +48V chip HI-Z locks and a rate-locked chip armable, and edits nothing through either", () => {
    // CH 3 reads jack 3, which carries HI-Z.
    const JACK3 = "in.micline_3_4";
    const armed: string[] = [];
    const plan = defaultPlan("URX44V");
    plan.nodeParams[JACK3] = { ...plan.nodeParams[JACK3], phantomL: false, hiZL: true };
    plan.sampleRate = 192000;
    ch = consoleHost({ modelId: "URX44V", plan, midi: learnHooks(armed) });
    const chipOf = (node: string, label: string): HTMLElement => {
      const chip = [...ch!.strip(node).root.querySelectorAll<HTMLElement>(".con-chip")].find(
        (c) => c.textContent === label,
      );
      if (!chip) throw new Error(`${node} draws no "${label}" chip`);
      return chip;
    };

    const phantom = chipOf("ch3", "+48V");
    expect(phantom.getAttribute("aria-disabled"), "the +48V chip is locked").toBe("true");
    expect(phantom.classList.contains("midi-target"), "and still offers itself").toBe(true);
    expect(phantom.tabIndex, "reachable by the keyboard while learning").toBe(0);
    phantom.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(armed, "a press arms its id").toEqual(["ch3/phantom"]);
    phantom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(armed, "and so does Enter").toEqual(["ch3/phantom", "ch3/phantom"]);
    expect(plan.nodeParams[JACK3]?.phantomL, "and edits nothing").toBe(false);
    expect(bindControl(ch.model, ch.plan, armed[0]), "which the catalog binds").toBeTruthy();

    const eq = chipOf("ch_5_6", t().console.eq);
    expect(eq.getAttribute("aria-disabled"), "the stereo EQ chip is rate-locked").toBe("true");
    expect(eq.classList.contains("midi-target"), "and still offers itself").toBe(true);
    armed.length = 0;
    const eqBefore = plan.nodeParams.ch_5_6?.eqOn;
    eq.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(armed, "a press arms its id").toEqual(["ch_5_6/eqOn"]);
    expect(plan.nodeParams.ch_5_6?.eqOn, "and edits nothing").toBe(eqBefore);
    const bound = bindControl(ch.model, ch.plan, "ch_5_6/eqOn");
    expect(bound, "which the catalog binds").toBeTruthy();
    expect(bound!.set(1), "and refuses while the rate holds").toBe(false);

    armed.length = 0;
    const planBefore = serialize(plan);
    const { marked, ids } = armEverything(ch.host, armed);
    expect(ids).toContain("ch3/phantom");
    // Every control the rate takes away offers itself: FX 2's own fader, MUTE, PAN and master ON,
    // its send into a MIX, a channel's send into it, and the stereo channel's EQ.
    for (const id of [
      "bus.fx2/level",
      "bus.fx2/mute",
      "bus.fx2/pan",
      "bus.fx2/chOn",
      "bus.fx2/level@bus.mix1",
      "bus.fx2/mute@bus.mix1",
      "bus.fx2/tap@bus.mix1",
      "ch1/level@bus.fx2",
      "ch1/mute@bus.fx2",
      "ch_5_6/eqOn",
    ])
      expect(ids, id).toContain(id);
    expect(serialize(plan), "and arming them edited nothing").toBe(planBefore);
    expect(ids.length).toBe(marked);
    expect(ids.filter((id) => !bindControl(ch!.model, ch!.plan, id))).toEqual([]);

    // Outside learn mode the locked chip is inert: a press turns nothing on.
    ch.restore();
    const idle = defaultPlan("URX44V");
    idle.nodeParams[JACK3] = { ...idle.nodeParams[JACK3], phantomL: false, hiZL: true };
    ch = consoleHost({ modelId: "URX44V", plan: idle, midi: { ...learnHooks(armed), learnActive: () => false } });
    armed.length = 0;
    const idleChip = chipOf("ch3", "+48V");
    expect(idleChip.tabIndex, "out of the tab order").toBe(-1);
    idleChip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(idle.nodeParams[JACK3]?.phantomL, "a press outside learn mode leaves +48V off").toBe(false);
    expect(armed).toEqual([]);
  });

  // A MIX strip's Pan Link chip is a learn target under either BUS Type: under VARI it is the
  // switch, under FIXED it is read-only and its bound controller is refused while FIXED holds.
  it("arms a MIX's Pan Link chip under VARI and FIXED, and edits nothing through it", () => {
    const armed: string[] = [];
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: 1 };
    ch = consoleHost({ modelId: "URX44V", plan, midi: learnHooks(armed) });
    const planBefore = serialize(plan);
    for (const [bus, locked] of [
      ["bus.mix1", true],
      ["bus.mix2", false],
    ] as const) {
      const chip = ch.strip(bus).root.querySelector<HTMLElement>(`.con-chip[data-ctl="${bus}/panLink"]`);
      expect(chip, `${bus} draws its Pan Link chip`).toBeTruthy();
      expect(chip!.getAttribute("aria-disabled") === "true", `${bus} read-only`).toBe(locked);
      expect(chip!.classList.contains("midi-target"), `${bus} offers itself`).toBe(true);
      armed.length = 0;
      chip!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(armed, "a press arms its id").toEqual([`${bus}/panLink`]);
      const bound = bindControl(ch.model, ch.plan, armed[0]);
      expect(bound, "which the catalog binds").toBeTruthy();
    }
    expect(serialize(plan), "and arming edited nothing").toBe(planBefore);
    expect(bindControl(ch.model, ch.plan, "bus.mix1/panLink")!.set(1), "FIXED refuses the write").toBe(false);
  });

  // The FX strip's EFFECT face is drawn lit and is not a control, so it offers no id. The id
  // a build that drew it as a switch armed has no binding either — a ring here would be a
  // control that reaches nothing.
  it("offers nothing on the FX strip's EFFECT face", () => {
    const armed: string[] = [];
    ch = consoleHost({ modelId: "URX44V", midi: learnHooks(armed) });
    const face = ch.strip("bus.fx1").root.querySelector<HTMLElement>(".con-fxface");
    if (!face) throw new Error(".con-fxface is missing — the FX strip draws no EFFECT chip");
    expect(face.classList.contains("midi-target"), "the EFFECT face offers nothing").toBe(false);
    face.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(armed, "and arms nothing").toEqual([]);
    expect(bindControl(ch.model, ch.plan, "bus.fx1/fx@fx.on"), "and the catalog has no such id").toBeNull();
  });

  // Every registered processor, on the first node it will bind to — so a processor
  // added to dyn-registry.ts is covered the day it is registered rather than when
  // someone remembers to list it here.
  //
  // A processor without a `controlId` hook is the other half of the same rule, and every
  // registered one names ids — so that half is reached by taking the hook off this one
  // rather than by waiting for a registry entry that lacks it. Marked and unarmable is the
  // defect either way round: a control that says "assignable" and then does nothing is
  // worse than one that never offered.
  it.each(Object.keys(DYN_PROCESSORS) as Array<keyof typeof DYN_PROCESSORS>)(
    "the %s tuning screen marks exactly what it can arm",
    (kind) => {
      const armed: string[] = [];
      dh = dynHost({ midi: learnHooks(armed), plotSize: { w: 300, h: 120 } });
      const proc = DYN_PROCESSORS[kind];
      // The host's own model and plan, not a fresh pair: `bind` is asked of one document
      // and the assertion made against another otherwise, and they would drift silently
      // the day a case passes `opts.plan`. (It also stopped ~88 throwaway clones.)
      const { model, plan } = dh;
      // ONE mono channel into the morphing bank, so both banks have somewhere to bind:
      // a default plan carries no SSMCS channel at all, and putting every mono channel
      // into it would leave COMP and the 4-band EQ with nothing.
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
      // The INS FX screen is one registry entry standing for several effect families, and
      // a default plan holds none of them — `bind` answers null everywhere until something
      // is selected, and one open would exercise only whichever family was seeded first.
      // Three different slots, so all three can be held at once.
      if (kind === "insfx") {
        for (const [nodeId, label] of [
          ["ch1", "Clean"],
          ["ch2", "Pitch Fix"],
          ["ch3", "Compander-H"],
        ] as const) {
          plan.nodeParams[nodeId] = {
            ...plan.nodeParams[nodeId],
            insertFx: INSERT_FX_OPTIONS.find((o) => o.label === label)!.value,
          };
        }
      }
      const ctxAt = (nodeId: string): DynCtx => ({ model, plan, nodeId, sel: 0, m: t() });
      const binding = model.nodes.map((n) => n.id).filter((id) => proc.bind(ctxAt(id)) !== null);
      expect(binding.length, `${kind} binds no node of URX44V`).toBeGreaterThan(0);
      // Every node it binds for the two kinds that show a different thing on each; the
      // first for the rest, whose faces do not vary by node.
      //
      // `fx` is the second: its two channels hold different effects out of the factory —
      // FX1 a Rev-X and FX2 a Mono Delay — so opening both is what puts a face carrying a
      // toggle and a select (the delay's Sync and Note) in front of this, beside one that
      // is knobs alone. Opening only the first covered no non-slider row at all. The third
      // family, Rev.R3, is not reachable without seeding a type and adds no control KIND
      // that Rev-X does not already put here: every row of both reverbs is a slider.
      const nodeIds = kind === "insfx" || kind === "fx" ? binding : binding.slice(0, 1);

      /** One face's own verdict. Per face rather than per screen: the counts have to
       *  match on each, and totals let a face that marks nothing hide behind one that
       *  marks twice. */
      const host = dh;
      const checkFace = (p: DynProcessor, where: string): void => {
        armed.length = 0;
        const { marked, ids } = armEverything(host.box, armed);
        if (p.controlId) {
          expect(marked, where).toBeGreaterThan(0);
          expect(ids.length, where).toBeGreaterThan(0);
          // Same equality as the CONSOLE case: a screen that marks five rows and arms one
          // is the defect, and only the counts show it.
          expect(ids.length, where).toBe(marked);
          expect(
            ids.filter((id) => !bindControl(model, plan, id)),
            where,
          ).toEqual([]);
        } else {
          expect(marked, where).toBe(0);
          expect(ids, where).toEqual([]);
        }
      };

      /** One node, every face. A face is a different set of slots — the multi-band
       *  compressor's three band faces carry twelve the first one does not — so opening at
       *  the default `sel` alone leaves those unchecked, which is the same silence this
       *  file exists to break. A bar item may NAME the descriptor it arrives on, and the
       *  screen switches to it, so the verdict is asked of that one rather than of the one
       *  the screen opened with. */
      const checkNode = (p: DynProcessor, nodeId: string, where: string): void => {
        const screen = new DynScreen(host.hooks);
        screen.open(p, nodeId);
        expect(screen.isOpen()).toBe(true);
        checkFace(p, where);
        for (const item of p.bar?.(ctxAt(nodeId))?.items ?? []) {
          host.box.querySelector<HTMLElement>(`#${item.id}`)?.click();
          checkFace(item.face ?? p, `${where} / ${item.label}`);
        }
        screen.close();
      };

      for (const nodeId of nodeIds) checkNode(proc, nodeId, nodeId);

      // The same screen with its hook removed: nothing may offer itself. The face it opens
      // on is the reach of this — a bar item names a REGISTRY face, which the screen swaps
      // in whole, so a copy cannot take the hook off the one behind the bar.
      checkNode({ ...proc, controlId: undefined }, nodeIds[0], `${nodeIds[0]} / no controlId`);
    },
  );
});

// A screen the sample rate has taken away holds every row and keeps each one assignable: learn
// mode arms what it marks, each id binds and refuses a value while the rate holds, and arming
// edits nothing. Outside learn mode every control in a held row is disabled.
describe("a tuning screen the rate has taken", () => {
  it.each([
    ["eq", "ch_5_6", 192000, null],
    ["fx", "bus.fx2", 192000, null],
    ["insfx", "ch1", 88200, "Pitch Fix"],
    ["insfx", "bus.mix1", 192000, "M.B.Comp"],
    ["geq", "bus.stereo", 96000, null],
  ] as const)("the %s screen on %s at %d Hz", (kind, nodeId, rate, effect) => {
    const armed: string[] = [];
    let learning = true;
    dh = dynHost({ midi: { ...learnHooks(armed), learnActive: () => learning }, plotSize: { w: 300, h: 120 } });
    const { model, plan, box } = dh;
    plan.sampleRate = rate;
    if (effect)
      plan.nodeParams[nodeId] = {
        ...plan.nodeParams[nodeId],
        insertFx: [...INSERT_FX_OPTIONS, ...OUTPUT_INSERT_FX_OPTIONS].find((o) => o.label === effect)!.value,
      };
    const screen = new DynScreen(dh.hooks);
    screen.open(DYN_PROCESSORS[kind], nodeId);
    expect(screen.isOpen()).toBe(true);
    const before = serialize(plan);
    // Every row that offers itself is a held one: the rate holds the whole screen, not a part.
    for (const target of box.querySelectorAll<HTMLElement>(".midi-target"))
      expect(target.closest(".prefs-row, .gt-knob, .gt-fader")?.classList.contains("locked"), target.outerHTML).toBe(
        true,
      );
    const { marked, ids } = armEverything(box, armed);
    expect(marked, "rows offer themselves").toBeGreaterThan(0);
    expect(ids.length).toBe(marked);
    for (const id of ids) {
      const bound = bindControl(model, plan, id);
      expect(bound, id).toBeTruthy();
      expect(bound!.set(bound!.get() >= 0.5 ? 0 : 1), `${id} refuses`).toBe(false);
    }
    expect(serialize(plan), "and arming edited nothing").toBe(before);
    learning = false;
    screen.refresh();
    const rows = [...box.querySelectorAll<HTMLElement>(".prefs-row.locked, .gt-knob.locked, .gt-fader.locked")];
    expect(rows.length, "rows are held").toBeGreaterThan(0);
    for (const c of rows.flatMap((r) => [...r.querySelectorAll<HTMLInputElement>("button, select, input")]))
      expect(c.disabled, "a held control takes no edit").toBe(true);
    screen.close();
  });
});

// Every control mapped, learn off: the tooltip each one carries holds the address, whose CH
// a screen reader reads as a word only in the spoken form, so it goes on a hidden zone over
// the control. A zone over an element holding other controls takes the presses meant for
// them — a split ON / OFF switch stopped switching that way — so each zone has to sit on a
// control that holds none, and every mapped control has to keep the address all the same.
describe("a mapped control's tooltip", () => {
  const ADDR = "CH 1 CC 21";
  const SAID = "C H 1 CC 21";
  const mappedHooks = () => ({
    learnActive: () => false,
    armedId: () => null,
    isMapped: () => true,
    addrOf: () => ADDR,
    arm: () => {},
  });
  // A zone whose host holds another control, or is a group of them, takes their presses.
  const coveringZones = (root: HTMLElement): string[] =>
    [...root.querySelectorAll<HTMLElement>(".tip-zone")]
      .map((z) => z.parentElement!)
      .filter((host) => host.querySelector(READ_AS_ELEMENT) !== null || host.matches('[role="group"]'))
      .map((host) => host.dataset.ctl ?? host.className);

  it.each(["URX22", "URX44", "URX44V"] as const)("sits on the control itself on the CONSOLE of %s", (modelId) => {
    ch = consoleHost({ modelId, midi: mappedHooks() });
    expect(ch.host.querySelectorAll(".tip-zone").length, "the premise: mapped controls carry a zone").toBeGreaterThan(
      0,
    );
    expect(coveringZones(ch.host)).toEqual([]);
  });

  it.each(Object.keys(DYN_PROCESSORS) as Array<keyof typeof DYN_PROCESSORS>)(
    "sits on each control of the %s tuning screen, and every control keeps the address",
    (kind) => {
      dh = dynHost({ midi: mappedHooks(), plotSize: { w: 300, h: 120 } });
      const proc = DYN_PROCESSORS[kind];
      const { model, plan } = dh;
      plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
      if (kind === "insfx")
        plan.nodeParams.ch1 = {
          ...plan.nodeParams.ch1,
          insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Clean")!.value,
        };
      const ctxAt = (nodeId: string): DynCtx => ({ model, plan, nodeId, sel: 0, m: t() });
      const nodeId = model.nodes.map((n) => n.id).find((id) => proc.bind(ctxAt(id)) !== null)!;
      const host = dh;
      const face = (where: string): void => {
        expect(coveringZones(host.box), where).toEqual([]);
        const rows = [...host.box.querySelectorAll<HTMLElement>(".midi-mapped-row")];
        expect(rows.length, `${where}: the premise, a mapped row`).toBeGreaterThan(0);
        for (const row of rows) {
          // The control a row's mapping marks, by the shapes dyn-screen.ts arms.
          const control = row.querySelector<HTMLElement>(".ctl, .prefs-toggle, .con-knob, .prefs-switch")!;
          const label = `${where}: ${control.className}`;
          expect(tipOf(control), label).toContain(ADDR);
          const read =
            control.matches(READ_AS_ELEMENT) && !control.matches('[role="group"]')
              ? [control]
              : [...control.querySelectorAll<HTMLElement>(READ_AS_ELEMENT)];
          expect(read.length, label).toBeGreaterThan(0);
          for (const c of read) expect(c.getAttribute("aria-description"), label).toContain(SAID);
        }
      };
      const screen = new DynScreen(host.hooks);
      screen.open(proc, nodeId);
      face(kind);
      for (const item of proc.bar?.(ctxAt(nodeId))?.items ?? []) {
        host.box.querySelector<HTMLElement>(`#${item.id}`)?.click();
        face(`${kind} / ${item.label}`);
      }
      screen.close();
    },
  );
});
