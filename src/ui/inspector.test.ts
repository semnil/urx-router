// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { colorNames, compositionGate, inspectorNodes, renderInspector, syncInspectorCue } from "./inspector";
import type { InspectorActions } from "./inspector";
import { resetSectionCache } from "./inspector-sections";
import type { Selection } from "./graph";
import { getModel, MODEL_IDS } from "../models";
import { defaultPlan } from "../models/initial-state";
import { EQ_TYPE_GEQ, GEQ_LINK_OFF } from "../core/geq";
import { emptyPlan, setExclusiveConnection } from "../core/plan";
import type { Plan } from "../core/plan";
import { resetSettingsCache, updateSettings } from "../core/settings";
import { pinSettingsReset } from "../core/settings-reset.test-util";
import { holdInertOnBlur, resetPointerTracking } from "./dom";
import { insertFxMenu } from "../core/constraints";
import { insertFxControl } from "../core/control/translate";
import {
  BUS_TYPE_FIXED,
  COLOR_OFF,
  COLOR_PALETTE,
  COMP_EQ_SSMCS,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  OUTPUT_INSERT_FX_OPTIONS,
} from "../core/control/params";
import { planToCommands } from "../core/control/translate";
import { fxParams } from "../core/control/fx-effect";
import { insertFxDefaults, insertFxWritableSlots } from "../core/control/insert-fx-effect";
import type { DeviceModel } from "../models/types";
import { setLang, t } from "../i18n";
import { resetDisplayedSides, setDisplayedSide } from "../core/stereo-side";

const DUCKER = "out.ducker1";
const HOST = "ch_5_6"; // the stereo pair out.ducker1 hangs off (models/build.ts)

/** A plan whose CH 5/6 is tapped straight to a USB direct out — what makes its ducker one
 *  the bypass warning card is about, and so one the panel reads for any selection. Two
 *  describes build on it; the second is at the foot of the file. */
const tapped = (): Plan => {
  const plan = defaultPlan("URX44V");
  plan.connections = plan.connections.filter((c) => c.to !== "out.usbmain_b:in");
  plan.connections.push({ from: HOST + ":out", to: "out.usbmain_b:in", kind: "patch" });
  return plan;
};

pinSettingsReset();

// The panel renders one selection, but what it DRAWS is derived from more nodes than that
// selection names — a bus's Pan Link removes the send PAN on every wire into it, an analog
// output reports MONO from a monitor bus, and the ducker-bypass card is plan-wide. A device
// or MIDI change on a node the panel is not "showing" can therefore move what is on screen,
// so the caller that decides whether to repaint has to know the footprint. These pin it.

describe("inspectorNodes", () => {
  const u44v = getModel("URX44V");

  const rendered = (plan: Plan, sel: Selection): string => {
    const el = document.createElement("div");
    renderInspector(el, u44v, plan, sel, actions());
    return el.textContent ?? "";
  };

  it("reports nothing for an empty selection while no ducker is on a direct out", () => {
    expect(inspectorNodes(u44v, emptyPlan("URX44V"), null)).toEqual([]);
    // …and the card's own duckers once one is, because it is drawn with no selection too.
    expect(inspectorNodes(u44v, tapped(), null)).toEqual([DUCKER]);
  });

  it("reports the node itself for a node selection", () => {
    expect(inspectorNodes(u44v, emptyPlan("URX44V"), { type: "node", id: "ch1" })).toEqual(["ch1"]);
  });

  // The footprint's ducker half is not defensive: the two surfaces below are each rendered
  // from a ducker node's params while the selection names neither the ducker nor its host. A
  // caller that filters dirty nodes through this function drops the repaint otherwise, which
  // is what a MIDI-driven Ducker on/off does — it reaches the plan through the direct-follow
  // branch, where nothing else refreshes the panel.
  //
  // They take DIFFERENT plans on purpose. On a tapped plan the wire's own source ducker is
  // already a bypass candidate, so each half covers for the other and dropping either one
  // from the footprint leaves both green.
  it("names the ducker a send's PRE note is read from — with no direct out anywhere", () => {
    const plan = defaultPlan("URX44V"); // no channel is tapped to a USB out, so no card
    const wire = connSel(HOST + ":out", "bus.mix1:in");
    const send = plan.connections.find((c) => c.from === HOST + ":out" && c.to === "bus.mix1:in")!;
    send.params = { ...send.params, tap: "pre" };
    const shows = (): boolean => rendered(plan, wire).includes(t().inspector.duckerPreSend);

    expect(shows()).toBe(false);
    expect(rendered(plan, wire)).not.toContain(t().warning.duckerTitle); // the other half is absent
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    expect(shows()).toBe(true);
    expect(inspectorNodes(u44v, plan, wire)).toContain(DUCKER);
    // …and only for the wire whose source it hangs off. A send from another channel reads
    // its own host's Ducker, which CH 5/6's is not.
    expect(inspectorNodes(u44v, plan, connSel("ch1:out", "bus.mix1:in"))).not.toContain(DUCKER);
  });

  it("names the ducker the plan-wide warning card is read from", () => {
    const plan = tapped();
    const elsewhere = nodeSel("bus.mix1"); // names neither the ducker nor its host
    const warns = (): boolean => rendered(plan, elsewhere).includes(t().warning.duckerTitle);

    expect(warns()).toBe(false);
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    expect(warns()).toBe(true);
    expect(inspectorNodes(u44v, plan, elsewhere)).toContain(DUCKER);
  });

  // The card is preference-gated (Preferences > Warnings); the footprint is deliberately
  // not, and the source comment states that as a decision. Both halves are pinned in one
  // case because they are one decision, and because nothing else in the tree renders the
  // panel with the preference off: a later change that consulted it in inspectorNodes
  // would under-name — a panel left describing the state before the change — and no case
  // would go red. Over-naming, what this pins, costs a rebuild that draws the same thing.
  it("drops the card with the warning preference off, and names its ducker either way", () => {
    // At 192 kHz, so the sample-rate card is up beside this one. The two cards have
    // separate switches, and on a plan carrying only one of them a gate reading both
    // preferences satisfies every assertion here.
    const plan: Plan = { ...tapped(), sampleRate: 192_000 };
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    const elsewhere = nodeSel("bus.mix1"); // names neither the ducker nor its host

    // The preference on (the default) is the positive control: without it the assertions
    // below also pass on a plan that raises no card at all.
    expect(rendered(plan, elsewhere)).toContain(t().warning.duckerTitle);
    expect(inspectorNodes(u44v, plan, elsewhere)).toContain(DUCKER);

    updateSettings({ warnDucker: false });
    expect(rendered(plan, elsewhere)).not.toContain(t().warning.duckerTitle);
    expect(rendered(plan, elsewhere)).toContain(t().warning.title); // the other switch stands
    expect(inspectorNodes(u44v, plan, elsewhere)).toContain(DUCKER);
  });

  // The other half of the same claim, and what keeps the set from being "every ducker":
  // `duckerOn` is a toggle whose default edge binding flips on every CC >= 64, so one knob
  // sweep bound to it applies 64 times. A ducker the panel does not read must not be named,
  // or that sweep repaints the panel at the direct branch's ~20 Hz for a picture that did
  // not move — the cost the monitor case below is narrowed for.
  it("does NOT name a ducker whose state cannot change what is drawn", () => {
    const plan = tapped(); // only out.ducker1's host carries the tap
    const others = u44v.nodes.filter((n) => n.kind === "ducker" && n.id !== DUCKER).map((n) => n.id);
    expect(others.length).toBeGreaterThan(0); // or the assertions below are vacuous
    const selections: Selection[] = [null, nodeSel("ch1"), connSel("ch1:out", "bus.mix1:in")];
    for (const sel of selections) {
      const named = inspectorNodes(u44v, plan, sel);
      expect(others.filter((id) => named.includes(id))).toEqual([]);
    }
    // Turning one of them ON does not change that: it is not on a direct out, and it is not
    // the selected wire's source, so nothing the panel draws reads it.
    plan.nodeParams[others[0]] = { ...plan.nodeParams[others[0]], duckerOn: true };
    expect(inspectorNodes(u44v, plan, nodeSel("ch1"))).not.toContain(others[0]);
  });

  // The same rule applied to the note's own half. Its gate is the WIRE's, not the source
  // channel's, so every other wire out of a ducker-carrying channel must leave that ducker
  // out — a POST send and a STEREO send draw no note whatever the Ducker does.
  it("does NOT name a wire's source ducker where the note cannot be drawn", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    const named = (from: string, to: string): boolean => inspectorNodes(u44v, plan, connSel(from, to)).includes(DUCKER);
    const send = plan.connections.find((c) => c.from === HOST + ":out" && c.to === "bus.mix1:in")!;

    // The wire the note IS drawn under — the positive control, so the negatives below are
    // this gate and not a footprint that names no ducker at all.
    send.params = { ...send.params, tap: "pre" };
    expect(named(HOST + ":out", "bus.mix1:in")).toBe(true);
    // POST on the very same wire: the note is gone, so its ducker is out of the footprint.
    send.params = { ...send.params, tap: "post" };
    expect(named(HOST + ":out", "bus.mix1:in")).toBe(false);
    // The channel's STEREO send carries no tap at all (sendHasTap is false for bus.stereo),
    // and its Rec Point tap to microSD is not a send.
    expect(named(HOST + ":out", "bus.stereo:in")).toBe(false);
    for (const c of plan.connections.filter((w) => w.from === HOST + ":out" && w.to.startsWith("out.sdrec")))
      expect(named(c.from, c.to)).toBe(false);
  });

  // A FIXED bus takes the send after the fader, so a PRE tap into it is not ahead of the
  // Ducker: the note goes, its ducker leaves the footprint, and the panel names the FIXED
  // lock instead of offering the tap. The same wire into the VARI bus it starts on draws
  // the note, which is what makes the absence mean something.
  it("draws no Ducker PRE note on a send into a FIXED bus", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    const wire = connSel(HOST + ":out", "bus.mix1:in");
    const send = plan.connections.find((c) => c.from === HOST + ":out" && c.to === "bus.mix1:in")!;
    send.params = { ...send.params, tap: "pre" };
    expect(rendered(plan, wire)).toContain(t().inspector.duckerPreSend);
    expect(inspectorNodes(u44v, plan, wire)).toContain(DUCKER);

    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED };
    expect(rendered(plan, wire)).not.toContain(t().inspector.duckerPreSend);
    expect(rendered(plan, wire)).toContain(t().inspector.busFixedSend);
    expect(inspectorNodes(u44v, plan, wire)).not.toContain(DUCKER);
  });

  it("names a selected ducker once, not twice", () => {
    // Both halves would offer out.ducker1 here: it is a bypass candidate AND the selection.
    expect(inspectorNodes(u44v, tapped(), nodeSel(DUCKER))).toEqual([DUCKER]);
  });

  // An analog output's MONO row reads a MONITOR bus's switch, so the footprint has to
  // carry a node the panel is not "showing". Without it a MIDI-driven MONO change
  // reaches the plan and the device while the row keeps reporting the old state.
  it("reports the monitor an analog output is patched from, and only that one", () => {
    const patched = (from: string, to: string): Plan => {
      const plan = emptyPlan("URX44V");
      plan.connections.push({ from: `${from}:out`, to: `${to}:in`, kind: "patch" });
      return plan;
    };
    expect(inspectorNodes(u44v, patched("bus.mon1", "out.main"), nodeSel("out.main"))).toEqual([
      "out.main",
      "bus.mon1",
    ]);
    // NOT both monitors. bus.mon1/2 carry three directly-following params, so naming a
    // monitor this output does not read would rebuild the panel at the follow rate on
    // a knob turn that changes nothing it shows.
    expect(inspectorNodes(u44v, patched("bus.mon2", "out.main"), nodeSel("out.main"))).toEqual([
      "out.main",
      "bus.mon2",
    ]);
    // And none at all when the patch carries no MONO switch, or there is no patch.
    expect(inspectorNodes(u44v, patched("bus.stereo", "out.main"), nodeSel("out.main"))).toEqual(["out.main"]);
    expect(inspectorNodes(u44v, emptyPlan("URX44V"), nodeSel("out.main"))).toEqual(["out.main"]);
    // Not every output: a USB output has no MONO row, so it has nothing extra to watch.
    expect(inspectorNodes(u44v, patched("bus.stereo", "out.usbmain_a"), nodeSel("out.usbmain_a"))).toEqual([
      "out.usbmain_a",
    ]);
  });

  it("reports BOTH endpoints for a wire — the destination is why this exists", () => {
    // The destination bus's BUS Type / Pan Link decide which of the send controls the
    // panel draws at all; the source channel's Signal Type decides the pan's label.
    expect(inspectorNodes(u44v, emptyPlan("URX44V"), { type: "conn", from: "ch1:out", to: "bus.mix1:in" })).toEqual([
      "ch1",
      "bus.mix1",
    ]);
  });
});

// The panel rebuilds itself with replaceChildren, which ends an in-flight IME
// composition — so a device-driven reflect arriving while a node name is being typed in
// kana commits the interim characters and restarts composition, ~20 times a second
// through a knob sweep. These pin the bookkeeping that holds the rebuild; whether the
// real webview behaves as described is a WKWebView question neither jsdom nor Chromium
// answers.

describe("compositionGate", () => {
  const host = (): HTMLElement => {
    const el = document.createElement("div");
    el.append(document.createElement("input"));
    document.body.replaceChildren(el);
    return el;
  };
  const fire = (el: HTMLElement, type: string): void => {
    el.querySelector("input")!.dispatchEvent(new Event(type, { bubbles: true }));
  };
  /** The task after this one — where a release the gate defers to its next task has run. */
  const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("lets a rebuild through when nothing is composing", () => {
    let rebuilds = 0;
    const gate = compositionGate(host(), () => rebuilds++);
    expect(gate.held()).toBe(false);
    expect(rebuilds).toBe(0); // the caller rebuilds; the gate does not
  });

  it("holds every rebuild asked for during a composition and runs one when it ends", () => {
    let rebuilds = 0;
    const el = host();
    const gate = compositionGate(el, () => rebuilds++);
    fire(el, "compositionstart");
    expect(gate.held()).toBe(true);
    expect(gate.held()).toBe(true); // a knob sweep asks many times over
    expect(rebuilds).toBe(0);
    fire(el, "compositionend");
    expect(rebuilds).toBe(1); // one rebuild, carrying everything that landed meanwhile
    expect(gate.held()).toBe(false);
  });

  // An open `<select>` picker is the second kind of in-flight input a rebuild destroys,
  // and `replaceChildren` closes it instantly — so while any followed parameter on the
  // node moved (an external MIDI sweep, a device-side knob) the reflect ran at up to
  // 20 Hz and the Rec Point / Signal Type / INS FX dropdowns could not be opened at all.
  it("holds a rebuild while a select inside it has focus, and runs one when it ends", () => {
    let rebuilds = 0;
    const el = document.createElement("div");
    const sel = document.createElement("select");
    sel.append(document.createElement("option"));
    el.append(sel);
    document.body.replaceChildren(el);
    const gate = compositionGate(el, () => rebuilds++);

    expect(gate.held()).toBe(false); // nothing open yet
    sel.focus();
    expect(gate.held()).toBe(true);
    expect(gate.held()).toBe(true);
    expect(rebuilds).toBe(0);

    // A picker dismissal is a change, a blur, or both. This one is both, in the order a
    // dismissal WITHOUT a choice produces; the case below is the other one.
    sel.blur();
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rebuilds).toBe(1);
    expect(gate.held()).toBe(false);
  });

  // …and choosing something is the order that matters, because the select KEEPS focus.
  // The gate reads a picker's "open" off focus, so a flush that re-asks the question on
  // `change` is asking about the picker that just closed: it answers yes and the rebuild
  // waits for whatever the operator does next. Every select that changes which controls
  // the panel shows goes through here — Insert FX, COMP/EQ Type, Signal Type — so the
  // panel kept its old control set after each of them. For Insert FX that is the bypass
  // switch and the tuning-screen launcher, which between them are the whole way in: the
  // effect was chosen, the plan was written, and the panel showed neither.
  //
  // The case above cannot see it. It blurs BEFORE the change, which clears the picker
  // the check would have tripped on, so it passes either way.
  it("runs the held rebuild on a change that leaves the select focused", () => {
    let rebuilds = 0;
    const el = document.createElement("div");
    const sel = document.createElement("select");
    sel.append(document.createElement("option"));
    el.append(sel);
    document.body.replaceChildren(el);
    const gate = compositionGate(el, () => rebuilds++);

    sel.focus();
    expect(gate.held()).toBe(true); // the choice's own write asks for a rebuild
    expect(rebuilds).toBe(0);

    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.activeElement).toBe(sel); // …still focused, as a real dismissal leaves it
    expect(rebuilds).toBe(1);
  });

  // A selection change is the refresh nothing in the panel may outrank: what the gate
  // would hold it for belongs to the node being LEFT. Held, the panel goes on describing
  // that node — which is what a press on another node did while a select in the panel
  // still had focus, since choosing in one leaves focus there.
  //
  // `reset` is what the caller uses to say so, and it clears the flags rather than leaving
  // them: the rebuild removes the composing field, an end event for a field that is gone
  // may never arrive, and a latched `composing` stops the panel updating for the rest of
  // the session (this file's header names that failure).
  it("drops what it was holding when the panel is told to show something else", () => {
    let rebuilds = 0;
    const el = document.createElement("div");
    const sel = document.createElement("select");
    sel.append(document.createElement("option"));
    const text = document.createElement("input");
    el.append(sel, text);
    document.body.replaceChildren(el);
    const gate = compositionGate(el, () => rebuilds++);

    // Both of the flag-held kinds are in flight, and the picker is open on top of them.
    text.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    sel.focus();
    expect(gate.held()).toBe(true);

    gate.reset();
    // Nothing is pending any more, so a later end event cannot fire a stale rebuild…
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rebuilds).toBe(0);
    // …and the composition flag is gone, so the next refresh is not held by a composition
    // whose field the caller's own rebuild removed.
    expect(gate.held()).toBe(true); // the select still has focus — that much is still true
    sel.blur();
    expect(gate.held()).toBe(false);
  });

  // The other half of that trade. `change` says THIS PICKER closed and nothing else, so
  // it may not speak for the third thing the gate holds for: a row held inert under a
  // still-pressed pointer, where a rebuild hands that pointer a live control. Taking the
  // change as a general release would do exactly that.
  it("still holds on a change while a row is held inert", () => {
    let rebuilds = 0;
    const el = document.createElement("div");
    const sel = document.createElement("select");
    sel.append(document.createElement("option"));
    const slider = document.createElement("input");
    slider.type = "range";
    el.append(sel);
    // Outside the panel, so the hold is the only thing holding it: a press on a slider
    // inside it is held as a press as well (the cases further down).
    document.body.replaceChildren(el, slider);
    holdInertOnBlur(slider);
    const gate = compositionGate(el, () => rebuilds++);

    slider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    window.dispatchEvent(new FocusEvent("blur"));
    expect(slider.disabled).toBe(true);
    expect(gate.held()).toBe(true);

    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rebuilds).toBe(0); // the pointer is still down on the slider
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(rebuilds).toBe(1);
  });

  // …and a select somewhere ELSE on the page is not this panel's business.
  it("does not hold for a select outside the host", () => {
    let rebuilds = 0;
    const el = document.createElement("div");
    el.append(document.createElement("input"));
    const outside = document.createElement("select");
    outside.append(document.createElement("option"));
    document.body.replaceChildren(el, outside);
    const gate = compositionGate(el, () => rebuilds++);
    outside.focus();
    expect(gate.held()).toBe(false);
  });

  // The third thing the gate holds for is a slider row held inert while the window is
  // away, and it is the one with no end event of its own: the two above are released by
  // the composition's end, a change or a focusout, and a hold ends on a pointer release
  // the panel never hears about. Without this the panel keeps whatever it was showing when
  // the press began until some later update happens to find the gate free — a MIDI move
  // and a device-side knob both reach the plan and the unit while the panel says otherwise.
  it("runs the held rebuild when the last inert hold ends", () => {
    let rebuilds = 0;
    const el = host();
    const slider = document.createElement("input");
    slider.type = "range";
    document.body.append(slider); // outside the panel: a slider inside it is held as a press too
    holdInertOnBlur(slider);
    const gate = compositionGate(el, () => rebuilds++);

    slider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    window.dispatchEvent(new FocusEvent("blur"));
    expect(slider.disabled).toBe(true);
    expect(gate.held()).toBe(true); // a device- or MIDI-driven value arrived meanwhile
    expect(rebuilds).toBe(0);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(slider.disabled).toBe(false);
    expect(rebuilds).toBe(1);
    expect(gate.held()).toBe(false);
  });

  // …and it releases only its own kind. The other two share a backstop that clears
  // `composing` on any end, since a composition can go away without one; a hold's release
  // is no evidence of that, and taking it as one lands the next rebuild inside a live
  // composition — the thing the gate was built for.
  it("does not read a hold's release as the end of a composition", () => {
    let rebuilds = 0;
    const el = host();
    const slider = document.createElement("input");
    slider.type = "range";
    document.body.append(slider); // outside the panel: a slider inside it is held as a press too
    holdInertOnBlur(slider);
    const gate = compositionGate(el, () => rebuilds++);

    fire(el, "compositionstart");
    slider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    window.dispatchEvent(new FocusEvent("blur"));
    expect(gate.held()).toBe(true);

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(rebuilds).toBe(0);
    expect(gate.held()).toBe(true);

    fire(el, "compositionend");
    expect(rebuilds).toBe(1);
  });

  it("runs nothing on an end that held no rebuild", () => {
    let rebuilds = 0;
    const el = host();
    compositionGate(el, () => rebuilds++);
    fire(el, "compositionstart");
    fire(el, "compositionend");
    expect(rebuilds).toBe(0);
  });

  it("releases on focusout, so a field that goes away cannot wedge the panel", async () => {
    let rebuilds = 0;
    const el = host();
    const gate = compositionGate(el, () => rebuilds++);
    fire(el, "compositionstart");
    expect(gate.held()).toBe(true);
    fire(el, "focusout");
    await nextTask();
    expect(rebuilds).toBe(1);
    expect(gate.held()).toBe(false);
    // And the composition's own end afterwards is not a second rebuild.
    fire(el, "compositionend");
    expect(rebuilds).toBe(1);
  });

  // The release a focus move gives is the one that lands inside a gesture: the focusout
  // fires partway through the Tab, the click or the tap that moves the focus, and a rebuild
  // there replaces the control the gesture is going to — the Tab's focus lands on a removed
  // button, and the click a press produces is dispatched to one. The panel below rebuilds
  // the way the app's does, by replacing its children, so "the control is still there" is
  // something these cases can ask.
  describe("the gesture a release lands in", () => {
    let el: HTMLElement;
    let sel: HTMLSelectElement;
    let button: HTMLButtonElement;
    let rebuilds: number;
    let gate: ReturnType<typeof compositionGate>;
    /** A select holding the focus with a rebuild held behind it — a device follow that
     *  arrived while an Insert FX choice left its select focused. */
    const heldBehindSelect = (): void => {
      sel.focus();
      expect(gate.held()).toBe(true);
    };
    beforeEach(() => {
      el = document.createElement("div");
      sel = document.createElement("select");
      sel.append(document.createElement("option"));
      button = document.createElement("button");
      el.append(sel, button);
      document.body.replaceChildren(el);
      rebuilds = 0;
      gate = compositionGate(el, () => {
        rebuilds++;
        const fresh = button.cloneNode(true) as HTMLButtonElement;
        el.replaceChildren(sel.cloneNode(true), fresh);
      });
    });

    it("runs the rebuild a focus move releases only once the focus has landed", async () => {
      heldBehindSelect();
      button.focus(); // a Tab from the select to the next control
      expect(rebuilds, "not inside the focusout, while the focus is on its way").toBe(0);
      expect(document.activeElement).toBe(button);
      await nextTask();
      expect(rebuilds).toBe(1);
    });

    it("holds every rebuild while a press inside the panel is down, and runs one after its click", async () => {
      heldBehindSelect();
      const landed: boolean[] = [];
      button.addEventListener("click", () => {
        landed.push(button.isConnected);
        expect(gate.held(), "the click's own refresh is held to the end of the click").toBe(true);
      });
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      button.focus(); // a mouse press moves the focus at its start
      await nextTask();
      expect(rebuilds, "the focus move's release, with the press still down").toBe(0);
      expect(gate.held(), "a follow arriving mid-press").toBe(true);

      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(rebuilds).toBe(0);
      button.click();
      expect(landed, "the click reached the button the press began on").toEqual([true]);
      expect(rebuilds, "one rebuild, run as the click leaves the panel").toBe(1);
      await nextTask();
      expect(rebuilds).toBe(1);
    });

    // A tap delivers its click after the touch is already released, and moves the focus in
    // the same task as that click.
    it("lets a tap's click land when the focus move comes after the release", async () => {
      heldBehindSelect();
      let reached = false;
      button.addEventListener("click", () => (reached = button.isConnected));
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2 }));
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
      await nextTask();
      button.focus();
      button.click();
      expect(reached).toBe(true);
      await nextTask();
      expect(rebuilds).toBe(1);
    });

    it("releases a press that produces no click here in the task after the release", async () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      expect(gate.held()).toBe(true);
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(rebuilds).toBe(0);
      await nextTask();
      expect(rebuilds).toBe(1);
      expect(gate.held()).toBe(false);
    });

    // A pointer the app saw pressed and never saw released — a synthetic pointerdown, or a
    // release another window took — is still down by any count of pointers. The panel's own
    // press must not wait for it: held on that count, the panel stops updating for as long
    // as the window keeps its focus.
    it("releases a press on its own release while another pointer was never released", async () => {
      heldBehindSelect();
      const outside = document.createElement("div");
      document.body.append(outside);
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7 }));
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      button.focus();
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      await nextTask();
      expect(rebuilds).toBe(1);
    });

    it("releases a press whose release never arrived when the window comes back", () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      expect(gate.held()).toBe(true);
      window.dispatchEvent(new FocusEvent("focus"));
      expect(rebuilds).toBe(1);
      expect(gate.held()).toBe(false);
    });

    // The native context menu takes the release of the press that opened it, so the page
    // hears the press and then a mouse moving with no button held. That move releases the
    // hold; a move with the button held does not.
    it("releases a press at a mouse move with no button held", () => {
      const mouse = (type: string, init: PointerEventInit): PointerEvent =>
        new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", ...init });
      button.dispatchEvent(mouse("pointerdown", { button: 2, buttons: 2 }));
      window.dispatchEvent(mouse("pointermove", { buttons: 2 }));
      expect(gate.held(), "a move with the button held").toBe(true);
      expect(rebuilds).toBe(0);
      window.dispatchEvent(mouse("pointermove", { buttons: 0 }));
      expect(rebuilds).toBe(1);
      expect(gate.held()).toBe(false);
    });

    // Each press ends at its own pointer's release. A mouse used elsewhere while a finger
    // holds a control here — moved with no button held, or clicked — is not that finger
    // lifting, and a rebuild then would replace the control under the finger.
    describe("a finger's press while the mouse is used", () => {
      const finger = (type: string): PointerEvent =>
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 2,
          pointerType: "touch",
          buttons: type === "pointerup" ? 0 : 1,
        });
      const mouse = (type: string, buttons: number): PointerEvent =>
        new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", buttons });

      it("stays held across a mouse move with no button held", async () => {
        button.dispatchEvent(finger("pointerdown"));
        expect(gate.held()).toBe(true);
        window.dispatchEvent(mouse("pointermove", 0));
        await nextTask();
        expect(rebuilds).toBe(0);
        button.dispatchEvent(finger("pointerup"));
        await nextTask();
        expect(rebuilds).toBe(1);
      });

      it("stays held across a mouse click outside the panel", async () => {
        button.dispatchEvent(finger("pointerdown"));
        expect(gate.held()).toBe(true);
        const outside = document.createElement("button");
        document.body.append(outside);
        outside.dispatchEvent(mouse("pointerdown", 1));
        outside.dispatchEvent(mouse("pointerup", 0));
        outside.click();
        await nextTask();
        expect(rebuilds).toBe(0);
        button.dispatchEvent(finger("pointerup"));
        await nextTask();
        expect(rebuilds).toBe(1);
      });

      it("stays held across a mouse click on another control in the panel", async () => {
        const other = document.createElement("button");
        el.append(other);
        button.dispatchEvent(finger("pointerdown"));
        expect(gate.held()).toBe(true);
        other.dispatchEvent(mouse("pointerdown", 1));
        other.dispatchEvent(mouse("pointerup", 0));
        other.click();
        await nextTask();
        expect(rebuilds).toBe(0);
        button.dispatchEvent(finger("pointerup"));
        button.click();
        expect(rebuilds).toBe(1);
      });
    });

    // A press on a select opens its picker, which focus already holds the panel for, and
    // the picker's change has to release it even when the press's own release never
    // reaches the page.
    it("leaves a press on a select to the picker's own hold", () => {
      sel.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      sel.focus();
      expect(gate.held()).toBe(true);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      expect(rebuilds).toBe(1);
    });

    it("does not hold for a press outside the panel", () => {
      const outside = document.createElement("button");
      document.body.append(outside);
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      expect(gate.held()).toBe(false);
    });
  });
});

// The panel itself. It needs no module mocks: platform resolves its IPC lazily per
// call, storage is localStorage inside try/catch, and there is no canvas, observer
// or timer anywhere in the file.

const nodeSel = (id: string): Selection => ({ type: "node", id });
const connSel = (from: string, to: string): Selection => ({ type: "conn", from, to });

const actions = (): InspectorActions => ({
  onDeleteConnection: vi.fn(),
  onUpdateParams: vi.fn(),
  onUpdateNodeParams: vi.fn(),
  onRenameNode: vi.fn(),
  onRecolorNode: vi.fn(),
  onOpenRecent: vi.fn(),
  onHideNode: vi.fn(),
  onOpenDynScreen: vi.fn(),
  onClose: vi.fn(),
  connectOrigins: vi.fn(() => []),
  onConnect: vi.fn(),
  wireDrawn: vi.fn(() => true),
  onSelectConnection: vi.fn(),
  onSwitchSide: vi.fn(),
  cueOf: vi.fn(() => null),
  onSetCue: vi.fn(),
  cueMode: vi.fn(() => ({ mode: "mix" as const, enabled: false })),
  onSetCueMode: vi.fn(),
  onSetBusType: vi.fn(),
  onSetFxEffectType: vi.fn(),
});

let panel: HTMLElement;
let act: InspectorActions;

/** The row order the panel put on screen — the highest-value assertion here, since
 *  every device screen's order is a claim the source comments make in prose. */
const rowLabels = (host: HTMLElement = panel): string[] =>
  [...host.querySelectorAll<HTMLElement>(".param")].map((r) => r.dataset.paramLabel ?? "");

/** The Insert FX section body's bypass toggle, if the panel offered one. It is the
 *  section's own on-state toggle now, so it carries no label to look it up by — the
 *  header is its name, as on GATE / COMP / EQ. */
const insertFxBypass = (): HTMLElement | null =>
  sectionByTitle(t().inspector.insertFx)?.querySelector<HTMLElement>(".sec-body .toggle") ?? null;

const sectionByTitle = (title: string): HTMLDetailsElement | undefined =>
  [...panel.querySelectorAll<HTMLDetailsElement>("details.insp-section")].find(
    (d) => d.querySelector(".sec-title")?.textContent === title,
  );

/** Drive every control the panel rendered. One coverage pass, deliberately broad:
 *  the claims worth stating live in the named tests below it. */
function driveEverything(host: HTMLElement): void {
  for (const b of host.querySelectorAll("button")) b.click();
  for (const i of host.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    for (const v of [i.max, i.min]) {
      i.value = v;
      i.dispatchEvent(new Event("input", { bubbles: true }));
    }
    i.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
  }
  for (const i of host.querySelectorAll<HTMLInputElement>('input[type="text"]')) {
    i.value = "renamed";
    i.dispatchEvent(new Event("input", { bubbles: true }));
  }
  for (const s of host.querySelectorAll("select")) {
    for (const o of [...s.options]) {
      s.value = o.value;
      s.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  for (const d of host.querySelectorAll<HTMLDetailsElement>("details.insp-section")) {
    d.open = !d.open;
    d.dispatchEvent(new Event("toggle"));
  }
}

beforeEach(() => {
  localStorage.clear();
  resetSettingsCache();
  // The gate subscribes to the app-wide hold bookkeeping, which is module state on a
  // window that outlives the file: without this, every gate an earlier case built is
  // still listening and runs its own rebuild when a later case releases a hold.
  resetPointerTracking();
  resetSectionCache();
  setLang("en");
  panel = document.createElement("div");
  document.body.replaceChildren(panel);
  act = actions();
});

describe("renderInspector — empty selection", () => {
  it("prints the hint and the wire legend instead of rows", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), null, act);
    expect(panel.textContent).toContain(t().inspector.hint);
    expect(rowLabels()).toEqual([]);
  });

  // The legend's send row names the only sources an on/off send leaves from, and its Rec Point
  // row says the tap is a channel's: every other recording leaves the right edge of a node in the
  // bus column (a bus, or a MONITOR).
  it("names in the legend every source an on/off send leaves from, and every recording a tap does not carry", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), null, act);
    expect(panel.textContent).toContain(t().inspector.legend.send);
    expect(panel.textContent).toContain(t().inspector.legend.recPoint);
    for (const id of MODEL_IDS) {
      const model = getModel(id);
      const columnOf = (r: string) => model.nodes.find((n) => n.id === r.slice(0, r.indexOf(":")))?.column;
      const switches = model.rules.filter((r) => r.kind === "sendSwitch");
      expect(switches.length, `${id}: the premise, on/off sends exist`).toBeGreaterThan(0);
      for (const r of switches) {
        const from = r.from.slice(0, r.from.indexOf(":"));
        const toSt = (from === "bus.mix1" || from === "bus.mix2") && r.to === "bus.stereo:in";
        expect(toSt || from === "bus.osc", `${id}: ${r.from} -> ${r.to}`).toBe(true);
      }
      for (const r of model.rules.filter((r) => r.kind === "record"))
        expect(["channel", "bus"], `${id}: ${r.from}`).toContain(columnOf(r.from));
    }
  });

  it("lists recent plans and opens the one that was clicked", () => {
    const recent = [
      { path: "/a/one.json", name: "one", modelId: "URX44V" as const },
      { path: "/b/two.json", name: "two", modelId: "URX22" as const },
    ];
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), null, act, recent);
    const rows = [...panel.querySelectorAll<HTMLButtonElement>("button.recent-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".recent-name")!.textContent).toBe("one");
    expect(rows[1].querySelector(".recent-model")!.textContent).toContain("URX22");
    rows[1].click();
    expect(act.onOpenRecent).toHaveBeenCalledWith("/b/two.json");
  });

  it("replaces the previous render rather than appending to it", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const first = rowLabels().length;
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    expect(rowLabels()).toHaveLength(first);
  });
});

// A channel's INPUT rows are the jack or source it reads: the jack's +48V, A.Gain, HI-Z where
// that jack has it, and Clip Safe; a source's one D.Gain; none on no source. They write there.
describe("renderInspector — the input stage a channel reads", () => {
  const m = getModel("URX44V");
  const inputRows = (): string[] => {
    const sec = sectionByTitle(t().inspector.inputSection)!;
    return [...sec.querySelectorAll<HTMLElement>(".param")].map((r) => r.dataset.paramLabel ?? "");
  };
  const rowValue = (label: string): string =>
    [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === label)
      ?.querySelector(".param-val")?.textContent ?? "";
  const wired = (wires: Array<[string, string]>, drop: string[] = []): Plan => {
    const plan = defaultPlan("URX44V");
    for (const [from, to] of wires) setExclusiveConnection(plan, `${from}:out`, `${to}:in`, "source");
    plan.connections = plan.connections.filter((c) => !(drop.includes(c.to) && c.kind === "source"));
    return plan;
  };

  it("draws no input-stage row for a channel on no source, Ф first", () => {
    renderInspector(panel, m, wired([], ["ch1:in"]), nodeSel("ch1"), act);
    const rows = inputRows();
    expect(rows[0]).toBe(t().inspector.phase);
    for (const label of [t().inspector.phantom, t().inspector.gainAnalog, t().inspector.clipSafe, t().inspector.hiZ])
      expect(rows).not.toContain(label);
  });

  it.each([
    ["in.usbmain_a", "-14"],
    ["in.aux", "0"],
  ])("draws one D.Gain row for a mono channel on %s, at the source's factory value", (source, shown) => {
    const plan = wired([[source, "ch1"]]);
    delete plan.nodeParams[source]!.dGain;
    renderInspector(panel, m, plan, nodeSel("ch1"), act);
    const rows = inputRows();
    expect(rows.filter((r) => r === t().inspector.gainDigital)).toHaveLength(1);
    expect(rows).not.toContain(t().inspector.phantom);
    expect(rowValue(t().inspector.gainDigital)).toContain(shown);
  });

  it("draws HI-Z by the jack: CH 1 on jack 3 has it, CH 3 on jack 1 does not", () => {
    renderInspector(panel, m, wired([["in.micline_3_4", "ch1"]]), nodeSel("ch1"), act);
    expect(inputRows()).toContain(t().inspector.hiZ);
    renderInspector(panel, m, wired([["in.micline_1_2", "ch3"]]), nodeSel("ch3"), act);
    expect(inputRows()).not.toContain(t().inspector.hiZ);
    expect(inputRows(), "the positive control: CH 3 still has the jack's +48V").toContain(t().inspector.phantom);
  });

  it("draws no INPUT section on an input node", () => {
    for (const id of ["in.micline_1_2", "in.aux"]) {
      renderInspector(panel, m, defaultPlan("URX44V"), nodeSel(id), act);
      expect(sectionByTitle(t().inspector.inputSection), id).toBeUndefined();
    }
  });

  // A device read that could not read the jack a channel reads leaves the row showing the
  // plan's value, so the channel's INPUT section says so; a channel on a jack that was read
  // says nothing.
  it("marks the INPUT section of a channel whose jack the read could not read", () => {
    const plan = defaultPlan("URX44V");
    plan.unreadNodes = new Set(["in.micline_1_2"]);
    renderInspector(panel, m, plan, nodeSel("ch1"), act);
    expect(sectionByTitle(t().inspector.inputSection)!.textContent).toContain(t().inspector.notReadFromDevice);
    renderInspector(panel, m, plan, nodeSel("ch3"), act);
    expect(sectionByTitle(t().inspector.inputSection)!.textContent).not.toContain(t().inspector.notReadFromDevice);
  });

  // The channels that read the same jack or source are named under the panel; a channel reading
  // it alone says nothing.
  describe("the share line", () => {
    afterEach(() => resetDisplayedSides());
    const hints = (): string[] => [...panel.querySelectorAll<HTMLElement>("p.hint")].map((p) => p.textContent ?? "");
    const shareOf = (): string[] => hints().filter((h) => h.startsWith("Shared with"));

    it("names the other channels on the jack, the stereo one by its side, after the last section", () => {
      const plan = wired([
        ["in.micline_1_2", "ch3"],
        ["in.micline_1_2", "ch_5_6"],
      ]);
      renderInspector(panel, m, plan, nodeSel("ch1"), act);
      expect(shareOf()).toEqual([t().inspector.shareJack("CH 3 and CH 5 (L)", "MIC/LINE 1")]);
      const line = [...panel.querySelectorAll<HTMLElement>("p.hint")].find((p) => p.textContent === shareOf()[0])!;
      const sections = [...panel.querySelectorAll("details.insp-section")];
      expect(
        sections.at(-1)!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
        "under the last section",
      ).toBeTruthy();
      renderInspector(panel, m, plan, nodeSel("ch_5_6"), act);
      expect(shareOf()).toEqual([t().inspector.shareJack("CH 1 and CH 3", "MIC/LINE 1")]);
      setDisplayedSide("ch_5_6", "R");
      renderInspector(panel, m, plan, nodeSel("ch_5_6"), act);
      expect(shareOf(), "R reads jack 2, which CH 2 reads").toEqual([t().inspector.shareJack("CH 2", "MIC/LINE 2")]);
    });

    it("names a source's other readers, and says nothing for a channel reading it alone", () => {
      const plan = wired([
        ["in.aux", "ch3"],
        ["in.micline_3_4", "ch1"],
        ["in.micline_3_4", "ch2"],
      ]);
      renderInspector(panel, m, plan, nodeSel("ch3"), act);
      expect(shareOf()).toEqual([t().inspector.shareSource("CH 5/6", "AUX IN")]);
      renderInspector(panel, m, plan, nodeSel("ch1"), act);
      expect(shareOf(), "CH 1 alone on jack 3").toEqual([]);
    });
  });

  describe("a stereo channel's displayed side", () => {
    afterEach(() => resetDisplayedSides());
    const sideButtons = (): HTMLButtonElement[] => [
      ...panel.querySelectorAll<HTMLButtonElement>(".side-switch button"),
    ];

    it.each([["in.micline_1_2"], ["in.usbmain_a"], [null]])(
      "opens INPUT on a stereo channel on %s, and on no mono channel",
      (source) => {
        const plan = source ? wired([[source, "ch_5_6"]]) : wired([], ["ch_5_6:in"]);
        renderInspector(panel, m, plan, nodeSel("ch_5_6"), act);
        const bar = panel.querySelector<HTMLElement>(".side-switch")!;
        expect(bar.getAttribute("aria-label")).toBe(t().inspector.sideGroup);
        expect(bar.parentElement, "the switch opens the INPUT section").toBe(
          sectionByTitle(t().inspector.inputSection)!.querySelector(".sec-body"),
        );
        expect(bar.parentElement!.firstElementChild).toBe(bar);
        expect(sideButtons().map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
          ["CH 5 (L)", "true"],
          ["CH 6 (R)", "false"],
        ]);
        renderInspector(panel, m, plan, nodeSel("ch1"), act);
        expect(panel.querySelector(".side-switch")).toBeNull();
      },
    );

    it("shows the R jack and inverts R once R is shown, and asks for the side a press names", () => {
      const plan = wired([["in.micline_1_2", "ch_5_6"]]);
      plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: 30, gainR: 12 };
      renderInspector(panel, m, plan, nodeSel("ch_5_6"), act);
      expect(rowValue(t().inspector.gainAnalog)).toContain("30");
      sideButtons()[1].click();
      expect(act.onSwitchSide).toHaveBeenCalledWith("ch_5_6", "R");
      setDisplayedSide("ch_5_6", "R");
      renderInspector(panel, m, plan, nodeSel("ch_5_6"), act);
      expect(sideButtons().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
      expect(rowValue(t().inspector.gainAnalog)).toContain("12");
      expect(inputRows().filter((r) => r === t().inspector.phase)).toHaveLength(1);
      const phase = [...panel.querySelectorAll<HTMLElement>(".param")].find(
        (r) => r.dataset.paramLabel === t().inspector.phase,
      )!;
      phase.querySelector<HTMLButtonElement>("button")!.click();
      expect(act.onUpdateNodeParams).toHaveBeenCalledWith("ch_5_6", { phaseR: true });
    });
  });
});

// A raw outside a descriptor's window reaches the plan two ways and BOTH want the stored
// value on screen. A device read stores what the unit holds (readback.ts reads each slot
// verbatim), and the unit can hold a raw this window excludes because an earlier build of
// this app could write one — the unit's own encoder stops at the window, but the wire does
// not. A plan saved by that build carries the same thing. Showing the window's bound instead
// names a value the unit is not at, which is the reading the panel is being looked at for.
//
// What the NEXT WRITE would send is a different question, and one readout cannot answer
// both: the emit path bounds the value, which architecture.md's "Aborting on failure" keeps
// as a standing exception. These two cases hold the panel to the first question.
describe("renderInspector — a stored value outside its control's range", () => {
  const fxPlanWith = (params: Record<string, number>): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params } };
    return plan;
  };
  const rowValue = (label: string): string => {
    const row = [...panel.querySelectorAll<HTMLElement>(".param")].find((r) => r.dataset.paramLabel === label);
    return row?.querySelector(".param-val")?.textContent ?? "";
  };
  const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;

  it("sends the bound for a stored value the window no longer admits", () => {
    // raw 20 is below the window and IS a state a unit can be in: v1.11.0 shipped this
    // slider starting at 0, so its Live sync could put one there.
    const plan = fxPlanWith({ delayLpf: 20 });
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.fx2"), act);
    // The write path sends the BOUND, while the surface that draws the value shows what the
    // unit holds. Both are true; this half is the writer's, and the display half is asked of
    // the FX tuning screen, which is where the effect's parameters are drawn
    // (`fx-effect-screen.test.ts`).
    expect(planToCommands(getModel("URX44V"), plan).find((c) => c.paramId === 685 && c.y === 10)?.vdValue).toBe(
      lpf.rawMin,
    );
  });

  // The same rule on a row the Inspector draws itself: the A.Gain slider runs -8..+70 and the
  // write bounds the jack's value to the same window, while the row prints what the plan holds.
  it("prints a jack's A.Gain below its window as held, while the write sends the bound", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: -20 };
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("ch1"), act);
    expect(rowValue(t().inspector.gainAnalog)).toContain("-20");
    const sent = planToCommands(getModel("URX44V"), plan).find((c) => c.name === "HA_GAIN" && c.y === 0);
    expect(sent?.vdValue).toBe(-800);
  });
});

// The STREAMING Delay Time steps 0.02 ms, the unit's own pressed-knob step. A value off the
// 0.02 ms grid — an odd centi-ms, which an earlier build's 0.01 ms slider could write — prints
// as the value held, goes out as held, and a key or a notch moves it by exactly 0.02 ms, as the
// unit's knob does (3.41 -> 3.43 -> 3.41 on a URX44V). Where the thumb rests is the engine's (a
// range rounds a value off its step to the nearer valid one, halfway up), which jsdom does not
// do, so that half is asked in e2e/streamingdelay.spec.ts.
describe("renderInspector — the STREAMING Delay Time", () => {
  const slider = (): HTMLInputElement =>
    [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === t().inspector.delayTime)!
      .querySelector<HTMLInputElement>('input[type="range"]')!;
  const withTime = (time: number): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.stream"] = { ...plan.nodeParams["bus.stream"], delay: { on: true, time } };
    return plan;
  };

  it("steps the unit's 0.02 ms grid across 1.00 to 1000.00 ms", () => {
    renderInspector(panel, getModel("URX44V"), withTime(45.86), nodeSel("bus.stream"), act);
    expect([slider().min, slider().max, slider().step]).toEqual(["1", "1000", "0.02"]);
    slider().dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
    const [, patch] = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)!;
    expect(patch.delay?.time).toBe(45.88);
  });

  it("prints an off-grid value as held, and sends it as held until the row moves", () => {
    const plan = withTime(45.87);
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.stream"), act);
    const row = slider().closest<HTMLElement>(".param")!;
    expect(row.querySelector(".param-val")?.textContent).toBe("45.87 ms");
    expect(slider().getAttribute("aria-valuetext")).toBe("45.87 ms");
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
    expect(planToCommands(getModel("URX44V"), plan).find((c) => c.paramId === 708)?.vdValue).toBe(4587);
  });

  // The unit holds the time in 0.01 ms; a document can carry a finer one, which the write rounds
  // and the plan would otherwise go on holding. An edit here leaves the plan on the unit's grid.
  it("puts the time it writes on the unit's 0.01 ms grid", () => {
    renderInspector(panel, getModel("URX44V"), withTime(45.873), nodeSel("bus.stream"), act);
    slider().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    const [, patch, written] = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)!;
    expect(patch.delay?.time).toBe(45.89);
    expect(written).toEqual(["delay.time"]);
  });

  it("steps an off-grid value by exactly 0.02 ms, and stops at the ends", () => {
    const sent = (): number | undefined => vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)?.[1].delay?.time;
    const press = (key: string): void => {
      slider().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };
    renderInspector(panel, getModel("URX44V"), withTime(45.87), nodeSel("bus.stream"), act);
    press("ArrowRight");
    expect(sent()).toBe(45.89);
    press("ArrowLeft");
    press("ArrowLeft");
    expect(sent()).toBe(45.85);
    slider().dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
    expect(sent()).toBe(45.87);
    expect(slider().closest<HTMLElement>(".param")!.querySelector(".param-val")?.textContent).toBe("45.87 ms");

    vi.mocked(act.onUpdateNodeParams).mockClear();
    renderInspector(panel, getModel("URX44V"), withTime(999.99), nodeSel("bus.stream"), act);
    press("ArrowUp");
    expect(sent()).toBe(1000);
    vi.mocked(act.onUpdateNodeParams).mockClear();
    press("ArrowUp");
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
    renderInspector(panel, getModel("URX44V"), withTime(1.01), nodeSel("bus.stream"), act);
    press("ArrowDown");
    expect(sent()).toBe(1);
  });
});

// The selector hands an EFFECT TYPE to its own action, which is where the plan takes the
// incoming type's defaults (main.ts onSetFxEffectType, fx-effect.ts fxTypeDefaults).
describe("renderInspector — an FX channel's EFFECT TYPE", () => {
  it("hands the chosen type to the EFFECT TYPE action, not to the node-param funnel", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 0 } };
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.fx1"), act);
    const select = [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === t().inspector.fxEffect.effectType)!
      .querySelector<HTMLSelectElement>("select")!;
    select.value = "1";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(act.onSetFxEffectType).toHaveBeenCalledWith("bus.fx1", 1);
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
  });
});

// The panel and the write path answer "what is this FX channel set to" DIFFERENTLY when the
// plan does not describe the channel, and that is recorded here rather than left to be
// noticed. The panel reads an absent fxEffect as `{}` and draws the effect's own defaults;
// the emit sends nothing, because the plan format's silence means "leave this channel as the
// unit has it" (a type write is not recoverable). That is retired: the plan is completed at
// the LOAD now (`fillFactoryParams`), so a document that reaches the app carries these values
// and the row and the command are one number.
//
// This case builds its plan with `emptyPlan` and never goes through that funnel, which is what
// keeps it a pin on the EMIT: aligning the emit to the panel instead is the destructive fix —
// it resets a unit's FX from a document that says nothing — and it was written, measured and
// reverted. What replaced it is the completion plus the write confirm naming the strips.
describe("renderInspector — an FX channel the plan does not describe", () => {
  it("sends nothing for a channel the plan does not describe", () => {
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    expect(plan.nodeParams["bus.fx1"]?.fxEffect, "the premise: nothing describes it").toBeUndefined();
    renderInspector(panel, model, plan, nodeSel("bus.fx1"), act);
    // The section still draws — a selector and the launcher, and no value rows
    // (a select carries no `.param-val`, which is why this asks for the launcher).
    expect(panel.querySelector("#btn-fx-screen")).not.toBeNull();

    // …and not one value reaches the unit. What the app SHOWS for such a channel is the
    // effect's own defaults, and that half is asked of the tuning screen that draws them
    // (`fx-effect-screen.test.ts`), which is where those rows now are.
    expect(planToCommands(model, plan).some((c) => c.paramId === 679 || c.paramId === 681)).toBe(false);
  });
});

// An output takes one source or a MONO IN pair, so its patch is not "single" — MAIN / LINE
// as well, which take a channel over the link; a MONITOR's source still takes one.
describe("renderInspector — a connection's type", () => {
  const typeOf = (from: string, to: string): string | undefined => {
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from, to, kind: "patch" });
    renderInspector(panel, model, plan, connSel(from, to), act);
    const row = [...panel.querySelectorAll(".field")].find(
      (f) => f.querySelector(".field-key")?.textContent === t().inspector.type,
    );
    return row?.querySelector(".field-val")?.textContent ?? undefined;
  };

  it("names a USB output's patch as taking one source or a MONO IN pair", () => {
    expect(typeOf("ch3:out", "out.usbmain_a:in")).toBe(t().inspector.connKindMonoPair);
    expect(typeOf("bus.stereo:out", "out.usbsub:in")).toBe(t().inspector.connKindMonoPair);
  });

  it("names the analog output's patch the same way", () => {
    expect(typeOf("bus.stereo:out", "out.main:in")).toBe(t().inspector.connKindMonoPair);
  });
});

describe("renderInspector — every node of every model", () => {
  it.each(MODEL_IDS)("renders every %s node without throwing, and names each one", (id) => {
    const model = getModel(id);
    const plan = defaultPlan(id);
    for (const node of model.nodes) {
      const host = document.createElement("div");
      document.body.append(host);
      expect(() => renderInspector(host, model, plan, nodeSel(node.id), act)).not.toThrow();
      expect(host.textContent).toContain(node.label);
      host.remove();
    }
  });

  it.each(MODEL_IDS)("renders every %s connection without throwing", (id) => {
    const model = getModel(id);
    const plan = defaultPlan(id);
    for (const conn of plan.connections) {
      const host = document.createElement("div");
      document.body.append(host);
      expect(() => renderInspector(host, model, plan, connSel(conn.from, conn.to), act)).not.toThrow();
      host.remove();
    }
  });

  // A selection naming something the model does not have must not render a panel
  // full of controls for a node that is not there.
  it("renders nothing for a node the model does not have", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("no-such-node"), act);
    expect(rowLabels()).toEqual([]);
  });
});

describe("the HPF frequency row", () => {
  const model = getModel("URX44V");
  const row = (): HTMLElement =>
    [...panel.querySelectorAll<HTMLElement>(".param")].find((r) => r.dataset.paramLabel === t().inspector.hpfFreq)!;
  const slider = (): HTMLInputElement => row().querySelector<HTMLInputElement>("input[type=range]")!;
  const readout = (): string => row().querySelector(".param-val")!.textContent ?? "";
  const set = (pos: number): void => {
    slider().value = String(pos);
    slider().dispatchEvent(new Event("input"));
  };
  const sent = (): unknown[] => vi.mocked(act.onUpdateNodeParams).mock.calls.map((c) => c[1].hpfFreq);
  const holding = (hpfFreq: number): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, hpfFreq };
    return plan;
  };

  // The unit's knob stops on sixty frequencies, 20 … 600 Hz, and the readout prints them as its
  // screen does: three figures.
  it("walks the sixty stops of the unit's knob, printed to three figures", () => {
    renderInspector(panel, model, holding(80), nodeSel("ch1"), act);
    expect(slider().max).toBe("59");
    expect(readout()).toBe("80.0 Hz");
    set(0);
    expect(readout()).toBe("20.0 Hz");
    set(1);
    expect(readout()).toBe("21.2 Hz");
    set(59);
    expect(readout()).toBe("600 Hz");
    expect(sent()).toEqual([20, 21.2, 600]);
    // The write leaves a value outside 40 … 120 Hz out, so the row says so before any session.
    expect(panel.textContent).toContain(t().inspector.hpfFreqUnsent);
  });

  // During a session the row offers what the session can send: the control link refuses a
  // write outside 40 … 120 Hz, which leaves the twenty stops from 40 to 118 Hz.
  it("offers only the stops the control link writes while Live sync is up, and says why", () => {
    renderInspector(panel, model, holding(80), nodeSel("ch1"), act, [], true);
    expect(slider().max).toBe("19");
    set(0);
    expect(readout()).toBe("40.0 Hz");
    set(19);
    expect(readout()).toBe("118 Hz");
    expect(sent()).toEqual([40, 118]);
    expect(panel.textContent).toContain(t().inspector.hpfFreqUnsent);
  });

  // The unit's own knob can put the frequency outside the window; the session reads it, and the
  // row shows it rather than the end of what it offers.
  it("prints a frequency the unit holds outside the window, and steps from it onto the nearer end", () => {
    renderInspector(panel, model, holding(250), nodeSel("ch1"), act, [], true);
    expect(readout()).toBe("250 Hz");
    expect(slider().value).toBe("19");
    const press = (key: string): void => {
      slider().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };
    press("ArrowUp");
    expect(sent(), "away from the window: nothing").toEqual([]);
    press("ArrowDown");
    expect(sent()).toEqual([118]);
    expect(readout()).toBe("118 Hz");

    vi.mocked(act.onUpdateNodeParams).mockClear();
    renderInspector(panel, model, holding(21.2), nodeSel("ch1"), act, [], true);
    expect(readout()).toBe("21.2 Hz");
    press("ArrowDown");
    expect(sent()).toEqual([]);
    press("ArrowUp");
    expect(sent()).toEqual([40]);
  });

  // A stop each side of where the row stands, from the keys.
  it("steps one stop per arrow key offline", () => {
    renderInspector(panel, model, holding(118), nodeSel("ch1"), act);
    const press = (key: string): void => {
      slider().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };
    press("ArrowUp");
    press("ArrowDown");
    press("ArrowDown");
    expect(sent()).toEqual([125, 118, 112]);
  });
});

describe("device screen row orders", () => {
  const labelsFor = (id: string): string[] => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel(id), act);
    return rowLabels();
  };

  // The order the unit's own INPUT screen reads in, which is the reason the rows
  // are appended in the sequence they are.
  it("reads a MONO IN channel's INPUT section in the device's order", () => {
    const m = t().inspector;
    const labels = labelsFor("ch1");
    const wanted = [m.phantom, m.gainAnalog, m.clipSafe, m.phase, m.hpf, m.hpfFreq, m.compEqType];
    expect(wanted.every((l) => labels.includes(l))).toBe(true);
    const idx = wanted.map((l) => labels.indexOf(l));
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
  });

  // ON, PRE, Pan, Level — the device SEND TO screen order. The source here is a
  // stereo channel, so its pan reads as a BALANCE.
  it("reads a send's SEND TO controls as ON, PRE, Pan, Level", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const send = plan.connections.find((c) => c.kind === "send" && c.to.startsWith("bus.mix"))!;
    renderInspector(panel, model, plan, connSel(send.from, send.to), act);
    const m = t().inspector;
    const seen = rowLabels();
    expect(seen).toEqual([m.sendOn, m.prePost, m.balance, m.level]);
  });

  // The write never sends the Pre/Post of a send into FX, so its reason stands under the rows
  // with or without a session; a send into a MIX, whose Pre/Post is written, carries none.
  it("says from the start that a send into FX never has its Pre/Post sent", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const note = t().inspector.prePostUnsent;
    for (const live of [false, true]) {
      renderInspector(panel, model, plan, connSel("ch1:out", "bus.fx1:in"), act, [], live);
      const row = panel.querySelector<HTMLElement>(`[data-param-label="${t().inspector.prePost}"]`)!;
      expect(row.querySelector("button")?.disabled, live ? "held in a session" : "free before one").toBe(live);
      expect(panel.textContent, live ? "during a session" : "before one").toContain(note);
    }
    renderInspector(panel, model, plan, connSel("ch1:out", "bus.mix1:in"), act);
    expect(
      panel.querySelector(`[data-param-label="${t().inspector.prePost}"]`),
      "the premise: a MIX send has one",
    ).not.toBeNull();
    expect(panel.textContent).not.toContain(note);
  });

  // The device's own name for each row, so a label that stopped resolving would
  // show up here rather than being quietly filtered out of an order check.
  it("names every channel row from the catalog rather than a key", () => {
    const labels = labelsFor("ch1").filter(Boolean);
    expect(labels.length).toBeGreaterThan(5);
    expect(labels.every((l) => l !== "undefined")).toBe(true);
  });
});

describe("node controls report their edits", () => {
  it("renames a node from the name field", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const field = panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    field.value = "Kick";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(act.onRenameNode).toHaveBeenCalledWith("ch1", "Kick");
  });

  // The unit's own name screen takes 8 characters. The panel does not re-render on a
  // rename (that is what keeps focus while typing), so cutting the value only on the
  // way out would leave the box showing text the plan does not hold — and a name past
  // the bound also draws a node label across its neighbours on the canvas.
  it("cuts a name to what the unit can hold, in the box as well as in the report", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const field = panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    field.value = "あ".repeat(60);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(field.value).toBe("あ".repeat(8));
    expect(act.onRenameNode).toHaveBeenCalledWith("ch1", "あ".repeat(8));
  });

  // Assigning `value` moves the caret to the end of the field. Without putting it
  // back, an edit made in the middle of a name already at the bound sent the next
  // keystroke to the tail — worse than the `maxlength` this replaced, which refused
  // the insertion and left the caret alone.
  it("keeps the caret where the edit was when the cut comes off the tail", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const field = panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    // A name at the bound, with one character just typed at the head.
    field.value = `y${"x".repeat(8)}`;
    field.setSelectionRange(1, 1);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(field.value).toBe(`y${"x".repeat(7)}`);
    expect(field.selectionStart).toBe(1);
  });

  // Rewriting `value` mid-composition takes the text out from under the IME's
  // conversion candidates, so the cut is held until the composition ends.
  it("holds the cut until an IME composition ends", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const field = panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    field.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    field.value = "あ".repeat(60);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(field.value).toBe("あ".repeat(60));
    field.dispatchEvent(new Event("compositionend", { bubbles: true }));
    expect(field.value).toBe("あ".repeat(8));
    expect(act.onRenameNode).toHaveBeenLastCalledWith("ch1", "あ".repeat(8));
  });

  // The none swatch is the unit's Off, written as Off: a colour the plan merely left out would
  // send nothing, and the unit would keep the colour it has.
  it("recolors a node from a swatch and sets Off from the none swatch", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const swatches = [...panel.querySelectorAll<HTMLButtonElement>("button.swatch")];
    expect(swatches.length).toBeGreaterThan(1);
    swatches.at(-1)!.click();
    swatches[0].click();
    const calls = vi.mocked(act.onRecolorNode).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.every(([id]) => id === "ch1")).toBe(true);
    expect(calls.map(([, color]) => color)).toEqual([COLOR_PALETTE.at(-1)!.hex, COLOR_OFF]);
  });

  it("rings the none swatch for Off, and sets Off from a second press on the active one", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeColors.ch1 = COLOR_OFF;
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("ch1"), act);
    const swatches = [...panel.querySelectorAll<HTMLButtonElement>("button.swatch")];
    expect(swatches.filter((b) => b.classList.contains("sel"))).toEqual([swatches[0]]);
    plan.nodeColors.ch1 = COLOR_PALETTE[0].hex.toUpperCase();
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("ch1"), act);
    const again = [...panel.querySelectorAll<HTMLButtonElement>("button.swatch")];
    expect(again.filter((b) => b.classList.contains("sel"))).toEqual([again[1]]);
    again[1].click();
    expect(vi.mocked(act.onRecolorNode).mock.calls.at(-1)).toEqual(["ch1", COLOR_OFF]);
  });

  it("hides a node and closes the panel from their own buttons", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    panel.querySelector<HTMLButtonElement>("button.subtle")?.click();
    panel.querySelector<HTMLButtonElement>("button.inspector-close")!.click();
    expect(act.onClose).toHaveBeenCalled();
  });

  it("opens a tuning screen from its launcher", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const gate = panel.querySelector<HTMLButtonElement>("#btn-gate-screen");
    if (!gate) throw new Error("the GATE launcher is the reason this channel has a tuning screen");
    gate.click();
    expect(act.onOpenDynScreen).toHaveBeenCalledWith("gate", "ch1");
  });

  it("offers a bus's EQ Type, and opens the screen of the EQ it runs", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], eqOn: false };
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.mix1"), act);
    const type = panel.querySelector<HTMLSelectElement>('[data-param-label="EQ Type"] select');
    if (!type) throw new Error("an output bus carries the EQ Type");
    expect([...type.options].map((o) => o.text)).toEqual(["4band PEQ", "Flex12GEQ"]);
    panel.querySelector<HTMLButtonElement>("#btn-eq-screen")!.click();
    expect(act.onOpenDynScreen).toHaveBeenLastCalledWith("eq", "bus.mix1");
    type.value = String(EQ_TYPE_GEQ);
    type.dispatchEvent(new Event("change", { bubbles: true }));
    // The unit turns EQ ON on and, on a MIX, the GEQ Link off when the type goes to Flex12GEQ.
    const sent = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)!;
    expect(sent[0]).toBe("bus.mix1");
    expect([sent[1].eqType, sent[1].eqOn, sent[1].geq?.link]).toEqual([EQ_TYPE_GEQ, true, GEQ_LINK_OFF]);

    plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], ...sent[1] };
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.mix1"), act);
    expect(panel.querySelector("#btn-eq-screen")).toBeNull();
    panel.querySelector<HTMLButtonElement>("#btn-geq-screen")!.click();
    expect(act.onOpenDynScreen).toHaveBeenLastCalledWith("geq", "bus.mix1");
  });

  it("holds the EQ Type above 48 kHz, and says why", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 96000;
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("bus.stereo"), act);
    const row = panel.querySelector<HTMLElement>('[data-param-label="EQ Type"]')!;
    expect(row.querySelector("select")?.disabled).toBe(true);
    // The reason on the row, as every row a rate holds carries it, and said beside it.
    expect(row.title).toBe(t().inspector.geqRateLocked);
    expect(panel.textContent).toContain(t().inspector.geqRateLocked);
  });

  it("holds the microSD Rec Track Count during Live sync, and says why beside the row from the start", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("out.sdrec"), act, [], true);
    const row = panel.querySelector<HTMLElement>(`[data-param-label="${t().inspector.sdRecTrackCount}"]`)!;
    expect(row.querySelector("select")?.disabled).toBe(true);
    expect(row.title).toBe(t().inspector.sdRecTrackCountUnsent);
    expect(panel.textContent).toContain(t().inspector.sdRecTrackCountUnsent);
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("out.sdrec"), act);
    const free = panel.querySelector<HTMLElement>(`[data-param-label="${t().inspector.sdRecTrackCount}"]`)!;
    expect([free.querySelector("select")?.disabled, free.title]).toEqual([false, ""]);
    expect(panel.textContent, "the write never sends it, session or not").toContain(
      t().inspector.sdRecTrackCountUnsent,
    );
  });

  it("offers no EQ Type on a channel", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    expect(panel.querySelector('[data-param-label="EQ Type"]')).toBeNull();
  });

  it("deletes a deletable connection and refuses a fixed one", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const send = plan.connections.find((c) => c.kind === "send")!;
    renderInspector(panel, model, plan, connSel(send.from, send.to), act);
    const del = panel.querySelector<HTMLButtonElement>("button.danger");
    if (del) {
      del.click();
      expect(act.onDeleteConnection).toHaveBeenCalledWith(send.from, send.to);
    } else {
      expect(panel.textContent).toContain(t().inspector.fixedConnection);
    }
  });

  // STREAMING's list on the unit has no None, so its last wire offers no delete: the panel says
  // how that source is replaced instead, in the words the board's own refusal uses. MONITOR's
  // list offers None, so its last wire keeps the button, and a STREAMING that holds a second
  // wire lets either one go.
  it("offers no delete on STREAMING's last source, and says how it is replaced", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const hints = (): string[] => [...panel.querySelectorAll("p.hint")].map((p) => p.textContent ?? "");
    expect(
      plan.connections.filter((c) => c.to === "bus.stream:in").map((c) => c.from),
      "the premise: the factory plan holds STEREO -> STREAMING",
    ).toEqual(["bus.stereo:out"]);
    renderInspector(panel, model, plan, connSel("bus.stereo:out", "bus.stream:in"), act);
    expect(panel.querySelector("button.danger")).toBeNull();
    expect(hints()).toContain(t().status.streamingSourceRequired);

    const mon = plan.connections.find((c) => c.to === "bus.mon1:in")!;
    renderInspector(panel, model, plan, connSel(mon.from, mon.to), act);
    expect(panel.querySelector("button.danger"), "the control: MONITOR's last wire is deletable").not.toBeNull();
    expect(hints()).not.toContain(t().status.streamingSourceRequired);

    plan.connections.push({ from: "bus.mix1:out", to: "bus.stream:in", kind: "source" });
    renderInspector(panel, model, plan, connSel("bus.stereo:out", "bus.stream:in"), act);
    panel.querySelector<HTMLButtonElement>("button.danger")!.click();
    expect(act.onDeleteConnection).toHaveBeenCalledWith("bus.stereo:out", "bus.stream:in");
    expect(hints()).not.toContain(t().status.streamingSourceRequired);
  });
});

describe("insert FX", () => {
  const fxNode = (): { model: ReturnType<typeof getModel>; plan: Plan; id: string } => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const id = model.nodes.find((n) => insertFxControl(model, n.id))!.id;
    return { model, plan, id };
  };

  // Selecting an effect engages it on the unit, and choosing No Effect on the unit's own panel
  // turns the switch off; the plan takes both, and names the switch as written either way.
  it("engages an effect on selection and turns the switch off for No Effect", () => {
    const { model, plan, id } = fxNode();
    renderInspector(panel, model, plan, nodeSel(id), act);
    const sel = [...panel.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
      [...s.options].some((o) => Number(o.value) === INSERT_FX_NONE),
    )!;
    expect(sel).toBeDefined();
    const real = [...sel.options].find((o) => Number(o.value) !== INSERT_FX_NONE);
    if (real) {
      sel.value = real.value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      const patch = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)![1];
      expect(patch.insertFxOn).toBe(true);
      expect(patch.insertFx).toBe(Number(real.value));
    }
    vi.mocked(act.onUpdateNodeParams).mockClear();
    sel.value = String(INSERT_FX_NONE);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    const [, none, written] = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)!;
    expect(none.insertFx).toBe(INSERT_FX_NONE);
    expect(none.insertFxOn).toBe(false);
    expect(written, "the patch's own keys, the switch among them").toBeUndefined();
  });

  // A plan can hold an insert-FX value the node's own control does not carry: a file, a
  // `?plan=` link and a device read all land one, and the loader gates none of them. The
  // emit path turns it into No Effect and writes no engine parameter, so a bypass switch
  // and an editor over it would change nothing that leaves the app.
  describe.each([
    ["a channel holding an OUTPUT-only effect", "ch1", "M.B.Comp", OUTPUT_INSERT_FX_OPTIONS],
    ["a bus holding a CHANNEL-only effect", "bus.mix1", "Pitch Fix", INSERT_FX_OPTIONS],
  ])("%s", (_name, id, label, options) => {
    const held = (): { model: DeviceModel; plan: Plan } => {
      const model = getModel("URX44V");
      const plan = emptyPlan("URX44V");
      plan.nodeParams[id] = { insertFx: options.find((o) => o.label === label)!.value, insertFxOn: true };
      return { model, plan };
    };

    it("offers neither a bypass switch nor an editor for it", () => {
      const { model, plan } = held();
      renderInspector(panel, model, plan, nodeSel(id), act);
      const labels = rowLabels();
      // The section and its selector stay: that select is the control that gets the
      // operator out of this state.
      expect(sectionByTitle(t().inspector.insertFx)).toBeDefined();
      expect(labels).toContain(t().inspector.insertFxType);
      expect(insertFxBypass()).toBeNull();
      expect(labels).not.toContain(t().inspector.insertFxEffect.params.threshold);
      expect(sectionByTitle(t().inspector.insertFxEffect.title)).toBeUndefined();
      expect(panel.querySelector("#btn-insfx-screen")).toBeNull();
    });

    it("shows No Effect on the selector rather than an empty field", () => {
      // A `<select>` handed a value none of its options carry lands at selectedIndex -1
      // and draws nothing at all, which reads as a control that failed to render. What it
      // shows instead is what the unit will be given.
      const { model, plan } = held();
      renderInspector(panel, model, plan, nodeSel(id), act);
      const sel = [...panel.querySelectorAll<HTMLElement>(".param")]
        .find((r) => r.dataset.paramLabel === t().inspector.insertFxType)!
        .querySelector("select")!;
      expect(sel.selectedIndex).toBeGreaterThanOrEqual(0);
      expect(sel.value).toBe(String(INSERT_FX_NONE));
      expect(sel.selectedOptions[0]?.textContent).toBe("No Effect");
      // …and the plan is not rewritten to say so. Nothing here edits, so the raw value is
      // still what the next render, a save and an undo all see.
      expect(plan.nodeParams[id]!.insertFx).not.toBe(INSERT_FX_NONE);
    });

    it("is what the device path does with it — nothing", () => {
      // The half that says the refusal above is not merely a taste: the surface and the
      // wire agree because both ask effectiveInsertFx.
      const { model, plan } = held();
      const cmds = planToCommands(model, plan);
      expect(cmds.filter((c) => c.name === "INSERT_FX_EFFECT")).toHaveLength(0);
      expect(cmds.filter((c) => c.name === "INSERT_FX_ON")).toHaveLength(0);
    });
  });

  // The section's lamp shows what the CONSOLE's INS FX face shows: an engaged effect that
  // runs at this rate. Pitch Fix stops at 48 kHz, so at 96 kHz the lamp is out and the section
  // folded while the plan keeps the effect engaged; the guitar amp beside it still runs.
  it("puts the section's lamp out above the selected effect's rate ceiling", () => {
    const model = getModel("URX44V");
    const lamp = (label: string, rate: number): boolean => {
      const plan = defaultPlan("URX44V");
      plan.sampleRate = rate;
      plan.nodeParams["ch1"] = {
        ...plan.nodeParams["ch1"],
        insertFx: INSERT_FX_OPTIONS.find((o) => o.label === label)!.value,
        insertFxOn: true,
      };
      renderInspector(panel, model, plan, nodeSel("ch1"), act);
      const sec = sectionByTitle(t().inspector.insertFx)!;
      expect(plan.nodeParams["ch1"]!.insertFxOn).toBe(true);
      expect(sec.open).toBe(sec.querySelector(".sec-led")!.classList.contains("on"));
      return sec.querySelector(".sec-led")!.classList.contains("on");
    };
    expect(lamp("Pitch Fix", 48000)).toBe(true);
    expect(lamp("Pitch Fix", 96000)).toBe(false);
    expect(lamp("Clean", 96000)).toBe(true);
    expect(lamp("Clean", 192000)).toBe(false);
  });

  it("keeps both for an effect the node's own control does carry", () => {
    // The control for the pair above. Without it a gate that refused everything would
    // pass them both.
    const model = getModel("URX44V");
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.mix1"] = {
      insertFx: OUTPUT_INSERT_FX_OPTIONS.find((o) => o.label === "M.B.Comp")!.value,
      insertFxOn: true,
    };
    renderInspector(panel, model, plan, nodeSel("bus.mix1"), act);
    expect(insertFxBypass()).not.toBeNull();
    // The launcher, not an editor: every family the app edits at all is edited on the
    // tuning screen, so this panel has no second set of sliders for one of them.
    expect(panel.querySelector("#btn-insfx-screen")).not.toBeNull();
  });

  // The other view offers the same menu with a reason beside each locked row; here the
  // menu IS a `<select>`, so the lock is the option's own disabled state. A STEREO-linked
  // MONO IN pair may hold a compander and nothing else.
  it("disables the mono-only effects on a STEREO-linked pair", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
    for (const id of ["ch1", "ch2"]) {
      renderInspector(panel, model, plan, nodeSel(id), act);
      const sel = [...panel.querySelectorAll<HTMLElement>(".param")]
        .find((r) => r.dataset.paramLabel === t().inspector.insertFxType)!
        .querySelector("select")!;
      const disabled = (label: string): boolean => [...sel.options].find((o) => o.textContent === label)!.disabled;
      for (const label of ["Clean", "Crunch", "Lead", "Drive", "Pitch Fix"]) {
        expect(disabled(label), `${id} ${label}`).toBe(true);
      }
      for (const label of ["Compander-H", "Compander-S", "No Effect"]) {
        expect(disabled(label), `${id} ${label}`).toBe(false);
      }
    }
    // The pair that is not linked keeps the whole menu.
    renderInspector(panel, model, plan, nodeSel("ch3"), act);
    const sel3 = [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === t().inspector.insertFxType)!
      .querySelector("select")!;
    expect([...sel3.options].some((o) => o.disabled)).toBe(false);
  });

  // A bare slot number left behind after a selector change would be read as the NEW
  // family's slot, under a different law, and emitted as absolute state on the next
  // device flush.
  it("parks the outgoing effect's engine values under its own family", () => {
    const { model, plan, id } = fxNode();
    plan.nodeParams[id] = { ...plan.nodeParams[id], insertFx: 1, insertFxParams: { "3": 42 } };
    renderInspector(panel, model, plan, nodeSel(id), act);
    const sel = [...panel.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
      [...s.options].some((o) => Number(o.value) === INSERT_FX_NONE),
    )!;
    expect(sel).toBeDefined();
    sel.value = String(INSERT_FX_NONE);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    const patch = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)![1];
    expect(patch.insertFxParams).toBeDefined();
    expect(Object.keys(patch.insertFxParams!)).not.toContain("3");
  });

  // The unit fills the engine with the type's defaults on the transition into it and not on a
  // same-value write, so a selection that carried no engine values left a write that sends
  // nothing there while the screen printed the defaults. The selection seeds them, and names them
  // as defaults rather than as values the operator chose.
  it("seeds the selected type's defaults and names them as defaults", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    const sel = [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === t().inspector.insertFxType)!
      .querySelector("select")!;
    sel.value = "1794";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    const [id, patch, , defaults] = vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)!;
    expect(id).toBe("ch1");
    const expected = insertFxDefaults("compander", 1794);
    const slots = insertFxWritableSlots("compander").map((s) => s.slot);
    expect(patch.insertFxParams).toEqual(
      Object.fromEntries(slots.map((slot) => [`compander:${slot}`, expected[slot]])),
    );
    expect([...(defaults ?? [])].sort()).toEqual(slots.map((slot) => `insertFxParams.compander:${slot}`).sort());
  });
});

describe("section fold state", () => {
  it("persists a hand-folded disclosure across renders", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    const first = [...panel.querySelectorAll<HTMLDetailsElement>("details.insp-section")].find((d) => d.open)!;
    expect(first).toBeDefined();
    const title = first.querySelector(".sec-title")!.textContent!;
    first.open = false;
    first.dispatchEvent(new Event("toggle"));

    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    expect(sectionByTitle(title)!.open).toBe(false);
  });

  // The cache is loaded once and re-persisted on every write, so clearing storage
  // alone does not put a later render back at the defaults.
  it("returns to the defaults once the cache is reset with storage", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    const first = [...panel.querySelectorAll<HTMLDetailsElement>("details.insp-section")].find((d) => d.open)!;
    expect(first).toBeDefined();
    const title = first.querySelector(".sec-title")!.textContent!;
    first.open = false;
    first.dispatchEvent(new Event("toggle"));

    localStorage.clear();
    resetSectionCache();
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    expect(sectionByTitle(title)!.open).toBe(true);
  });

  // The property set when a section is built queues one echo toggle event; it must
  // not be recorded as a hand fold.
  it("does not record the echo toggle a freshly built section queues", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    for (const d of panel.querySelectorAll<HTMLDetailsElement>("details.insp-section")) {
      d.dispatchEvent(new Event("toggle"));
    }
    expect(localStorage.getItem("urx-inspector-sections")).toBeNull();
  });
});

// The level rows step from the plan's own value, the CONSOLE's rule: from a level between two
// detents one press or notch lands on the adjacent detent in the direction of travel. Their
// slider position is the NEAREST detent, so stepping from it skipped one (-15.5 down gave -18).
describe("level stepping from an off-grid value", () => {
  const levelSlider = (): HTMLInputElement =>
    [...panel.querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === t().inspector.level)!
      .querySelector<HTMLInputElement>('input[type="range"]')!;
  const stereoAt = (level: number): void => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.stereo"] = { ...plan.nodeParams["bus.stereo"], level };
    renderInspector(panel, model, plan, nodeSel("bus.stereo"), act);
  };
  const lastLevel = (): number | undefined =>
    (vi.mocked(act.onUpdateNodeParams).mock.calls.at(-1)?.[1] as { level?: number } | undefined)?.level;
  const key = (k: string): void =>
    void levelSlider().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const wheel = (deltaY: number): void =>
    void levelSlider().dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));

  it.each([
    [-15.5, "ArrowDown", -16],
    [0.2, "ArrowDown", 0],
    [-14.5, "ArrowUp", -14],
    [9.5, "ArrowUp", 10],
    [-95, "ArrowDown", -96],
    [-16, "ArrowDown", -18],
  ])("steps %s by %s to %s", (from, k, to) => {
    stereoAt(from);
    key(k);
    expect(lastLevel()).toBe(to);
    expect(levelSlider().getAttribute("aria-valuetext")).toContain(String(Math.abs(to)));
  });

  it.each([
    [-14.5, -1, -14],
    [-15.5, 1, -16],
    [9.5, -1, 10],
  ])("steps %s by a wheel notch of deltaY %s to %s", (from, deltaY, to) => {
    stereoAt(from);
    wheel(deltaY);
    expect(lastLevel()).toBe(to);
  });

  // The wheel-step preference still decides how many detents one notch is.
  it("takes the wheel-step preference's detents per notch, each from the last", () => {
    updateSettings({ wheelSteps: 2 });
    stereoAt(-15.5);
    wheel(1);
    expect(vi.mocked(act.onUpdateNodeParams).mock.calls.map((c) => (c[1] as { level: number }).level)).toEqual([
      -16, -18,
    ]);
  });

  it("writes nothing for a step past the top", () => {
    stereoAt(10);
    key("ArrowUp");
    wheel(-1);
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
  });

  it("steps a send's Level from its own value too", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const conn = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    conn.params = { ...conn.params, level: -15.5 };
    renderInspector(panel, model, plan, connSel(conn.from, conn.to), act);
    key("ArrowDown");
    expect(vi.mocked(act.onUpdateParams).mock.calls.at(-1)?.[2]).toEqual({ level: -16 });
  });
});

// The Routing section is the keyboard's way to wire: a drawn wire's row selects it, and each
// jack the board offers origins for gets a picker of where it can go.
describe("routing from the keyboard", () => {
  const routing = (): HTMLDetailsElement => sectionByTitle(t().inspector.routing)!;
  const picker = (label: string): HTMLSelectElement | null =>
    [...routing().querySelectorAll<HTMLElement>(".param")]
      .find((r) => r.dataset.paramLabel === label)
      ?.querySelector("select") ?? null;

  it("makes a drawn wire's row a button that selects it, and leaves an undrawn one a row", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const drawn = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    vi.mocked(act.wireDrawn).mockImplementation((from, to) => from === drawn.from && to === drawn.to);
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    const rows = [...routing().querySelectorAll<HTMLElement>(".conn-row")];
    const buttons = rows.filter((r) => r instanceof HTMLButtonElement);
    expect(buttons.map((b) => b.textContent)).toEqual(["→ STEREO"]);
    expect(rows.length).toBeGreaterThan(1);
    buttons[0].click();
    expect(act.onSelectConnection).toHaveBeenCalledWith(drawn.from, drawn.to);
  });

  it("offers each origin's targets by name and connects the one chosen", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const out = { ref: "ch1:out", dir: "out" as const, tap: false, targets: ["out.ducker1:in"] };
    const tap = { ref: "ch1:out", dir: "out" as const, tap: true, targets: ["out.usbmain_b:in", "out.sdrec.t7:in"] };
    const into = { ref: "ch1:in", dir: "in" as const, tap: false, targets: [] };
    vi.mocked(act.connectOrigins).mockReturnValue([into, out, tap]);
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    expect(act.connectOrigins).toHaveBeenCalledWith("ch1");
    expect(picker(t().inspector.connectSource), "an origin with nowhere to go has no picker").toBeNull();
    const sel = picker(t().inspector.connectRecPoint)!;
    expect([...sel.options].map((o) => o.textContent)).toEqual([
      t().inspector.connectChoose,
      "USB MAIN OUT B",
      "Track 13/14",
    ]);
    expect(sel.value).toBe("");
    expect(sel.getAttribute("aria-labelledby")).not.toBeNull();
    sel.value = "out.usbmain_b:in";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(act.onConnect).toHaveBeenCalledWith(tap, "out.usbmain_b:in");
    expect(picker(t().inspector.connectOutput)).not.toBeNull();
  });
});

describe("live-connected presentation", () => {
  // The tap is always editable in the planner — the plan records intent — and is
  // turned read-only only while live and the device cannot accept the write.
  it("locks a CH to FX tap only while live", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const toFx = plan.connections.find((c) => c.kind === "send" && c.to.startsWith("bus.fx"))!;
    expect(toFx).toBeDefined();
    const tap = (): boolean[] =>
      [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .filter((b) => /^(PRE|POST)$/.test(b.textContent ?? ""))
        .map((b) => b.disabled);
    const disabled = (): number =>
      [...panel.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.disabled).length;
    renderInspector(panel, model, plan, connSel(toFx.from, toFx.to), act, [], false);
    expect(tap()).toEqual([false, false]);
    expect(disabled()).toBe(0);
    renderInspector(panel, model, plan, connSel(toFx.from, toFx.to), act, [], true);
    expect(tap()).toEqual([true, true]);
    expect(disabled()).toBe(2);
  });
});

// A node's [CUE] row: the unit's state rather than the plan's, read and switched through the
// actions, and switchable only while they say a session is up.
// The unit's [CUE Mode] sits on its MONITOR screen, one setting for both monitors, so each
// MONITOR node's panel carries the row between CUE Interrupt and MONO.
describe("the CUE Mode row", () => {
  const model = getModel("URX44V");
  const row = (): HTMLElement | undefined =>
    [...panel.querySelectorAll<HTMLElement>(".param")].find((r) => r.dataset.paramLabel === t().inspector.cueMode);
  const button = (text: string): HTMLButtonElement =>
    [...row()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!;
  const pressed = (): string[] =>
    [...row()!.querySelectorAll<HTMLButtonElement>("button")]
      .filter((b) => b.getAttribute("aria-pressed") === "true")
      .map((b) => b.textContent ?? "");

  it("is drawn on both MONITOR nodes, between CUE Interrupt and MONO, and on no other node", () => {
    for (const id of ["bus.mon1", "bus.mon2"]) {
      renderInspector(panel, model, defaultPlan("URX44V"), nodeSel(id), act);
      const labels = rowLabels();
      const at = labels.indexOf(t().inspector.cueMode);
      expect(labels[at - 1], id).toBe(t().inspector.cueInterrupt);
      expect(labels[at + 1], id).toBe(t().inspector.mono);
    }
    for (const id of ["ch1", "bus.stereo", "bus.mix1", "out.phones1"]) {
      renderInspector(panel, model, defaultPlan("URX44V"), nodeSel(id), act);
      expect(row(), id).toBeUndefined();
    }
  });

  it("shows the mode and switches it through the actions while a session is up", () => {
    vi.mocked(act.cueMode).mockReturnValue({ mode: "last", enabled: true });
    renderInspector(panel, model, defaultPlan("URX44V"), nodeSel("bus.mon1"), act);
    expect(pressed()).toEqual([t().inspector.cueModeLast]);
    expect(row()!.hasAttribute("title")).toBe(false);
    button(t().inspector.cueModeMix).click();
    expect(act.onSetCueMode).toHaveBeenCalledWith("mix");
    // The mode is the unit's and not the plan's.
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
  });

  it("is read-only with the reason in its tooltip while no session is up", () => {
    vi.mocked(act.cueMode).mockReturnValue({ mode: "mix", enabled: false });
    renderInspector(panel, model, defaultPlan("URX44V"), nodeSel("bus.mon2"), act);
    expect(row()!.title).toBe(t().inspector.cueModeOffline);
    expect(pressed()).toEqual([t().inspector.cueModeMix]);
    expect(button(t().inspector.cueModeLast).disabled).toBe(true);
    button(t().inspector.cueModeLast).click();
    expect(act.onSetCueMode).not.toHaveBeenCalled();
  });

  // A session starting, or the mode switching on the unit, repaints the row already drawn.
  it("is repainted in place", () => {
    vi.mocked(act.cueMode).mockReturnValue({ mode: "mix", enabled: false });
    renderInspector(panel, model, defaultPlan("URX44V"), nodeSel("bus.mon1"), act);
    const drawn = row()!;
    syncInspectorCue(panel, act.cueOf, () => ({ mode: "last", enabled: true }));
    expect(row()).toBe(drawn);
    expect(pressed()).toEqual([t().inspector.cueModeLast]);
    expect(drawn.hasAttribute("title")).toBe(false);
    button(t().inspector.cueModeMix).click();
    expect(act.onSetCueMode).toHaveBeenCalledWith("mix");
  });
});

describe("the CUE row", () => {
  const cueRow = (): HTMLElement | undefined =>
    [...panel.querySelectorAll<HTMLElement>(".param")].find((r) => r.dataset.paramLabel === t().inspector.cue);
  const button = (text: string): HTMLButtonElement =>
    [...cueRow()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!;

  it("is drawn only for a node the actions give a CUE", () => {
    vi.mocked(act.cueOf).mockImplementation((id) => (id === "ch1" ? { on: false, enabled: true } : null));
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    expect(cueRow()).toBeDefined();
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("bus.mon1"), act);
    expect(cueRow()).toBeUndefined();
  });

  it("shows the cue and switches it through the actions while a session is up", () => {
    vi.mocked(act.cueOf).mockReturnValue({ on: true, enabled: true });
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch_7_8"), act);
    expect(button(t().inspector.on).getAttribute("aria-pressed")).toBe("true");
    button(t().inspector.off).click();
    expect(act.onSetCue).toHaveBeenCalledWith("ch_7_8", false);
    expect(act.onUpdateNodeParams).not.toHaveBeenCalled();
  });

  it("is read-only with the reason in its tooltip while no session is up", () => {
    vi.mocked(act.cueOf).mockReturnValue({ on: false, enabled: false });
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    expect(cueRow()!.title).toBe(t().inspector.cueOffline);
    expect(button(t().inspector.on).disabled).toBe(true);
    button(t().inspector.on).click();
    expect(act.onSetCue).not.toHaveBeenCalled();
  });

  // A session starting, or a cue changing, repaints the row on the panel already drawn: the
  // row it repaints is the same element, and a press on it then switches the cue.
  it("is repainted in place, and a row drawn read-only switches once a session is up", () => {
    vi.mocked(act.cueOf).mockReturnValue({ on: false, enabled: false });
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const row = cueRow()!;
    syncInspectorCue(panel, () => ({ on: true, enabled: true }), act.cueMode);
    expect(cueRow()).toBe(row);
    expect(row.hasAttribute("title")).toBe(false);
    expect(button(t().inspector.on).getAttribute("aria-pressed")).toBe("true");
    expect(button(t().inspector.off).getAttribute("aria-pressed")).toBe("false");
    button(t().inspector.off).click();
    expect(act.onSetCue).toHaveBeenCalledWith("ch1", false);
  });
});

describe("localization", () => {
  it("renders the active catalog and re-renders into a switched one", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    renderInspector(panel, model, plan, null, act);
    const en = panel.textContent;
    setLang("ja");
    renderInspector(panel, model, plan, null, act);
    expect(panel.textContent).toContain(t().inspector.hint);
    expect(panel.textContent).not.toBe(en);
  });
});

// One broad pass over every control of every node and every wire, in both languages.
// It asserts only that nothing throws and that the panel keeps rendering — the claims
// worth stating are the named tests above.
describe("coverage sweep: every control of every selection", () => {
  it.each(MODEL_IDS)("drives every control the %s panel renders", (id) => {
    const model = getModel(id);
    for (const lang of ["en", "ja"] as const) {
      setLang(lang);
      const plan = defaultPlan(id);
      for (const node of model.nodes) {
        const host = document.createElement("div");
        document.body.append(host);
        renderInspector(host, model, plan, nodeSel(node.id), actions(), [], lang === "ja");
        expect(() => driveEverything(host)).not.toThrow();
        host.remove();
      }
      for (const conn of plan.connections) {
        const host = document.createElement("div");
        document.body.append(host);
        renderInspector(host, model, plan, connSel(conn.from, conn.to), actions(), [], false);
        expect(() => driveEverything(host)).not.toThrow();
        host.remove();
      }
    }
    setLang("en");
  });

  // SSMCS replaces the whole channel strip, so it is a second panel shape entirely.
  it("drives the SSMCS channel strip", () => {
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], compEqType: COMP_EQ_SSMCS };
    renderInspector(panel, model, plan, nodeSel("ch1"), act);
    expect(() => driveEverything(panel)).not.toThrow();
    expect(rowLabels().length).toBeGreaterThan(0);
  });

  // What the inspector offers per family, now that the tuning screen owns all but one of
  // them: a launcher, or the multi-band compressor's own editor. Driving every control is
  // still the point — an editor that throws on some family is what this catches — but the
  // shape is asserted too, since `not.toThrow()` passes over a surface that has gone empty.
  it("offers a launcher for the families the screen shows, and an editor for the one it does not", () => {
    const model = getModel("URX44V");
    const id = model.nodes.find((n) => insertFxControl(model, n.id))?.id as string;
    expect(id).toBeDefined();
    for (const { option } of insertFxMenu(model, defaultPlan("URX44V"), id)) {
      const plan = defaultPlan("URX44V");
      plan.nodeParams[id] = { ...plan.nodeParams[id], insertFx: option.value, insertFxOn: true };
      const host = document.createElement("div");
      document.body.append(host);
      renderInspector(host, model, plan, nodeSel(id), actions());
      expect(() => driveEverything(host)).not.toThrow();
      const launcher = host.querySelector("#btn-insfx-screen");
      const editor = host.querySelector<HTMLElement>('.insp-section[data-key="insertFxEffect"]');
      if (option.value === INSERT_FX_NONE) {
        expect(launcher, option.label).toBeNull();
        expect(editor, option.label).toBeNull();
      } else {
        // One surface or the other, never both: two editors over one value is how a stale
        // slider gets written back.
        expect(Boolean(launcher) !== Boolean(editor), option.label).toBe(true);
      }
      host.remove();
    }
  });
});

// MAIN / LINE OUT carry no MONO control of their own — the device puts [MONO] on
// the MONITOR buses — so the row reports what the output's own patch decides, and
// it is present whether or not that patch exists. It is a statement, not a warning:
// every state below is legal, which is why nothing here is gated on a preference.

describe("renderInspector — the analog outputs' MONO row", () => {
  const model = getModel("URX44V");
  const fieldValue = (label: string, host: HTMLElement = panel): string | undefined =>
    [...host.querySelectorAll<HTMLElement>(".field")]
      .find((f) => f.querySelector(".field-key")?.textContent === label)
      ?.querySelector(".field-val")?.textContent ?? undefined;

  const patched = (from: string, to: string, mono?: boolean): Plan => {
    const plan = defaultPlan("URX44V");
    plan.connections = plan.connections.filter((c) => !c.to.startsWith(`${to}:`));
    plan.connections.push({ from: `${from}:out`, to: `${to}:in`, kind: "patch" });
    if (mono !== undefined) plan.nodeParams[from] = { ...plan.nodeParams[from], mono };
    return plan;
  };

  it("names the way out when the patch has no mono at all", () => {
    renderInspector(panel, model, patched("bus.stereo", "out.main"), nodeSel("out.main"), act);
    expect(fieldValue(t().inspector.mono)).toBe(t().inspector.monoUnavailable);
    expect(panel.textContent).toContain(t().inspector.patchNoMono);
  });

  it("names the monitor that owns the switch, and drops the way-out note", () => {
    renderInspector(panel, model, patched("bus.mon1", "out.main", true), nodeSel("out.main"), act);
    // Exact, not toContain: "MONITOR" carries the letters of "ON", so a substring
    // check for the ON state also passes on "OFF, from MONITOR 1" — an outputMono
    // stuck at off would have kept this green.
    expect(fieldValue(t().inspector.mono)).toBe(t().inspector.monoVia(t().inspector.on, "MONITOR 1"));
    expect(panel.textContent).not.toContain(t().inspector.patchNoMono);
  });

  it("distinguishes a monitor patch whose switch is off from one that has no switch", () => {
    renderInspector(panel, model, patched("bus.mon2", "out.line", false), nodeSel("out.line"), act);
    expect(fieldValue(t().inspector.mono)).toContain(t().inspector.off);
    expect(fieldValue(t().inspector.mono)).not.toBe(t().inspector.monoUnavailable);
  });

  // An output with nothing patched into it still says where mono would come from —
  // the case a warning keyed on a wire could never reach.
  it("shows the row on an unpatched output", () => {
    const plan = defaultPlan("URX44V");
    plan.connections = plan.connections.filter((c) => !c.to.startsWith("out.main:"));
    renderInspector(panel, model, plan, nodeSel("out.main"), act);
    expect(fieldValue(t().inspector.mono)).toBe(t().inspector.monoUnavailable);
  });

  // Scope: the row belongs to the analog outputs, whose own source list offers a
  // MONITOR. A USB output takes a MONITOR over the link too, and still carries no row.
  it("stays off the USB outputs and the buses", () => {
    for (const id of ["out.usbmain_a", "out.usbsub", "bus.stereo", "bus.mon1"]) {
      const host = document.createElement("div");
      document.body.append(host);
      renderInspector(host, model, defaultPlan("URX44V"), nodeSel(id), actions());
      expect(fieldValue(t().inspector.mono, host)).toBeUndefined();
      host.remove();
    }
  });

  // The block diagram takes each monitor's PHONES after the MONO block, so a pair of
  // speakers switched to mono takes the headphones with it. Only while it is on: off,
  // the note has nothing to be about.
  it("warns on the MONITOR node that its PHONES follows MONO, only while MONO is on", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mon1"] = { ...plan.nodeParams["bus.mon1"], mono: false };
    renderInspector(panel, model, plan, nodeSel("bus.mon1"), act);
    expect(panel.textContent).not.toContain(t().inspector.monoPhonesShared);

    plan.nodeParams["bus.mon1"] = { ...plan.nodeParams["bus.mon1"], mono: true };
    renderInspector(panel, model, plan, nodeSel("bus.mon1"), act);
    expect(panel.textContent).toContain(t().inspector.monoPhonesShared);
  });

  // The value is composed by a message function, so each language composes its own —
  // the row is the only place either one is built, and the English case above cannot
  // stand in for it.
  it("composes the value in the active language", () => {
    setLang("ja");
    try {
      renderInspector(panel, model, patched("bus.mon1", "out.main", true), nodeSel("out.main"), act);
      expect(fieldValue(t().inspector.mono)).toBe(t().inspector.monoVia(t().inspector.on, "MONITOR 1"));
      expect(fieldValue(t().inspector.mono)).toContain("MONITOR 1");
      renderInspector(panel, model, patched("bus.stereo", "out.main"), nodeSel("out.main"), act);
      expect(fieldValue(t().inspector.mono)).toBe(t().inspector.monoUnavailable);
    } finally {
      setLang("en");
    }
  });
});

// The other card at the top of the panel, and the only other row a preference can take
// away. Two more claims ride on the same plan: the ducker card has a switch of its own and
// stands through this one, and what the rate card describes is a behaviour lock rather
// than a preference — the stereo channel's EQ section stays locked with the text off.
//
// The card the earlier describe switched off is asserted here in its ON state, which is
// also what holds the file-level settings-cache reset: the cache carries across cases, and
// without that reset this preference arrives here already false.

describe("renderInspector — the sample-rate warning card's preference", () => {
  const model = getModel("URX44V");

  /** CH 5/6 tapped to a USB out with its Ducker on, at 192 kHz: both cards up, and the
   *  selection is the stereo channel whose EQ the rate disables. */
  const bothCards = (): Plan => {
    const plan: Plan = { ...tapped(), sampleRate: 192_000 };
    plan.nodeParams[DUCKER] = { ...plan.nodeParams[DUCKER], duckerOn: true };
    return plan;
  };
  /** The EQ section's locked tooltip, which the disabled toggle's row carries. */
  const eqLock = (): string | undefined =>
    sectionByTitle(t().inspector.eqOn)?.querySelector<HTMLElement>(".sec-body .param")?.title;

  it("drops the card with the warning preference off", () => {
    // The positive control: a rate that has something to say, so the assertions below are
    // the preference and not a plan whose card was never going to be drawn.
    renderInspector(panel, model, bothCards(), nodeSel(HOST), act);
    expect(panel.textContent).toContain(t().warning.title);
    expect(panel.textContent).toContain(t().warning.stereoEq);
    expect(panel.textContent).toContain(t().warning.duckerTitle);
    expect(eqLock()).toBe(t().inspector.eqRateLocked);

    updateSettings({ warnRate: false });
    renderInspector(panel, model, bothCards(), nodeSel(HOST), act);
    expect(panel.textContent).not.toContain(t().warning.title);
    expect(panel.textContent).not.toContain(t().warning.stereoEq);
    expect(panel.textContent).toContain(t().warning.duckerTitle); // the other switch stands
    expect(eqLock()).toBe(t().inspector.eqRateLocked); // and so does the lock it named
  });
});

// What a screen reader is given: every control named by its row's label (a two-button pair
// as a group the label names), which button of a pair is pressed, each colour swatch named
// the way the unit's own picker names it, and a snapped slider's value as the value it
// stands for rather than its grid position.
describe("names and states a screen reader is given", () => {
  /** The name a control's attributes give it: aria-labelledby's referents, else
   *  aria-label, else its own text. */
  const nameOf = (el: Element): string => {
    const by = el.getAttribute("aria-labelledby");
    if (by)
      return by
        .split(/\s+/)
        .map((ref) => document.getElementById(ref)?.textContent ?? "")
        .join(" ")
        .trim();
    return (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
  };

  it.each(MODEL_IDS)("names every control, and presses one button of every pair, on %s", (id) => {
    const model = getModel(id);
    const plan = defaultPlan(id);
    const selections: Selection[] = [
      ...model.nodes.map((n) => nodeSel(n.id)),
      ...plan.connections.map((c) => connSel(c.from, c.to)),
    ];
    let pairs = 0;
    for (const sel of selections) {
      const host = document.createElement("div");
      document.body.append(host);
      renderInspector(host, model, plan, sel, actions());
      const where = JSON.stringify(sel);
      for (const c of host.querySelectorAll("input, select, button"))
        expect(nameOf(c), `${where}: ${c.outerHTML.slice(0, 80)}`).not.toBe("");
      for (const g of host.querySelectorAll(".toggle")) {
        pairs++;
        expect(g.getAttribute("role"), where).toBe("group");
        expect(nameOf(g), `${where}: a pair's group`).not.toBe("");
        const pressed = [...g.querySelectorAll("button")].map((b) => b.getAttribute("aria-pressed"));
        expect(
          pressed.filter((p) => p === "true"),
          `${where}: ${pressed}`,
        ).toHaveLength(1);
        expect(
          pressed.every((p) => p === "true" || p === "false"),
          where,
        ).toBe(true);
      }
      host.remove();
    }
    // The positive control: the sweep met pairs at all.
    expect(pairs).toBeGreaterThan(10);
  });

  it("moves the pressed state with a click on a pair", () => {
    renderInspector(panel, getModel("URX44V"), defaultPlan("URX44V"), nodeSel("ch1"), act);
    const pair = panel.querySelector<HTMLElement>('.param[data-param-label="+48V"] .toggle')!;
    const [on, off] = [...pair.querySelectorAll("button")];
    const before = on.getAttribute("aria-pressed");
    (before === "true" ? off : on).click();
    expect(on.getAttribute("aria-pressed")).toBe(before === "true" ? "false" : "true");
    expect(off.getAttribute("aria-pressed")).toBe(before === "true" ? "true" : "false");
  });

  it("names each colour swatch the way the unit does and presses the chosen one", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeColors = { ...plan.nodeColors, ch1: COLOR_PALETTE[8].hex };
    renderInspector(panel, getModel("URX44V"), plan, nodeSel("ch1"), act);
    const strip = panel.querySelector(".swatches")!;
    expect(strip.getAttribute("role")).toBe("group");
    expect(nameOf(strip)).toBe(t().inspector.color);
    const swatches = [...strip.querySelectorAll("button.swatch")];
    expect(swatches.map((s) => s.getAttribute("aria-label"))).toEqual([
      "Off",
      "Blue",
      "Orange",
      "Yellow",
      "Purple",
      "Cyan",
      "Magenta",
      "Red",
      "Green",
      "LtGreen",
      "White",
    ]);
    expect(swatches.map((s) => s.getAttribute("aria-pressed"))).toEqual(swatches.map((_, i) => String(i === 9)));
  });

  it("keeps the colour names in the palette's order", () => {
    // The broker's table names one entry Light Green where the unit prints LtGreen; every
    // other name is the same word, so the two lists line up entry by entry.
    expect(colorNames(t()).map((n) => n.replace(/^Lt/, "Light "))).toEqual(COLOR_PALETTE.map((c) => c.name));
  });

  it("gives a send's level the level as its value, not the grid position", () => {
    const plan = defaultPlan("URX44V");
    const send = plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.stereo:in")!;
    renderInspector(panel, getModel("URX44V"), plan, connSel(send.from, send.to), act);
    const row = panel.querySelector<HTMLElement>(`.param[data-param-label="${t().inspector.level}"]`)!;
    const slider = row.querySelector<HTMLInputElement>('input[type="range"]')!;
    const readout = () => row.querySelector(".param-val")!.textContent;
    expect(nameOf(slider)).toBe(t().inspector.level);
    expect(slider.getAttribute("aria-valuetext")).toBe(readout());
    slider.value = String(Number(slider.value) + 1);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(slider.getAttribute("aria-valuetext")).toBe(readout());
    expect(slider.getAttribute("aria-valuetext")).not.toBe(slider.value);
  });
});

// Above 96 kHz the FX2 bus is gone: a send into it or out of it, and the bus's own switch and
// effect, show their values and take no edit, with the reason on screen. 96 kHz is the control.
describe("FX2 above 96 kHz", () => {
  const u44v = getModel("URX44V");
  const panel = (plan: Plan, sel: Selection): HTMLElement => {
    const el = document.createElement("div");
    renderInspector(el, u44v, plan, sel, actions());
    return el;
  };
  const controls = (el: HTMLElement): HTMLInputElement[] => [
    ...el.querySelectorAll<HTMLInputElement>(".param button, .param select, .param input"),
  ];

  it.each([
    ["into it", "ch1:out", "bus.fx2:in"],
    ["out of it", "bus.fx2:out", "bus.mix1:in"],
  ])("holds a send %s", (_what, from, to) => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    const el = panel(plan, connSel(from, to));
    expect(el.textContent).toContain(t().inspector.fx2RateLocked);
    expect(controls(el).length).toBeGreaterThan(0);
    for (const c of controls(el)) expect(c.disabled, c.outerHTML).toBe(true);
    plan.sampleRate = 96000;
    const live = panel(plan, connSel(from, to));
    expect(live.textContent).not.toContain(t().inspector.fx2RateLocked);
    expect(
      controls(live).some((c) => !c.disabled),
      "live at 96 kHz",
    ).toBe(true);
  });

  it("holds the bus's own switch and its effect type", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    const el = panel(plan, nodeSel("bus.fx2"));
    const select = el.querySelector<HTMLSelectElement>(".param select")!;
    expect(select.disabled).toBe(true);
    const onButtons = [...el.querySelectorAll<HTMLButtonElement>(".param button")].filter((b) =>
      b.closest(".param")?.textContent?.includes(t().inspector.channelOn),
    );
    expect(onButtons.length).toBeGreaterThan(0);
    for (const b of onButtons) expect(b.disabled).toBe(true);
    plan.sampleRate = 96000;
    expect(panel(plan, nodeSel("bus.fx2")).querySelector<HTMLSelectElement>(".param select")!.disabled).toBe(false);
  });
});
