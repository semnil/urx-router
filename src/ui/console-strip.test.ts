// @vitest-environment jsdom

// The CONSOLE strip's own controls: the main fader, the head's rotary knobs, the INS
// FX chip, and what a STEREO-linked pair does to all three. The SENDS rack and the two
// popovers are in console-sends.test.ts; the meter carry-over across a rebuild is in
// console.test.ts.
//
// The main fader differs from a rack column in one way that matters here: a press that
// lands OFF its cap is SEEDED — the value jumps to where the pointer landed, before any
// movement — so a case about that half must not reuse the rack's "nothing until the
// threshold" shape. A press on the cap is the other half, and writes nothing.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chips, consoleHost, dragY, key, wheel, type ConsoleHost } from "./console.test-util";
import type { ConsoleMidiHooks } from "./console";
import { LEVEL_SCALE_TICKS, LEVEL_STEPS_DB } from "../core/levels";
import { tipOf } from "./glyph";
import { sendConnection, setExclusiveConnection } from "../core/plan";
import { BUS_TYPE_FIXED, PAN_BAL_BAL, PAN_BAL_PAN } from "../core/control/params";
import { nodeParamContestPath } from "../core/plan-history";
import {
  COLOR_OFF,
  COLOR_PALETTE,
  INSERT_FX_OPTIONS,
  OUTPUT_INSERT_FX_OPTIONS,
  insertFxSelected,
} from "../core/control/params";
import { insertFxControl, planToCommands } from "../core/control/translate";
import { getModel } from "../models";
import { fxEffectTypes } from "../core/control/fx-effect";
import { insertFxDefaults, insertFxWritableSlots } from "../core/control/insert-fx-effect";
import { defaultPlan } from "../models/initial-state";
import { t } from "../i18n";
import { spoken } from "./glyph";

let h: ConsoleHost;

beforeEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

afterEach(() => {
  h?.restore();
});

/** A channel's main level = its fixed send into STEREO. */
const main = (id: string): number | undefined =>
  sendConnection(h.plan, id, "bus.stereo")?.params?.level as number | undefined;

const learnHooks = (armed: string[] = []): ConsoleMidiHooks => ({
  learnActive: () => true,
  armedId: () => null,
  isMapped: () => false,
  addrOf: () => null,
  arm: (id: string) => void armed.push(id),
});

describe("the main fader", () => {
  it("steps with the Arrow keys and paints the readout", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    const before = main("ch1")!;
    key(r.fader!, "ArrowUp");
    expect(before).toBe(0);
    expect(main("ch1")).toBe(0.4);
    expect(r.readDb!.textContent).toBe("0.40");
    expect(r.fader!.getAttribute("aria-valuenow")).toBe(String(Math.round(main("ch1")!)));
  });

  it("marks the readout off at −∞ and unmarks it on the way back", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    key(r.fader!, "End");
    expect(r.readDb!.classList.contains("off")).toBe(true);
    expect(r.readDb!.textContent).toBe("-∞");
    key(r.fader!, "Home");
    expect(r.readDb!.classList.contains("off")).toBe(false);
  });

  // The same helper as a rack column's: −∞ is the first detent, so the first step up from
  // it is the floor detent and a wheel notch is one Arrow.
  it("steps out of −∞ onto the floor detent", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    key(r.fader!, "End");
    key(r.fader!, "ArrowUp");
    expect(main("ch1")).toBe(-96);
    key(r.fader!, "End");
    wheel(r.fader!, 1);
    expect(main("ch1")).toBe(-96);
  });

  /** Press the fader at a page y, then release without moving. */
  const press = (fader: HTMLElement, clientY: number): void => {
    fader.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY, pointerId: 1 }));
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
  };

  // Seeded, unlike the rack columns: off the cap, the press alone jumps the value to
  // where the pointer landed. A threshold here would make the jump impossible.
  it("jumps to a press that lands off the cap, before any movement", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    const before = main("ch1");
    const changesBefore = h.changes();
    const cap = r.cap!.getBoundingClientRect();
    press(r.fader!, cap.bottom + 40);
    expect(main("ch1")).not.toBe(before);
    expect(h.changes()).toBeGreaterThan(changesBefore);
  });

  // The other half, and the reason the seed became conditional: the cap is a couple of
  // detents tall at this travel, so a press anywhere but its exact centre used to move
  // the level — and reach the unit — before the operator had moved at all.
  it("grabs the cap without moving it", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    const before = main("ch1");
    const changesBefore = h.changes();
    const cap = r.cap!.getBoundingClientRect();
    for (const y of [cap.top, cap.top + cap.height / 2, cap.bottom]) press(r.fader!, y);
    expect(main("ch1")).toBe(before);
    expect(h.changes()).toBe(changesBefore);
  });

  // …and the cap then stays under the pointer: the drag is measured against the cap's
  // own travel — the element's full height — not the groove's 6 px inset, which is what
  // made the two disagree everywhere but mid-travel. 30 px is exactly ten detents at
  // this travel, so the grid snap contributes nothing to the reading.
  it("moves the cap by the distance dragged", () => {
    h = consoleHost();
    const r = h.strip("ch1");
    const pos = (): number => parseFloat(r.cap!.style.getPropertyValue("--pos"));
    const before = pos();
    const height = r.fader!.getBoundingClientRect().height;
    const startY = r.cap!.getBoundingClientRect().top + 1;
    r.fader!.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: startY, pointerId: 1 }),
    );
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: startY + 30, pointerId: 1 }));
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
    expect(pos() - before).toBeCloseTo((30 / height) * 100, 5);
  });

  it("tracks a drag and stops when its own element leaves the document", () => {
    h = consoleHost();
    const fader = h.strip("ch1").fader!;
    fader.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: 100, pointerId: 1 }),
    );
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 70, pointerId: 1 }));
    const moved = main("ch1");

    // A rebuild replaces every strip. The gesture has to end with the element it
    // started on — otherwise the plan keeps taking a drag whose fader is off screen.
    h.view.refresh();
    expect(fader.isConnected).toBe(false);
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 20, pointerId: 1 }));
    expect(main("ch1")).toBe(moved);
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
  });

  // The other end with no pointerup behind it. In Chromium and in the shipping WKWebView, a
  // window that loses the foreground with the button down gets `blur`, no `pointercancel`,
  // and keeps the capture — so the drag went on writing levels to the plan and out to the
  // unit while another application was frontmost. No E2E tier can reproduce the cause
  // (Playwright emulates focus), and the readings here are a plan value and the element's
  // capture, so this is the tier that can hold it either way.
  it("ends a fader drag when the window loses focus, but not when a control inside it does", () => {
    h = consoleHost();
    const fader = h.strip("ch1").fader!;
    fader.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: 100, pointerId: 1 }),
    );
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 70, pointerId: 1 }));
    const moved = main("ch1");

    // An element's own blur reaches the window in the capture phase only, and the drag
    // must survive it: focus moves inside the strip while a press is down.
    fader.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 50, pointerId: 1 }));
    const stillDragging = main("ch1");
    expect(stillDragging).not.toBe(moved);

    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 20, pointerId: 1 }));
    expect(main("ch1")).toBe(stillDragging);

    // And it stays ended when the window comes back with the button still down. The
    // tuning screens' value rows needed a treatment for this (the engine owns their drag
    // and re-acquires it); a drag the view runs itself cannot, since only a fresh
    // `pointerdown` registers the move handler again.
    window.dispatchEvent(new FocusEvent("focus"));
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 5, pointerId: 1 }));
    expect(main("ch1")).toBe(stillDragging);
    // And the capture goes with it: on this end no engine drops it, and one left behind
    // routes the next press for that pointer id to this fader instead of to the control
    // the operator pressed.
    expect(fader.hasPointerCapture(1)).toBe(false);
  });

  // The native context menu takes the release of the press that opened it, so the page
  // hears a right press and then a mouse moving with no button held. That move ends the
  // drag; a move with the button held still drives it.
  it("ends a fader drag at a mouse move with no button held", () => {
    h = consoleHost();
    const fader = h.strip("ch1").fader!;
    const mouse = (type: string, clientY: number, init: PointerEventInit = {}): PointerEvent =>
      new PointerEvent(type, { bubbles: true, cancelable: true, clientY, pointerId: 1, pointerType: "mouse", ...init });
    fader.dispatchEvent(mouse("pointerdown", 100, { button: 2, buttons: 2 }));
    const pressed = main("ch1");
    window.dispatchEvent(mouse("pointermove", 70, { buttons: 2 }));
    const moved = main("ch1");
    expect(moved).not.toBe(pressed);

    window.dispatchEvent(mouse("pointermove", 40, { buttons: 0 }));
    window.dispatchEvent(mouse("pointermove", 10, { buttons: 0 }));
    expect(main("ch1")).toBe(moved);
    expect(fader.hasPointerCapture(1)).toBe(false);
  });

  // The other half of the same registration, and the one nothing else would notice: a
  // drag that ends normally has to stop listening for blurs too. Left registered, every
  // completed drag keeps its closure alive on the window and each later focus loss
  // re-runs all of them — `onEnd` on a knob is `syncPartnerStrip`, i.e. a full re-render
  // per dead gesture, and the detached strip it closes over is never collected.
  // Counted rather than observed through a value: what a leaked listener does on the
  // next blur depends on which control was dragged, and the registration itself is the
  // thing this is about. `listener-scope.test-util` records additions so a suite can
  // take them back; it does not net them off against removals, which is the reading here.
  it("stops listening for a blur once the drag ends", () => {
    h = consoleHost();
    const fader = h.strip("ch1").fader!;
    const realAdd = window.addEventListener;
    const realRemove = window.removeEventListener;
    let armed = 0;
    window.addEventListener = function (this: Window, ...args: Parameters<typeof window.addEventListener>): void {
      if (args[0] === "blur") armed++;
      realAdd.apply(this, args);
    } as typeof window.addEventListener;
    window.removeEventListener = function (this: Window, ...args: Parameters<typeof window.removeEventListener>): void {
      if (args[0] === "blur") armed--;
      realRemove.apply(this, args);
    } as typeof window.removeEventListener;
    try {
      for (const y of [100, 60]) {
        const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: y, pointerId: 1 });
        fader.dispatchEvent(down);
        window.dispatchEvent(new PointerEvent("pointermove", { clientY: y - 30, pointerId: 1 }));
        window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
      }
    } finally {
      window.addEventListener = realAdd;
      window.removeEventListener = realRemove;
    }
    expect(armed).toBe(0);
  });

  it("steps on a wheel notch and resets on a double-click", () => {
    h = consoleHost();
    const fader = h.strip("ch1").fader!;
    const factory = main("ch1")!;
    wheel(fader, 1);
    expect(main("ch1")).toBeGreaterThan(factory);
    fader.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(main("ch1")).toBe(factory);
  });

  it("arms for MIDI instead of moving while learn is on", () => {
    const armed: string[] = [];
    h = consoleHost({ midi: learnHooks(armed) });
    const fader = h.strip("ch1").fader!;
    const before = main("ch1");
    dragY(fader, 40);
    wheel(fader, 1);
    fader.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(main("ch1")).toBe(before);
    expect(armed.length).toBeGreaterThan(0);
  });

  // STREAMING is meter-only: no fader to wire, and nothing downstream may assume one.
  it("wires nothing on a meter-only strip", () => {
    h = consoleHost();
    const stream = h.strip("bus.stream");
    expect(stream.fader).toBeUndefined();
    expect(stream.root.classList.contains("meter-only")).toBe(true);
    expect(stream.readMtr).toBeTruthy();
  });
});

describe("the main level's three homes", () => {
  // A channel's main level lives on its fixed STEREO send; a fader-only node keeps it
  // in nodeParams.level; the oscillator keeps it under nodeParams.osc. One fader, three
  // places — and the getter and setter have to agree about which.
  it("writes a fader-only node's level onto nodeParams", () => {
    h = consoleHost();
    expect(h.plan.nodeParams["bus.mon1"]?.level).toBe(0);
    key(h.strip("bus.mon1").fader!, "ArrowDown");
    expect(h.plan.nodeParams["bus.mon1"]?.level).toBeLessThan(0);
  });

  // The oscillator has no fader at all — its strip is meter-only and a LEVEL knob
  // stands in, with the ON/OFF on the scribble power LED. So its level is reached
  // through the knob, and a case written against `.fader` here would be asserting on
  // a control that does not exist.
  it("writes the oscillator's level under nodeParams.osc, through its LEVEL knob", () => {
    h = consoleHost();
    const r = h.strip("bus.osc");
    expect(r.fader).toBeUndefined();
    expect(r.root.classList.contains("meter-only")).toBe(true);
    expect(r.root.classList.contains("inactive")).toBe(true); // ships off

    const before = h.plan.nodeParams["bus.osc"]?.osc?.level ?? -14;
    key(r.root.querySelector<HTMLElement>(".con-gain .con-knob")!, "ArrowUp");
    expect(h.plan.nodeParams["bus.osc"]?.osc?.level).toBeGreaterThan(before);
    expect(h.plan.nodeParams["bus.osc"]?.level).toBeUndefined(); // not onto the plain level
  });

  it("writes a channel's level onto its fixed STEREO send", () => {
    h = consoleHost();
    key(h.strip("ch1").fader!, "ArrowDown");
    expect(main("ch1")).toBeLessThan(0);
    expect(h.plan.nodeParams["ch1"]?.level).toBeUndefined(); // NOT onto nodeParams
  });
});

describe("a head knob", () => {
  const knobOf = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-gain .con-knob")!;

  it("steps with either arrow axis and shows the formatted value", () => {
    h = consoleHost();
    const knob = knobOf("ch1");
    const before = Number(knob.getAttribute("aria-valuenow"));
    key(knob, "ArrowRight");
    const up = Number(knob.getAttribute("aria-valuenow"));
    expect(up).toBeGreaterThan(before);
    key(knob, "ArrowLeft");
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(before);
    key(knob, "ArrowUp");
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(up);
    key(knob, "ArrowDown");
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(before);
  });

  it("leaves a key it does not handle to the browser", () => {
    h = consoleHost();
    const e = key(knobOf("ch1"), "Tab");
    expect(e.defaultPrevented).toBe(false);
  });

  it("rotates its indicator with the value", () => {
    h = consoleHost();
    const knob = knobOf("ch1");
    const before = knob.style.getPropertyValue("--rot");
    key(knob, "ArrowRight");
    expect(knob.style.getPropertyValue("--rot")).not.toBe(before);
    expect(knob.style.getPropertyValue("--rot")).toMatch(/deg$/);
  });

  it("clamps at both ends rather than running past them", () => {
    h = consoleHost();
    const knob = knobOf("ch1");
    for (let i = 0; i < 200; i++) key(knob, "ArrowUp");
    const top = Number(knob.getAttribute("aria-valuenow"));
    key(knob, "ArrowUp");
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(top);

    for (let i = 0; i < 400; i++) key(knob, "ArrowDown");
    const bottom = Number(knob.getAttribute("aria-valuenow"));
    key(knob, "ArrowDown");
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(bottom);
    expect(bottom).toBeLessThan(top);
  });

  it("steps on a wheel notch and resets on a double-click", () => {
    h = consoleHost();
    const knob = knobOf("ch1");
    const factory = Number(knob.getAttribute("aria-valuenow"));
    wheel(knob, 1);
    expect(Number(knob.getAttribute("aria-valuenow"))).toBeGreaterThan(factory);
    knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(factory);
  });

  it("moves on a drag, upward for upward", () => {
    h = consoleHost();
    const knob = knobOf("ch1");
    const before = Number(knob.getAttribute("aria-valuenow"));
    dragY(knob, 40);
    expect(Number(knob.getAttribute("aria-valuenow"))).toBeGreaterThan(before);
  });

  // Shift rebases both anchors, so entering fine mode mid-drag never jumps the value.
  // The observable is that the same pixels move it less, not the rebase itself.
  //
  // Only a knob that declares a `fine` step has a fine mode at all: the STREAMING delay
  // knob is the one that does, and the channel gain is not. Run on a knob without one,
  // this case compares a value to itself and passes for nothing.
  it("moves a shorter distance in fine mode", () => {
    h = consoleHost();
    const knob = h.strip("bus.stream").root.querySelector<HTMLElement>(".con-gain.has-fine .con-knob")!;
    const start = Number(knob.getAttribute("aria-valuenow"));
    dragY(knob, 30);
    const coarse = Number(knob.getAttribute("aria-valuenow")) - start;
    knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(start);

    dragY(knob, 30, { shift: true });
    const fine = Number(knob.getAttribute("aria-valuenow")) - start;
    expect(fine).toBeGreaterThan(0);
    expect(fine).toBeLessThan(coarse);
  });

  // Flipping Shift mid-drag rebases both anchors, so the value does not jump — it
  // simply starts mapping at the other rate from where it stood. The rebase costs
  // that one move, which is the observable.
  it("does not jump when fine mode is entered mid-drag", () => {
    h = consoleHost();
    const knob = h.strip("bus.stream").root.querySelector<HTMLElement>(".con-gain.has-fine .con-knob")!;
    knob.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: 100, pointerId: 1 }),
    );
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 70, pointerId: 1 }));
    const coarse = Number(knob.getAttribute("aria-valuenow"));

    // The move that flips Shift only rebases: same pixel position, same value.
    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 70, shiftKey: true, pointerId: 1 }));
    expect(Number(knob.getAttribute("aria-valuenow"))).toBe(coarse);

    window.dispatchEvent(new PointerEvent("pointermove", { clientY: 60, shiftKey: true, pointerId: 1 }));
    expect(Number(knob.getAttribute("aria-valuenow"))).toBeGreaterThan(coarse);
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
  });

  // The TIME knob moves the way the unit's own Delay Time knob does: a key or a wheel notch
  // moves 1.00 ms and keeps the hundredths (45.86 -> 46.86), the fine (Shift) step moves
  // 0.02 ms, and neither rounds — a held odd centi-ms stays odd (3.41 -> 4.41 -> 3.41 and
  // 3.41 -> 3.43 -> 3.41 on the unit). The ends stop at 1.00 and 1000.00 ms. On-grid whole
  // values are the control: they step one millisecond either way.
  it("moves the TIME knob 1.00 ms keeping the hundredths, and 0.02 ms in fine mode", () => {
    h = consoleHost();
    const time = (): number | undefined => h.plan.nodeParams["bus.stream"]?.delay?.time;
    const knob = (): HTMLElement =>
      h.strip("bus.stream").root.querySelector<HTMLElement>(".con-gain.has-fine .con-knob")!;
    const from = (v: number): HTMLElement => {
      const np = (h.plan.nodeParams["bus.stream"] ??= {});
      np.delay = { ...np.delay, time: v };
      h.view.refresh();
      return knob();
    };

    key(from(12), "ArrowDown");
    expect(time()).toBe(11);
    key(from(12), "ArrowUp");
    expect(time()).toBe(13);

    key(from(45.86), "ArrowUp");
    expect(time()).toBe(46.86);
    key(from(45.86), "ArrowDown");
    expect(time()).toBe(44.86);
    wheel(from(45.86), 1);
    expect(time()).toBe(46.86);
    wheel(from(45.86), -1);
    expect(time()).toBe(44.86);
    key(from(45.86), "ArrowUp", { shiftKey: true });
    expect(time()).toBe(45.88);
    key(from(45.86), "ArrowDown", { shiftKey: true });
    expect(time()).toBe(45.84);

    key(from(3.41), "ArrowUp");
    expect(time()).toBe(4.41);
    key(knob(), "ArrowDown");
    expect(time()).toBe(3.41);
    key(from(3.41), "ArrowUp", { shiftKey: true });
    expect(time()).toBe(3.43);
    key(knob(), "ArrowDown", { shiftKey: true });
    expect(time()).toBe(3.41);
    key(from(45.87), "ArrowUp");
    expect(time()).toBe(46.87);
    wheel(from(45.87), -1);
    expect(time()).toBe(44.87);

    key(from(999.5), "ArrowUp");
    expect(time()).toBe(1000);
    key(from(1.5), "ArrowDown");
    expect(time()).toBe(1);
    key(from(1000), "ArrowUp");
    expect(time()).toBe(1000);
    key(from(1), "ArrowDown", { shiftKey: true });
    expect(time()).toBe(1);

    // The double-click still resets to the factory value.
    from(45.86).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(time()).toBe(defaultPlan("URX44V").nodeParams["bus.stream"]?.delay?.time);
  });

  // A drag keeps its own mapping (the full range over 150 px coarse, one fine step per pixel
  // in fine mode) and lands on the 0.02 ms grid in both.
  it("lands a TIME knob drag on the 0.02 ms grid", () => {
    h = consoleHost();
    const knob = h.strip("bus.stream").root.querySelector<HTMLElement>(".con-gain.has-fine .con-knob")!;
    const time = (): number => h.plan.nodeParams["bus.stream"]!.delay!.time!;
    const onGrid = (v: number): boolean => Math.abs(v * 50 - Math.round(v * 50)) < 1e-6;
    for (const [dy, shift] of [
      [1, false],
      [7, false],
      [3, true],
      [11, true],
    ] as const) {
      knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      dragY(knob, dy, { shift });
      expect(time(), `${dy} px${shift ? " fine" : ""}`).toBeGreaterThan(1);
      expect(onGrid(time()), `${time()} after ${dy} px${shift ? " fine" : ""}`).toBe(true);
    }
    knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    dragY(knob, 1);
    // One pixel coarse is the range over 150 px, 6.66 ms, on the grid at 7.66 ms.
    expect(time()).toBe(7.66);
  });

  // A knob with no grid of its own snaps a key or a wheel notch in the direction of travel:
  // from a value between two step points the next point that way, never the nearest one past
  // it. The OSCILLATOR LEVEL knob steps 1 dB; on-grid values are the control.
  it("steps a knob with no grid to the adjacent step point from a value between two", () => {
    h = consoleHost();
    const level = (): number | undefined => h.plan.nodeParams["bus.osc"]?.osc?.level;
    const from = (v: number): HTMLElement => {
      const np = (h.plan.nodeParams["bus.osc"] ??= {});
      np.osc = { ...np.osc, level: v };
      h.view.refresh();
      return h.strip("bus.osc").root.querySelector<HTMLElement>(".con-gain .con-knob")!;
    };

    key(from(-14), "ArrowDown");
    expect(level()).toBe(-15);
    key(from(-14), "ArrowUp");
    expect(level()).toBe(-13);
    key(from(-14.34), "ArrowDown");
    expect(level()).toBe(-15);
    key(from(-14.34), "ArrowUp");
    expect(level()).toBe(-14);
    key(from(-14.6), "ArrowUp");
    expect(level()).toBe(-14);
    key(from(-14.6), "ArrowDown");
    expect(level()).toBe(-15);
    wheel(from(-14.34), -1);
    expect(level()).toBe(-15);
  });

  it("arms for MIDI instead of moving while learn is on", () => {
    const armed: string[] = [];
    h = consoleHost({ midi: learnHooks(armed) });
    const knob = knobOf("ch1");
    const before = knob.getAttribute("aria-valuenow");
    dragY(knob, 40);
    wheel(knob, 1);
    knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(knob.getAttribute("aria-valuenow")).toBe(before);
    expect(armed.length).toBeGreaterThan(0);
  });
});

// aria-valuenow is a number the slider role reads against a range, and without one the range
// is 0..100: a −8 dB gain, a fader at −96 dB and a pan at L10 all read as 0 there. Each
// slider carries its own range with its value inside it, and a valuetext that says what its
// face says — which is also what tells −∞ from the floor detent, and the detents either side
// of 0 dB from each other, where the rounded number is one value for both.
describe("what each slider exposes", () => {
  it("carries its own range with its value inside it, and a valuetext", () => {
    h = consoleHost();
    h.strip("ch1").root.querySelector<HTMLButtonElement>(".con-panbtn")!.click(); // the SEND PAN knobs too
    const sliders = [...h.host.querySelectorAll<HTMLElement>('[role="slider"]')];
    const kinds = new Set(sliders.map((s) => s.classList[0]));
    expect([...kinds].sort(), "every kind of slider is in the sample").toEqual(["con-fader", "con-knob", "con-vfad"]);
    expect(
      sliders.some((s) => s.closest(".con-spop")),
      "a SEND PAN knob is in the sample",
    ).toBe(true);
    for (const s of sliders) {
      const what = `${s.className} "${s.getAttribute("aria-label")}"`;
      for (const attr of ["aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-valuetext"])
        expect(s.getAttribute(attr), `${what} ${attr}`).toBeTruthy();
      const now = Number(s.getAttribute("aria-valuenow"));
      expect(Number(s.getAttribute("aria-valuemin")), what).toBeLessThanOrEqual(now);
      expect(now, what).toBeLessThanOrEqual(Number(s.getAttribute("aria-valuemax")));
    }
  });

  it("reads the main fader's −∞ apart from the floor, and the detents either side of 0 dB apart", () => {
    h = consoleHost();
    const text = (): string | null => h.strip("ch1").fader!.getAttribute("aria-valuetext");
    key(h.strip("ch1").fader!, "End");
    expect(text()).toBe("off (-∞)");
    key(h.strip("ch1").fader!, "ArrowUp");
    expect(text()).toBe("-96.0 dB");

    const c = sendConnection(h.plan, "ch1", "bus.stereo")!;
    c.params = { ...c.params, level: -1.2 };
    h.view.refresh();
    const seen: Array<string | null> = [];
    for (let i = 0; i < 3; i++) {
      key(h.strip("ch1").fader!, "ArrowUp");
      seen.push(text());
    }
    expect(seen).toEqual(["-0.40 dB", "0.00 dB", "0.40 dB"]);
    expect(text(), "the readout's own text, with its unit").toBe(h.strip("ch1").readDb!.textContent + " dB");
  });

  it("reads a knob as its face prints it", () => {
    h = consoleHost();
    const box = [...h.strip("ch1").root.querySelectorAll<HTMLElement>(".con-gain")].find(
      (b) => b.querySelector(".con-knob")?.getAttribute("aria-label") === "PAN",
    )!;
    const knob = box.querySelector<HTMLElement>(".con-knob")!;
    for (let i = 0; i < 10; i++) key(knob, "ArrowLeft");
    expect(knob.getAttribute("aria-valuenow")).toBe("-10");
    expect(knob.getAttribute("aria-valuetext")).toBe("L10");
    expect(box.querySelector(".val")!.textContent).toBe("L10");
  });
});

// Every strip repeats the same controls under the same names — MUTE, PAN, an "FX 1" send
// fader — so the strip root is a group named by its node, which is what says which channel
// one of them belongs to when it is reached any way other than a Tab walk from the scribble.
describe("the strip root", () => {
  it("is a group named by its node, meter-only strips included", () => {
    h = consoleHost();
    const strips = [...h.host.querySelectorAll<HTMLElement>(".con-strip")];
    expect(
      strips.some((s) => s.classList.contains("meter-only")),
      "a meter-only strip is in the sample",
    ).toBe(true);
    for (const s of strips) {
      const name = s.querySelector(".con-scribble .name .txt")!.textContent;
      expect(s.getAttribute("role"), name ?? "").toBe("group");
      expect(s.getAttribute("aria-label"), "named by the spoken form of its printed name").toBe(spoken(name ?? ""));
    }
    // The main fader carries the same name, which is the channel the group says.
    expect(h.strip("ch1").root.getAttribute("aria-label")).toBe(h.strip("ch1").fader!.getAttribute("aria-label"));
  });
});

describe("a device-locked knob", () => {
  // A FIXED MIX bus locks its send pan. The knob still paints the value — hiding
  // it would read as "this send has no pan" — but takes no input at all, from any of
  // the four routes.
  it("paints its value and refuses every input route", () => {
    h = consoleHost();
    (h.plan.nodeParams["bus.mix1"] ??= {}).busType = BUS_TYPE_FIXED;
    h.view.refresh();
    h.strip("ch1").root.querySelector<HTMLButtonElement>(".con-panbtn")!.click();

    const knob = h.host.querySelector<HTMLElement>(".con-spop .pcol .con-knob")!;
    expect(knob.classList.contains("readonly")).toBe(true);
    expect(knob.getAttribute("aria-disabled")).toBe("true");
    expect(tipOf(knob)).toBeTruthy();
    expect(knob.tabIndex).toBe(-1);
    expect(knob.getAttribute("aria-valuenow")).toBeTruthy(); // painted, not blank

    const before = knob.getAttribute("aria-valuenow");
    key(knob, "ArrowRight");
    wheel(knob, 1);
    dragY(knob, 30);
    knob.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(knob.getAttribute("aria-valuenow")).toBe(before);
  });
});

describe("the INS FX chip", () => {
  const chipOf = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-ifxface")!;
  const openerOf = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-ifxopen")!;
  /** The popover's rows, by the name each one carries. */
  const popRows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
  const popRow = (label: string): HTMLElement => popRows().find((r) => r.querySelector(".nm")?.textContent === label)!;
  /** Open the type popover from a strip's disclosure and pick one effect by name. */
  const pick = (id: string, label: string): void => {
    openerOf(id).click();
    popRow(label).click();
  };

  // The face is a bypass and only a bypass. Holding nothing there is nothing to bypass,
  // so pressing it opens the type list instead of choosing an effect on the operator's
  // behalf — a selector write refills the unit's engine array with that type's defaults
  // and cannot be undone, which is not a thing a press should do by itself.
  it("opens the type popover instead of selecting, on a strip holding nothing", () => {
    h = consoleHost();
    const np = (h.plan.nodeParams["ch1"] ??= {});
    expect(insertFxSelected(np)).toBe(false);
    chipOf("ch1").click();
    expect(insertFxSelected(h.plan.nodeParams["ch1"]!)).toBe(false);
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden).toBe(false);
    // …and the disclosure beside it opens the same one.
    expect(openerOf("ch1").getAttribute("aria-haspopup")).toBe("menu");
  });

  // Both halves of the pair say which of the three states the strip is in, and they say
  // it without colour: a dashed face and a `+` for nothing held, a solid face and a `▸`
  // once something is.
  it("marks a vacant strip apart from one holding a bypassed effect", () => {
    h = consoleHost();
    expect(chipOf("ch1").classList.contains("vacant")).toBe(true);
    expect(openerOf("ch1").textContent).toBe("+");

    pick("ch1", "Clean");
    expect(chipOf("ch1").classList.contains("vacant")).toBe(false);
    expect(openerOf("ch1").textContent).toBe("▸");
    expect(chipOf("ch1").getAttribute("aria-pressed")).toBe("true");

    chipOf("ch1").click(); // bypass: still held, still solid, still ▸
    expect(chipOf("ch1").getAttribute("aria-pressed")).toBe("false");
    expect(chipOf("ch1").classList.contains("vacant")).toBe(false);
    expect(openerOf("ch1").textContent).toBe("▸");
  });

  // Selecting engages, the way the unit does on a selector write; the face then bypasses
  // and restores without touching the selection.
  it("keeps the selection across an off/on", () => {
    h = consoleHost();
    pick("ch1", "Clean");
    const chosen = h.plan.nodeParams["ch1"]!.insertFx;
    expect(insertFxSelected(h.plan.nodeParams["ch1"]!)).toBe(true);
    expect(h.plan.nodeParams["ch1"]!.insertFxOn).toBe(true);

    chipOf("ch1").click();
    expect(h.plan.nodeParams["ch1"]!.insertFxOn).toBe(false);
    expect(h.plan.nodeParams["ch1"]!.insertFx).toBe(chosen); // still selected, bypassed

    chipOf("ch1").click();
    expect(h.plan.nodeParams["ch1"]!.insertFxOn).toBe(true);
    expect(h.plan.nodeParams["ch1"]!.insertFx).toBe(chosen);
  });

  // No Effect is an entry like any other and is never disabled: it is how a strip gives
  // a slot back, and it has to work from the states where nothing else can be picked.
  it("releases the effect and the slot through No Effect", () => {
    h = consoleHost();
    pick("ch1", "Clean");
    expect(insertFxSelected(h.plan.nodeParams["ch1"]!)).toBe(true);

    pick("ch1", "No Effect");
    expect(insertFxSelected(h.plan.nodeParams["ch1"]!)).toBe(false);
    expect(h.plan.nodeParams["ch1"]!.insertFxOn).toBe(false);
    expect(chipOf("ch1").classList.contains("vacant")).toBe(true);
    expect(openerOf("ch1").textContent).toBe("+");
  });

  // The slot is device-wide, so what one strip takes another cannot — said on the entry
  // itself rather than by leaving it absent.
  it("greys an effect another strip is holding, and names why", () => {
    h = consoleHost();
    pick("ch1", "Clean");
    openerOf("ch2").click();
    const taken = popRow("Clean");
    expect(taken.classList.contains("off")).toBe(true);
    expect(taken.getAttribute("aria-disabled")).toBe("true");
    expect(taken.title).toBe(t().inspector.insFxSlotLocked);
    // …and No Effect beside it is still live.
    expect(popRow("No Effect").classList.contains("off")).toBe(false);
  });

  // A STEREO-linked MONO IN pair may hold a compander and nothing else — the guitar amps
  // and Pitch Fix are mono-channel effects. Said on the entries themselves, with their own
  // reason: the slot sentence would tell the operator to go and release something, which
  // releases nothing here.
  it("greys the mono-only effects on a STEREO-linked pair, and names why", () => {
    h = consoleHost();
    h.plan.nodeParams["ch1"] = { ...h.plan.nodeParams["ch1"], stereoLink: true };
    h.view.refresh();
    openerOf("ch1").click();
    for (const label of ["Clean", "Crunch", "Lead", "Drive", "Pitch Fix"]) {
      const row = popRow(label);
      expect(row.classList.contains("off"), label).toBe(true);
      expect(row.getAttribute("aria-disabled"), label).toBe("true");
      expect(row.title, label).toBe(t().inspector.insFxLinkLocked);
      expect(row.querySelector(".why")?.textContent, label).toBe(t().console.insFxMonoOnly);
    }
    for (const label of ["Compander-H", "Compander-S", "No Effect"]) {
      expect(popRow(label).classList.contains("off"), label).toBe(false);
    }
  });

  // The face beside the disclosure carries a reason only where ONE sentence is true of the
  // whole menu. A STEREO-linked pair whose menu is empty never is: it is empty exactly when
  // the companders are held by another node, so five entries are refused for Signal Type and
  // two are in use, and each of the app's two sentences says something false about the
  // other's entries. The row-by-row reasons in the popover are where that state is read.
  it("says nothing on a vacant chip whose menu is refused for two reasons at once", () => {
    h = consoleHost();
    const face = (): HTMLElement => h.strip("ch1").root.querySelector<HTMLElement>(".con-ifxface")!;
    h.plan.nodeParams["ch1"] = { ...h.plan.nodeParams["ch1"], stereoLink: true };
    h.view.refresh();
    // Linked with the compander slot free: two entries are still takeable, so there is no
    // "nothing can be taken" to explain in the first place.
    expect(face().title).toBe("");

    pick("ch3", "Compander-H");
    expect(face().classList.contains("vacant"), "CH 1 still holds nothing").toBe(true);
    expect(face().title, "neither sentence is true of this menu").toBe("");
    expect(h.strip("ch2").root.querySelector<HTMLElement>(".con-ifxface")!.title).toBe("");
    // The face still opens the list, which is what carries the per-row reasons — without
    // this the case above is satisfied by a strip that says nothing AND offers nothing.
    openerOf("ch1").click();
    expect(popRow("Clean").querySelector(".why")?.textContent).toBe(t().console.insFxMonoOnly);
    expect(popRow("Compander-H").querySelector(".why")?.textContent).toBe(t().console.insFxInUse);
  });

  // The positive control, and it takes a different arrangement rather than the same one
  // unlinked: with the pair apart CH 1 still has the five mono-only effects, so its menu is
  // not empty at all. Emptying an UNLINKED strip's menu means holding all three families
  // elsewhere — and THAT menu has one true sentence, so the reason comes back.
  it("keeps the slot reason where every entry is held by another node", () => {
    h = consoleHost();
    pick("ch2", "Clean");
    pick("ch3", "Pitch Fix");
    pick("ch4", "Compander-H");
    const face = h.strip("ch1").root.querySelector<HTMLElement>(".con-ifxface")!;
    expect(face.classList.contains("vacant")).toBe(true);
    expect(face.title).toBe(t().inspector.insFxSlotLocked);
  });

  // The same compound shape without a pair in it, which the app has had all along: at
  // 96 kHz Pitch Fix is over its own ceiling while the amps and companders are merely held,
  // so "every insert effect is in use" is false about Pitch Fix. Not a STEREO case at all —
  // the rule is about the menu, not about the link.
  it("says nothing where a rate ceiling and a held slot empty the menu together", () => {
    h = consoleHost();
    pick("ch2", "Clean");
    pick("ch3", "Compander-H");
    h.plan.sampleRate = 96000;
    h.view.refresh();
    const face = h.strip("ch1").root.querySelector<HTMLElement>(".con-ifxface")!;
    expect(face.classList.contains("vacant")).toBe(true);
    expect(face.title).toBe("");
  });

  // The screen shows what is selected, so there is nothing for it to show until something
  // is — and a bypassed or rate-stopped effect is still an effect to tune.
  it("offers the tuning screen only once an effect is held", () => {
    h = consoleHost();
    openerOf("ch1").click();
    const launcher = (): HTMLElement => document.querySelector<HTMLElement>(".con-ifxpop .iopen")!;
    expect(launcher().classList.contains("off")).toBe(true);
    expect(launcher().getAttribute("aria-disabled")).toBe("true");

    popRow("Clean").click();
    openerOf("ch1").click();
    expect(launcher().classList.contains("off")).toBe(false);
    expect(launcher().getAttribute("aria-disabled")).toBeNull();
  });

  // A plan can hold an insert-FX value the node's own control does not carry: a file, a
  // `?plan=` link and a device read all land one, and the loader gates none of them. The
  // emit path turns it into No Effect and writes neither the engine array nor the bypass,
  // so a chip driven from the raw plan value reports a strip as bypassing an effect that
  // never reaches the unit — and pressing it writes a bypass nothing will ever send.
  describe.each([
    ["a channel holding an OUTPUT-only effect", "ch1", "M.B.Comp", OUTPUT_INSERT_FX_OPTIONS],
    ["a bus holding a CHANNEL-only effect", "bus.mix1", "Pitch Fix", INSERT_FX_OPTIONS],
  ])("%s", (_name, id, label, options) => {
    const load = (): void => {
      const plan = defaultPlan("URX44V");
      plan.sampleRate = 48000;
      plan.nodeParams[id] = {
        ...plan.nodeParams[id],
        insertFx: options.find((o) => o.label === label)!.value,
        insertFxOn: true,
      };
      h = consoleHost({ plan });
    };

    it("reads VACANT, the way No Effect does", () => {
      load();
      // Not merely unlit: the face says the strip holds nothing, which is what the emit
      // path will act on, and the disclosure offers a choice rather than a way in. It is
      // announced as a menu button and NOT as an unpressed switch — there is no insert
      // here to be in or out, and saying "not pressed" would describe one that is out.
      expect(chipOf(id).classList.contains("vacant")).toBe(true);
      expect(chipOf(id).getAttribute("aria-pressed")).toBeNull();
      expect(chipOf(id).getAttribute("aria-haspopup")).toBe("menu");
      expect(openerOf(id).textContent).toBe("+");
    });

    it("takes a real effect through the popover, instead of writing a bypass", () => {
      load();
      const stale = h.plan.nodeParams[id]!.insertFx;
      // Nothing is marked as held, because the value the emit path sees is No Effect.
      openerOf(id).click();
      expect(
        popRows()
          .filter((r) => r.classList.contains("active"))
          .map((r) => r.querySelector(".nm")!.textContent),
      ).toEqual(["No Effect"]);
      popRows()
        .find((r) => !r.classList.contains("off") && r.querySelector(".nm")!.textContent !== "No Effect")!
        .click();
      const now = h.plan.nodeParams[id]!;
      expect(now.insertFx).not.toBe(stale);
      // …from THIS node's own control, asked of the mapping the app itself goes through
      // rather than of the foreign list the stale value came from: the two overlap on the
      // companders, so "not in theirs" passes for a value that is in both and says nothing
      // about where it came from.
      const own = insertFxControl(getModel("URX44V"), id)!.options;
      expect(own.some((o) => o.value === now.insertFx)).toBe(true);
      expect(insertFxSelected(now)).toBe(true);
      expect(now.insertFxOn).toBe(true);
      // The half that says the press was not merely cosmetic: the selector the unit is
      // given now carries the chosen effect, where the stale value was sent as No Effect.
      const sent = planToCommands(getModel("URX44V"), h.plan)
        .filter((c) => c.name === "INSERT_FX")
        .map((c) => c.planValue);
      expect(sent).toContain(now.insertFx);
      expect(sent).not.toContain(stale);
    });
  });

  // The scribble paints a plan colour as its palette swatch and nothing else: Off is the unit's
  // no-colour, and a string that is no plan colour — which the load drops, and nothing else writes —
  // never reaches the style, where a url() would be fetched and a short hex inked white.
  it("paints a scribble only with a palette colour", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeColors = {
      ...plan.nodeColors,
      ch1: COLOR_OFF,
      ch2: "url(https://example.invalid/x)",
      ch3: "#ff0",
      ch4: COLOR_PALETTE[6].hex.toUpperCase(),
    };
    h = consoleHost({ plan });
    const scribble = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-scribble")!;
    for (const id of ["ch1", "ch2", "ch3"]) {
      expect(scribble(id).style.background, id).toBe("");
      expect(scribble(id).getAttribute("style") ?? "", id).not.toContain("url(");
    }
    expect(scribble("ch4").style.background).not.toBe("");
  });

  // The strip's on/off is its power LED: the scribble around it, the name and the device
  // name are no button, so a press on the name changes nothing.
  it("makes the power LED the strip's on/off and leaves the name inert", () => {
    h = consoleHost();
    const root = h.strip("ch1").root;
    const scrib = root.querySelector<HTMLElement>(".con-scribble")!;
    expect(scrib.getAttribute("role")).toBeNull();
    expect(scrib.hasAttribute("tabindex")).toBe(false);
    const power = (): HTMLElement => h.strip("ch1").root.querySelector<HTMLElement>(".con-power")!;
    expect(power().getAttribute("role")).toBe("button");
    expect(power().getAttribute("aria-pressed")).toBe("true");
    h.strip("ch1").root.querySelector<HTMLElement>(".con-scribble .txt")!.click();
    expect(h.plan.nodeParams.ch1?.on).not.toBe(false);
    power().click();
    expect(h.plan.nodeParams.ch1?.on).toBe(false);
    expect(power().getAttribute("aria-pressed")).toBe("false");
  });

  // A stereo channel's name is the switch for the side the strip shows: the shown side's
  // number is marked, +48V / A.Gain / Ф read the shown side, learn mode does not arm it, and the
  // power LED beside it stays the strip's on/off.
  it("switches a stereo strip's side from its name, and its input stage and Ф with it", () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch_5_6:in", "source");
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: 30, gainR: 12, phantomR: true };
    h = consoleHost({ plan });
    const root = (): HTMLElement => h.strip("ch_5_6").root;
    const side = (): HTMLElement => root().querySelector<HTMLElement>(".con-side")!;
    const gain = (): HTMLElement => root().querySelector<HTMLElement>('.con-knob[aria-label="A.Gain"]')!;
    expect(side().getAttribute("role")).toBe("button");
    expect(side().getAttribute("aria-label")).toBe("C H 5 slash 6, showing C H 5 (L)");
    expect(side().textContent).toBe("CH 5/6");
    expect(side().querySelector(".shown")?.textContent).toBe("5");
    expect(side().querySelector(".dim"), "the other side is not faded").toBeNull();
    expect(gain().getAttribute("aria-valuenow")).toBe("30");
    expect(chips(root()).get("+48V")!.getAttribute("aria-pressed")).toBe("false");
    expect([...chips(root()).keys()].filter((k) => k.startsWith("Ф"))).toEqual(["Ф"]);
    side().click();
    expect(h.switches).toEqual([{ id: "ch_5_6", side: "R" }]);
    expect(side().getAttribute("aria-label")).toBe("C H 5 slash 6, showing C H 6 (R)");
    expect(side().querySelector(".shown")?.textContent).toBe("6");
    expect(gain().getAttribute("aria-valuenow")).toBe("12");
    expect(chips(root()).get("+48V")!.getAttribute("aria-pressed")).toBe("true");
    chips(root()).get("Ф")!.click();
    expect(h.plan.nodeParams.ch_5_6?.phaseR).toBe(true);
    expect(h.plan.nodeParams.ch_5_6?.phaseL ?? false).toBe(false);
    expect(h.plan.nodeParams.ch_5_6?.on, "the name is not the power").not.toBe(false);
    root().querySelector<HTMLElement>(".con-power")!.click();
    expect(h.plan.nodeParams.ch_5_6?.on).toBe(false);
    expect(h.switches, "the LED switches no side").toHaveLength(1);
  });

  // A gain edit on one jack moves every strip showing that jack, in place — a stereo strip
  // showing the other jack of the same node is not one of them.
  it("mirrors a jack's gain onto a stereo strip only while it shows that jack", () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch_5_6:in", "source");
    plan.nodeParams["in.micline_1_2"] = { ...plan.nodeParams["in.micline_1_2"], gainL: 30, gainR: 12 };
    h = consoleHost({ plan });
    const knob = (id: string): HTMLElement =>
      h.strip(id).root.querySelector<HTMLElement>('.con-knob[aria-label="A.Gain"]')!;
    h.strip("ch_5_6").root.querySelector<HTMLElement>(".con-side")!.click();
    key(knob("ch1"), "ArrowUp");
    expect(h.plan.nodeParams["in.micline_1_2"]?.gainL, "the premise: CH 1 moved jack 1").toBe(31);
    expect(knob("ch_5_6").getAttribute("aria-valuenow")).toBe("12");
    h.strip("ch_5_6").root.querySelector<HTMLElement>(".con-side")!.click();
    key(knob("ch1"), "ArrowUp");
    expect(knob("ch_5_6").getAttribute("aria-valuenow")).toBe("32");
  });

  // The gain knob names the other channels reading the same jack or source on its tooltip,
  // and carries none when it reads it alone. The tooltip prints the names and the
  // description reads their spoken form; the knob carries no title of its own, which
  // VoiceOver would read as a hint in the printed form.
  it("names the other readers of the jack on the gain knob's tooltip", () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch3:in", "source");
    setExclusiveConnection(plan, "in.micline_3_4:out", "ch2:in", "source");
    setExclusiveConnection(plan, "in.aux:out", "ch4:in", "source");
    h = consoleHost({ plan });
    const knob = (id: string): HTMLElement =>
      h.strip(id).root.querySelector<HTMLElement>('.con-knob[aria-label="A.Gain"]')!;
    expect(tipOf(knob("ch1"))).toBe(t().console.gainShared("CH 3"));
    expect(knob("ch1").hasAttribute("title")).toBe(false);
    expect(knob("ch1").getAttribute("aria-description")).toBe(t().console.gainShared("C H 3"));
    expect(tipOf(knob("ch3"))).toBe(t().console.gainShared("CH 1"));
    expect(tipOf(knob("ch2")), "CH 2 alone on jack 4").toBe("");
    expect(knob("ch2").hasAttribute("aria-description")).toBe(false);
  });

  it("leaves a stereo strip's name out of MIDI learn, and arms the shown side's Ф", () => {
    const armed: string[] = [];
    h = consoleHost({ midi: learnHooks(armed) });
    const root = (): HTMLElement => h.strip("ch_5_6").root;
    const side = root().querySelector<HTMLElement>(".con-side")!;
    expect(side.classList.contains("midi-target")).toBe(false);
    side.click();
    expect(armed).toEqual([]);
    expect(h.switches).toEqual([{ id: "ch_5_6", side: "R" }]);
    chips(root()).get("Ф")!.click();
    expect(armed).toEqual(["ch_5_6/phaseR"]);
  });

  // The unit fills the engine with the type's defaults on the transition into it and not on a
  // same-value write, so the selection puts them in the plan, where the screen reads them and the
  // write sends them — and names them as defaults rather than as values the operator chose.
  it("seeds the chosen type's defaults and names them as defaults", () => {
    h = consoleHost();
    openerOf("ch1").click();
    popRow("Compander-S").click();
    const expected = insertFxDefaults("compander", 1794);
    const slots = insertFxWritableSlots("compander").map((s) => s.slot);
    expect(h.plan.nodeParams.ch1!.insertFxParams).toEqual(
      Object.fromEntries(slots.map((slot) => [`compander:${slot}`, expected[slot]])),
    );
    expect([...h.changeDefaults().at(-1)!].map(([id, path]) => `${id} ${path}`).sort()).toEqual(
      slots.map((slot) => `ch1 insertFxParams.compander:${slot}`).sort(),
    );
    const engine = planToCommands(getModel("URX44V"), h.plan).filter(
      (c) => c.node === "ch1" && c.name === "INSERT_FX_EFFECT",
    );
    expect(engine.length).toBeGreaterThanOrEqual(slots.length);
  });

  // The positive control for the pair above: an effect the node's own control DOES carry
  // keeps the chip a bypass, so a gate that reported OFF for everything cannot pass.
  it("stays a bypass for an effect the node's own control carries", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 48000;
    plan.nodeParams["bus.mix1"] = {
      ...plan.nodeParams["bus.mix1"],
      insertFx: OUTPUT_INSERT_FX_OPTIONS.find((o) => o.label === "M.B.Comp")!.value,
      insertFxOn: true,
    };
    h = consoleHost({ plan });
    const held = h.plan.nodeParams["bus.mix1"]!.insertFx;
    expect(chipOf("bus.mix1").getAttribute("aria-pressed")).toBe("true");
    chipOf("bus.mix1").click();
    expect(h.plan.nodeParams["bus.mix1"]!.insertFxOn).toBe(false);
    expect(h.plan.nodeParams["bus.mix1"]!.insertFx).toBe(held);
  });

  // A strip holding NOTHING is locked too above every ceiling, and the reason it gives has
  // to be the rate: no effect is free because none of them runs, not because another strip
  // took the slot. The per-effect reading has to keep answering that question for a strip
  // with no effect of its own to ask it about.
  it("names the rate, not the slots, on a strip holding nothing above every ceiling", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    h = consoleHost({ plan });
    expect(chipOf("ch1").title).toBe(t().inspector.insFxRateLocked);
    // …on a face that is INERT, with no disclosure beside it at all. The list behind them
    // is how a strip gives its slot back, but a strip holding nothing has none to give and
    // its one selectable row is the No Effect it already is. The face keeps the reason and
    // stays; the way IN to a list with nothing in it is dropped rather than drawn disabled.
    expect(chipOf("ch1").classList.contains("readonly")).toBe(true);
    expect(chipOf("ch1").getAttribute("aria-disabled")).toBe("true");
    expect(h.strip("ch1").root.querySelector(".con-ifxopen")).toBeNull();
    chipOf("ch1").click();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden).toBe(true);
  });

  it("keeps the disclosure live on a strip HOLDING an effect the rate forced off", () => {
    // The other half, and the reason the lock above is asked of the vacant case alone:
    // choosing No Effect here is how the device-wide slot this strip still claims is given
    // back, so an operator who cannot reach the list cannot free it without changing rate.
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    plan.nodeParams["ch1"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Clean")!.value };
    h = consoleHost({ plan });
    const open = h.strip("ch1").root.querySelector<HTMLElement>(".con-ifxopen")!;
    expect(open).not.toBeNull();
    expect(open.classList.contains("readonly")).toBe(false);
    open.click();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden).toBe(false);
    expect(popRow("No Effect").classList.contains("off")).toBe(false);
  });

  // The ceilings are per effect, so the rate that switches a strip off depends on what
  // that strip holds. 88.2 kHz is above Pitch Fix's 48 and below the amps' and companders'
  // 96: a menu-wide reading says every effect still runs and leaves the chip live, which
  // is a bypass toggle over DSP the unit has already dropped.
  it("locks off a strip holding an effect the rate rules out, while its neighbours run", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 88200;
    plan.nodeParams["ch1"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Pitch Fix")!.value };
    plan.nodeParams["ch2"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.label === "Clean")!.value };
    h = consoleHost({ plan });

    expect(chipOf("ch1").getAttribute("aria-disabled")).toBe("true");
    expect(chipOf("ch1").getAttribute("aria-pressed")).toBe("false");
    expect(chipOf("ch1").title).toContain("Pitch Fix");
    expect(chipOf("ch1").title).toContain("48 kHz");

    expect(chipOf("ch2").getAttribute("aria-disabled")).toBeNull();
  });
});

describe("a STEREO-linked pair", () => {
  const linkPair = (mode: number = PAN_BAL_BAL): void => {
    Object.assign((h.plan.nodeParams["ch1"] ??= {}), { stereoLink: true, panBal: mode });
    h.view.refresh();
  };

  // The partner's fader is repainted in place rather than rebuilt: a rebuild during a
  // drag would take the focus and the pointer capture with it.
  it("mirrors the main fader onto the partner in place", () => {
    h = consoleHost();
    linkPair();
    const partner = h.strip("ch2").fader!;
    const before = main("ch2");
    key(h.strip("ch1").fader!, "ArrowDown");
    expect(partner.isConnected).toBe(true);
    expect(h.strip("ch2").fader).toBe(partner);
    expect(main("ch2")).not.toBe(before);
    expect(main("ch2")).toBe(main("ch1"));
    // …and the partner's own cap moved with it. `aria-valuenow` is rounded, so one
    // detent off 0 dB leaves it reading "0" either way — the cap is what shows.
    expect(partner.parentElement!.querySelector<HTMLElement>(".cap")!.style.getPropertyValue("--pos")).toBeTruthy();
  });

  // A knob is different: where the partner follows it, the partner's whole head can change,
  // so the view rebuilds once after the gesture instead of patching one attribute. The A.Gain
  // knob is the head amp, which the pair does not share in either mode, so it is the negative
  // condition rather than the example it used to be.
  it.each([
    ["BAL", PAN_BAL_BAL],
    ["PAN", PAN_BAL_PAN],
  ])("does not rebuild after an A.Gain edit, which the pair does not share, %s", (_label, mode) => {
    h = consoleHost();
    linkPair(mode);
    const before = h.strip("ch2").root;
    key(h.strip("ch1").root.querySelector<HTMLElement>(".con-knob[aria-label='A.Gain']")!, "ArrowRight");
    expect(h.strip("ch2").root).toBe(before);
  });

  // PAN mirrors as well: the unit holds one fader for the pair in either mode, so the
  // partner strip has to keep up there too. The CAP is what says the strip was repainted —
  // the plan's value moves either way (`mirrorLinkedPair` is Signal Type's), and a case
  // reading only that passes with the partner's fader left where it was drawn.
  it("mirrors the main fader onto the partner in PAN as well", () => {
    h = consoleHost();
    linkPair(PAN_BAL_PAN);
    const partner = h.strip("ch2").fader!;
    const cap = partner.parentElement!.querySelector<HTMLElement>(".cap")!;
    const before = main("ch2");
    const drawn = cap.style.getPropertyValue("--pos");
    key(h.strip("ch1").fader!, "ArrowDown");
    expect(main("ch2")).not.toBe(before);
    expect(main("ch2")).toBe(main("ch1"));
    expect(cap.style.getPropertyValue("--pos")).not.toBe(drawn);
    expect(h.strip("ch2").fader).toBe(partner); // in place, as in BAL
  });

  // The funnel names what it WROTE, and the head amp is not among it: each member reads its
  // own jack, and claiming the partner's gain would take the device's answer away for a value
  // the mirror left alone, which a read in flight then drops (src/main.device.fetch.test.ts carries
  // that end of it).
  it("does not name the partner's head amp as written", () => {
    h = consoleHost();
    linkPair();
    key(h.strip("ch1").root.querySelector<HTMLElement>(".con-knob[aria-label='A.Gain']")!, "ArrowRight");
    const named = h.changeKeys().flat();
    expect(named, "the edited member's own jack's gain is named").toContain(
      nodeParamContestPath("in.micline_1_2", "gainL"),
    );
    expect(named, "the partner's is not").not.toContain(nodeParamContestPath("in.micline_1_2", "gainR"));
  });

  // The PAN knob is the exception: outside BAL the partner's pan did not move, so a rebuild
  // would only take down what is open on the strips (the SEND PAN popover) for nothing.
  it("does not rebuild after a PAN knob edit outside BAL, where the partner did not move", () => {
    h = consoleHost();
    linkPair(PAN_BAL_PAN);
    const before = h.strip("ch2").root;
    key(h.strip("ch1").root.querySelector<HTMLElement>(".con-knob[aria-label='PAN']")!, "ArrowRight");
    expect(h.strip("ch2").root).toBe(before);
  });

  it("rebuilds after a BAL knob edit, where the pair's one balance did move", () => {
    h = consoleHost();
    linkPair();
    const before = h.strip("ch2").root;
    key(h.strip("ch1").root.querySelector<HTMLElement>(".con-knob[aria-label='BAL']")!, "ArrowRight");
    expect(h.strip("ch2").root).not.toBe(before);
  });

  it("leaves an unlinked pair alone", () => {
    h = consoleHost();
    const before = main("ch2");
    key(h.strip("ch1").fader!, "ArrowDown");
    expect(main("ch2")).toBe(before);
  });
});

describe("the meter stream", () => {
  it("paints a reading onto the strip's lanes and readout", () => {
    h = consoleHost({ live: true });
    const r = h.strip("ch1");
    expect(r.readMtr.textContent).toBe("—"); // nothing streamed yet, not "silent"

    (h.view as unknown as { store: { apply: (m: unknown) => void } }).store.apply({ meterId: 115, x: 0, value: -100 });
    h.frame();
    expect(r.readMtr.textContent).toBe("-10.0");
  });

  // Leaving live has to clear the readings: a stale number under a dead stream reads
  // as a live signal.
  it("clears the readout when the session ends", () => {
    h = consoleHost({ live: true });
    (h.view as unknown as { store: { apply: (m: unknown) => void } }).store.apply({ meterId: 115, x: 0, value: -100 });
    h.frame();
    h.view.setLive(false);
    expect(h.strip("ch1").readMtr.textContent).toBe("—");
  });
});

// The INS FX popover's own half of the focus rule, plus the case the other two do not
// have: choosing an effect REBUILDS the strip, so the element the focus should return to
// is not the one that was pressed — and at a rate that empties the menu, the disclosure is
// dropped altogether, which is where the focus fell to <body>.
describe("where the focus goes after the INS FX popover closes", () => {
  const chipOf = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-ifxface")!;
  const openerOf = (id: string): HTMLElement | null => h.strip(id).root.querySelector<HTMLElement>(".con-ifxopen");
  const popRow = (label: string): HTMLElement =>
    [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")].find(
      (r) => r.querySelector(".nm")?.textContent === label,
    )!;

  it("returns it to the disclosure on Escape", () => {
    h = consoleHost();
    openerOf("ch1")!.click();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden).toBe(false);
    key(document.body, "Escape");
    expect(document.activeElement).toBe(openerOf("ch1"));
  });

  // Releasing rather than choosing: picking an effect opens its tuning screen, which is
  // where the focus goes and is the app's own hook rather than this view's business. No
  // Effect opens nothing, so the strip it rebuilt is what the operator is left on.
  it("lands on the rebuilt strip's own disclosure after releasing an effect", () => {
    h = consoleHost();
    openerOf("ch1")!.click();
    popRow("Clean").click();
    const before = openerOf("ch1");
    openerOf("ch1")!.click();
    popRow("No Effect").click();
    // A different element: the selection re-rendered the strip.
    expect(openerOf("ch1")).not.toBe(before);
    expect(document.activeElement).toBe(openerOf("ch1"));
  });

  // At 192 kHz nothing in the menu runs, so the disclosure is dropped — there is nothing
  // behind it to open. The FACE stays, read-only with its reason, and it is the anchor.
  const releaseAt192 = (): void => {
    openerOf("ch1")!.click();
    popRow("Clean").click();
    h.plan.sampleRate = 192000;
    h.view.refresh();
    openerOf("ch1")?.click();
    if (!document.querySelector<HTMLElement>(".con-ifxpop")!.hidden) popRow("No Effect").click();
  };

  it("falls back to the face where the rate has dropped the disclosure", () => {
    h = consoleHost();
    releaseAt192();
    expect(openerOf("ch1"), "the ceiling empties the menu, so the disclosure goes").toBeNull();
    expect(document.activeElement, "and the face is what the operator is left on").toBe(chipOf("ch1"));
  });

  // …and it survives the NEXT rebuild. The face is `tabindex="-1"` — present, not tabbable
  // — so the index the rebuild's focus carry-over keys by comes back empty and the focus
  // goes to <body>. A device-follow repaint of the same channel is enough to trigger it, so
  // without this the place the view just handed the operator does not outlive the next
  // thing the unit says. Both repaint paths, because they are different entry points.
  for (const [what, repaint] of [
    ["one strip", (): void => h.view.refreshStrip("ch1")],
    ["the whole rack", (): void => h.view.refresh()],
  ] as const) {
    it(`keeps the operator on that face across a repaint of ${what}`, () => {
      h = consoleHost();
      releaseAt192();
      expect(document.activeElement).toBe(chipOf("ch1"));
      repaint();
      expect(document.activeElement, "the face in the REBUILT strip").toBe(chipOf("ch1"));
    });
  }

  // The INS FX popover's own half of the whole-rack rule, and the case the other two do not
  // have: `refreshStrip` RE-OPENS this one against the fresh strip, so the row is still
  // there and the focus goes back to it rather than out to the trigger. One rule decides
  // both by asking what the rebuild actually did.
  it("returns it to the trigger when a whole-rack repaint closes the list", () => {
    h = consoleHost();
    openerOf("ch1")!.click();
    const row = document.querySelector<HTMLElement>(".con-ifxpop .irow");
    row?.focus();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.contains(document.activeElement)).toBe(true);
    h.view.refresh();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "the repaint closed it").toBe(true);
    expect(document.activeElement).toBe(openerOf("ch1"));
  });

  it("keeps it on the same row when a one-strip repaint re-opens the list", () => {
    h = consoleHost();
    openerOf("ch1")!.click();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
    const idx = 1;
    rows()[idx].focus();
    h.view.refreshStrip("ch1");
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "still open").toBe(false);
    expect(document.activeElement, "the same row of the rebuilt list").toBe(rows()[idx]);
  });

  // The SAME two rules asked of the other selector the one popover now serves. An FX strip
  // carries `.con-fxopen` / `.con-fxface` and neither INS FX class, so a focus table naming
  // only the INS FX pair finds nothing on it and the browser parks focus on <body>.
  const fxOpenerOf = (id: string): HTMLElement | null => h.strip(id).root.querySelector<HTMLElement>(".con-fxopen");

  // The face beside it states a state and is not a control: lit, pressed, disabled, out of
  // the tab order, with the reason as its tooltip — and a press, a key or a pointer on it
  // opens nothing and changes nothing. Pressing it while the list stands open is a press
  // outside the list, so it closes it.
  it("draws the FX strip's EFFECT face lit, inert and explained", () => {
    h = consoleHost();
    const face = h.strip("bus.fx1").root.querySelector<HTMLElement>(".con-fxface")!;
    expect(face.classList.contains("on"), "lit").toBe(true);
    expect(face.classList.contains("readonly"), "and not dimmed").toBe(false);
    expect(face.getAttribute("aria-pressed")).toBe("true");
    expect(face.getAttribute("aria-disabled")).toBe("true");
    expect(face.tabIndex, "out of the tab order").toBe(-1);
    // The explanation says on/off, so it reaches a screen reader as the description's spoken
    // form rather than as the face's own title.
    expect(tipOf(face)).toBe(t().console.effectHint);
    expect(face.hasAttribute("title")).toBe(false);
    expect(face.getAttribute("aria-description")).toContain("on slash off");
    const before = JSON.stringify(h.plan.nodeParams["bus.fx1"]);
    face.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    key(face, "Enter");
    key(face, " ");
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "nothing opened").toBe(true);
    expect(h.opened, "no screen opened").toEqual([]);
    expect(JSON.stringify(h.plan.nodeParams["bus.fx1"]), "nothing changed").toBe(before);
    // The positive control: the disclosure beside it does open the list.
    fxOpenerOf("bus.fx1")!.click();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "the disclosure opens it").toBe(false);
    face.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "a press on the face closes it").toBe(true);
  });

  it("returns it to the FX disclosure when a whole-rack repaint closes the type list", () => {
    h = consoleHost();
    fxOpenerOf("bus.fx1")!.click();
    const row = document.querySelector<HTMLElement>(".con-ifxpop .irow");
    row?.focus();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.contains(document.activeElement)).toBe(true);
    h.view.refresh();
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "the repaint closed it").toBe(true);
    expect(document.activeElement, "not the document body").toBe(fxOpenerOf("bus.fx1"));
  });

  // A row of the type list is reached by the KEYBOARD as well, and its rows are not buttons —
  // they are focusable `div`s, so nothing gives them Space / Enter for free. The pointer path
  // is covered several times over above; this is the other half, and it is the whole of how
  // the selector is operated without a mouse.
  it.each([" ", "Enter"])("chooses an FX type when a row is activated with %s", (activator) => {
    h = consoleHost();
    const before = h.plan.nodeParams["bus.fx1"]?.fxEffect?.type;
    fxOpenerOf("bus.fx1")!.click();
    const rows = [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
    // A row the channel is NOT on, so a write that lands is a write that shows.
    const target = rows.find((r) => !r.classList.contains("active")) ?? rows[1];
    const wanted = target.textContent;
    target.focus();
    const e = key(target, activator);
    // The row is a focusable `div`, so Space scrolls the page and Enter can submit whatever
    // encloses it unless the handler says otherwise. Asserting the type moved says the
    // selection happened; only this says the browser's own answer to the press was refused,
    // and dropping the `preventDefault` leaves every other assertion here satisfied.
    expect(e.defaultPrevented, `${activator} was answered by the row, not by the browser`).toBe(true);
    const after = h.plan.nodeParams["bus.fx1"]?.fxEffect?.type;
    expect(after, `${activator} chose a type`).not.toBe(before);
    expect(fxEffectTypes(0).find((o) => o.value === after)?.label, "the row that was activated").toBe(wanted);
  });

  // What a press on a type row does: it writes the type and opens the screen on it. The read
  // the app takes in front of a type write is no longer between those two — it moved to the
  // write boundary (`live.ts`), where an undo of this selection and the inspector's own row
  // are covered by the same one.
  it("writes the type and opens the screen on it", () => {
    h = consoleHost();
    const before = h.plan.nodeParams["bus.fx1"]?.fxEffect?.type;
    fxOpenerOf("bus.fx1")!.click();
    const rows = [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
    const target = rows.find((r) => !r.classList.contains("active")) ?? rows[1];
    const wanted = target.textContent;
    target.click();

    const after = h.plan.nodeParams["bus.fx1"]?.fxEffect?.type;
    expect(after, "the press chose a type").not.toBe(before);
    expect(fxEffectTypes(0).find((o) => o.value === after)?.label, "the row that was pressed").toBe(wanted);
    expect(h.opened, "and the screen opens on it").toEqual([{ kind: "fx", id: "bus.fx1" }]);
  });

  it("keeps it on the same row when a one-strip repaint re-opens the FX type list", () => {
    h = consoleHost();
    fxOpenerOf("bus.fx1")!.click();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
    const idx = 1;
    rows()[idx].focus();
    h.view.refreshStrip("bus.fx1");
    expect(document.querySelector<HTMLElement>(".con-ifxpop")!.hidden, "still open").toBe(false);
    expect(document.activeElement, "the same row of the rebuilt list").toBe(rows()[idx]);
  });

  // The floor under both, keyed the same way: a strip carrying neither control still keeps
  // the operator's place rather than sending them to the top of the document.
  it("keeps the operator on the strip root across a repaint", () => {
    h = consoleHost();
    const root = h.strip("ch1").root;
    root.focus();
    expect(document.activeElement).toBe(root);
    h.view.refreshStrip("ch1");
    expect(document.activeElement).toBe(h.strip("ch1").root);
  });
});

describe("a gain held on a jack or source", () => {
  let h: ConsoleHost;
  afterEach(() => h?.restore());

  // A gain is held on the jack or source, so every strip reading the same one shows the edit at
  // once — and a strip reading the other jack of the same MIC/LINE pair does not move.
  it("carries an A.Gain edit to every strip on the same jack, and to none on the other", () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.micline_1_2:out", "ch3:in", "source");
    h = consoleHost({ plan });
    const gain = (id: string): string | null =>
      h.strip(id).root.querySelector<HTMLElement>(".con-knob[aria-label='A.Gain']")!.getAttribute("aria-valuenow");
    const before = { ch2: gain("ch2"), ch3: gain("ch3") };
    key(h.strip("ch1").root.querySelector<HTMLElement>(".con-knob[aria-label='A.Gain']")!, "ArrowRight");
    expect(gain("ch1")).not.toBe(before.ch3);
    expect(gain("ch3"), "CH 3 reads jack 1 too").toBe(gain("ch1"));
    expect(gain("ch2"), "CH 2 reads jack 2").toBe(before.ch2);
  });

  it("carries a D.Gain edit to every strip on the same source", () => {
    const plan = defaultPlan("URX44V");
    setExclusiveConnection(plan, "in.aux:out", "ch3:in", "source");
    h = consoleHost({ plan });
    const gain = (id: string): string | null =>
      h.strip(id).root.querySelector<HTMLElement>(".con-knob[aria-label='D.Gain']")!.getAttribute("aria-valuenow");
    const before = gain("ch3");
    key(h.strip("ch_5_6").root.querySelector<HTMLElement>(".con-knob[aria-label='D.Gain']")!, "ArrowRight");
    expect(gain("ch_5_6")).not.toBe(before);
    expect(gain("ch3"), "CH 3 reads AUX too").toBe(gain("ch_5_6"));
  });
});

// Above 96 kHz the FX 2 bus is gone: its own controls, its sends into a MIX and every send into
// it show their values and take no edit, with the reason on each. 96 kHz is the control.
describe("FX 2 above 96 kHz", () => {
  const held = (el: HTMLElement | null | undefined, what: string): HTMLElement => {
    expect(el, what).toBeTruthy();
    expect(el!.getAttribute("aria-disabled"), what).toBe("true");
    expect(tipOf(el!), what).toContain(t().inspector.fx2RateLocked);
    return el!;
  };

  it("holds the strip's own controls, its sends and the sends into it", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    h = consoleHost({ plan });
    const before = JSON.stringify(h.plan);
    const fx2 = h.strip("bus.fx2");
    const fader = held(fx2.fader, "the fader");
    dragY(fader, -60);
    key(fader, "ArrowUp");
    held(fx2.root.querySelector<HTMLElement>(".con-power"), "the master ON").click();
    held(chips(fx2.root).get(t().console.mute), "the MUTE").click();
    const pan = held(
      fx2.root.querySelector<HTMLElement>(".con-knob[aria-label='PAN'], .con-knob[aria-label='BAL']"),
      "the PAN",
    );
    dragY(pan, -60);
    key(pan, "ArrowRight");
    const cols = [...fx2.root.querySelectorAll<HTMLElement>(".con-scol")].filter((c) => c.querySelector(".con-vfad"));
    expect(cols.length, "its sends into the MIX buses").toBeGreaterThan(0);
    for (const col of cols) {
      dragY(held(col.querySelector<HTMLElement>(".con-vfad"), "a send fader"), -60);
      held(col.querySelector<HTMLElement>(".con-sl"), "a send ON").click();
    }
    const intoFx2 = [...h.strip("ch1").root.querySelectorAll<HTMLElement>(".con-scol.rate-off")];
    expect(intoFx2.length, "CH 1's column into FX 2").toBe(1);
    dragY(held(intoFx2[0].querySelector<HTMLElement>(".con-vfad"), "the send into FX 2"), -60);
    expect(JSON.stringify(h.plan), "nothing moved").toBe(before);
  });

  it("leaves them live at 96 kHz", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 96000;
    h = consoleHost({ plan });
    const fx2 = h.strip("bus.fx2");
    expect(fx2.fader!.getAttribute("aria-disabled")).toBeNull();
    const before = sendConnection(h.plan, "bus.fx2", "bus.stereo")?.params?.level;
    key(fx2.fader!, "ArrowUp");
    expect(sendConnection(h.plan, "bus.fx2", "bus.stereo")?.params?.level).not.toBe(before);
  });

  it("offers the effect it holds and holds the others in its EFFECT TYPE list", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 192000;
    h = consoleHost({ plan });
    const before = JSON.stringify(h.plan);
    h.strip("bus.fx2").root.querySelector<HTMLElement>(".con-fxopen")!.click();
    const rows = [...document.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];
    expect(rows.length).toBe(fxEffectTypes(1).length);
    for (const row of rows.filter((r) => !r.classList.contains("active"))) {
      expect(row.classList.contains("off")).toBe(true);
      expect(row.getAttribute("aria-disabled")).toBe("true");
      row.click();
    }
    expect(JSON.stringify(h.plan), "no type was taken").toBe(before);
  });
});

// The fader ruler names levels the fader can stop at: every tick is a level_gain detent, top to
// bottom, so no mark on the ruler stands between two settings the unit can hold.
describe("the fader ruler's ticks", () => {
  it("are level_gain detents, in descending order", () => {
    for (const db of LEVEL_SCALE_TICKS) expect(LEVEL_STEPS_DB, String(db)).toContain(db);
    expect([...LEVEL_SCALE_TICKS]).toEqual([...LEVEL_SCALE_TICKS].sort((a, b) => b - a));
    expect(LEVEL_SCALE_TICKS.at(-1), "the bottom tick is the lowest detent, drawn as off").toBe(LEVEL_STEPS_DB[0]);
  });

  // The labels are written out here rather than read from LEVEL_SCALE_TICKS, so a tick dropped from
  // the declaration is a failure and not a shorter expectation.
  const labels = (id: string): string[] =>
    [...h.strip(id).root.querySelectorAll<HTMLElement>(".con-scale .t")].map((t) => t.textContent ?? "");
  it.each(["ch1", "bus.mix1", "bus.mon1"])("label %s with every tick, top to bottom", (id) => {
    h = consoleHost();
    expect(labels(id)).toEqual(["10", "5", "0", "−5", "−10", "−20", "−40", "−∞"]);
  });
  it.each(["bus.stream", "bus.osc"])("label %s, which tops out at 0 dB, from 0 down", (id) => {
    h = consoleHost();
    expect(labels(id)).toEqual(["0", "−5", "−10", "−20", "−40", "−∞"]);
  });
});
