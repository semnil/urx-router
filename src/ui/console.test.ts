// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Console } from "./console";
import type { ConsoleCueHooks } from "./console";
import { consoleHost, type ConsoleHost } from "./console.test-util";
import { getModel } from "../models";
import { defaultPlan } from "../models/initial-state";
import { BUS_TYPE_FIXED, COMP_EQ_COMP_FIRST, COMP_EQ_SSMCS } from "../core/control/params";
import { setExclusiveConnection, type Plan } from "../core/plan";
import { t } from "../i18n";
import { EQ_TYPE_GEQ, EQ_TYPE_PEQ } from "../core/geq";
import { nodeParamContestPath } from "../core/plan-history";
import { controlId } from "../core/midi/controls";
import { spoken } from "./glyph";
import { METER_OVER_RAW, tapAddrs, type MeterStore, type MeterTap } from "../core/meters";

/** The EFFECT TYPE action of a host whose cases choose none. */
const noTypeChoice = (): never => {
  throw new Error("no EFFECT TYPE is chosen here");
};

/** Run frames until the meter paint loop stops; throws if it never does. */
const untilRest = (host: ConsoleHost): void => {
  for (let n = 0; host.queuedFrames() > 0; n++) {
    if (n > 5000) throw new Error("the meter paint loop never came to rest");
    host.frame();
  }
};

describe("Console UI", () => {
  it("threads modelId URX22 correctly to resolve meters (e.g. ch_3_4 input tap)", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);

    const model = getModel("URX22");
    const plan = defaultPlan("URX22");

    const hooks = {
      getModel: () => model,
      getPlan: () => plan,
      onChange: () => {},
      onSetFxEffectType: noTypeChoice,
    };

    const consoleInstance = new Console(host, hooks);
    consoleInstance.show();

    // Re-read the map each time: a render swaps in a fresh one.
    const refs = () => (consoleInstance as any).refs;
    const stripRef = refs().get("ch_3_4");

    expect(stripRef).toBeDefined();
    // Default tap for ch_3_4 is post (post-ducker) which maps to [120, 0] / [120, 1]
    expect(stripRef.tap).toBeDefined();
    expect(stripRef.tap.key).toBe("post");
    expect(stripRef.tap.l).toEqual([120, 0]);
    expect(stripRef.tap.r).toEqual([120, 1]);

    // Change the tap of ch_3_4 to input
    (consoleInstance as any).setTap("ch_3_4", "input");

    const updatedStripRef = refs().get("ch_3_4");
    expect(updatedStripRef.tap).toBeDefined();
    expect(updatedStripRef.tap.key).toBe("input");
    expect(updatedStripRef.tap.l).toEqual([101, 0]);
    expect(updatedStripRef.tap.r).toEqual([101, 1]);

    // Clean up
    consoleInstance.hide();
    document.body.removeChild(host);
  });

  // A re-render replaces every strip element. While Live sync streams, that must not
  // show: the meter's ballistics carry onto the fresh lanes and the rebuilt strips are
  // painted in the same task, so no frame draws them at the floor with a blank readout
  // (device follow re-renders on every device-side edit — this was the 10 s blink).
  it("carries the live meters across a re-render with no blank frame", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const consoleInstance = new Console(host, {
      getModel: () => model,
      getPlan: () => plan,
      onChange: () => {},
      onSetFxEffectType: noTypeChoice,
    });
    const priv = consoleInstance as any;
    consoleInstance.show();
    consoleInstance.setLive(true);

    // Nothing streamed yet: the readout holds "—" rather than claiming silence.
    expect(priv.refs.get("ch1").readMtr.textContent).toBe("—");

    priv.store.apply({ meterId: 115, x: 0, value: -100 }); // CH 1 POST = -10.0 dBFS
    priv.paintMeters(); // one animation-loop frame
    const lit = priv.refs.get("ch1").lanes[0].v;
    expect(lit).toBeGreaterThan(0);
    expect(priv.refs.get("ch1").readMtr.textContent).toBe("-10.0");

    consoleInstance.refresh(); // full re-render — new elements for every strip
    const fresh = priv.refs.get("ch1");
    expect(fresh.lanes[0].v).toBeCloseTo(lit, 5); // ballistics carried, no re-attack
    expect(fresh.readMtr.textContent).toBe("-10.0"); // redrawn before the browser drew

    // A device-side edit rebuilds a single strip, faster than the readout's throttle:
    // the same redraw has to happen there, or the value flickers against "—".
    consoleInstance.refreshStrip("ch1");
    expect(priv.refs.get("ch1").readMtr.textContent).toBe("-10.0");
    expect(priv.refs.get("ch1").lanes[0].v).toBeCloseTo(lit, 5);

    consoleInstance.setLive(false);
    consoleInstance.hide();
    document.body.removeChild(host);
  });

  // Same rebuild, same problem for the keyboard: a control being ridden with the arrow
  // keys must still be the focused one afterwards.
  it("hands keyboard focus back to the same control after a re-render", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const consoleInstance = new Console(host, {
      getModel: () => model,
      getPlan: () => plan,
      onChange: () => {},
      onSetFxEffectType: noTypeChoice,
    });
    consoleInstance.show();

    const faderOf = (): HTMLElement => host.querySelector<HTMLElement>('.con-strip [role="slider"]')!;
    const before = faderOf();
    before.focus();
    expect(document.activeElement).toBe(before);

    consoleInstance.refresh();
    const after = faderOf();
    expect(after).not.toBe(before); // the strip really was rebuilt
    expect(document.activeElement).toBe(after);

    consoleInstance.hide();
    document.body.removeChild(host);
  });

  // A control is found by its own identity, not by its place in the strip's tab order. A
  // chip that turns read-only leaves the tab order, so every control after it moves up one
  // place — and the head chips share one class, so a position key handed the focus to the
  // neighbour: Space after turning HI-Z off wrote HPF, a device-side HI-Z change put the
  // next Space on +48V, and A.Gain's arrows went to PAN.
  describe("carries the focus by the control's identity when a lock moves the tab order", () => {
    let h: ConsoleHost;
    afterEach(() => h?.restore());
    const chip = (label: string): HTMLElement =>
      [...h.strip("ch3").root.querySelectorAll<HTMLElement>(".con-chip")].find((c) => c.textContent === label)!;
    const knob = (id: string, label: string): HTMLElement =>
      h.strip(id).root.querySelector<HTMLElement>(`.con-knob[aria-label="${label}"]`)!;
    // CH 3 reads jack 3, which carries HI-Z.
    const JACK = "in.micline_3_4";
    const withHiZ = (on: boolean): Plan => {
      const plan = defaultPlan("URX44V");
      plan.nodeParams[JACK] = { ...plan.nodeParams[JACK], hiZL: on, phantomL: false };
      return plan;
    };

    it("keeps it on Hi-Z when Space turns Hi-Z off and +48V comes back into the order", () => {
      h = consoleHost({ plan: withHiZ(true) });
      expect(chip("+48V").tabIndex, "the premise: +48V is locked out of the order").toBe(-1);
      chip("Hi-Z").focus();
      chip("Hi-Z").dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      expect(h.plan.nodeParams[JACK]?.hiZL).toBe(false);
      expect(chip("+48V").tabIndex, "and is back in it").toBe(0);
      expect(document.activeElement).toBe(chip("Hi-Z"));
    });

    it("keeps it on Ф when the unit turns Hi-Z off under it", () => {
      h = consoleHost({ plan: withHiZ(true) });
      chip("Ф").focus();
      h.plan.nodeParams[JACK] = { ...h.plan.nodeParams[JACK], hiZL: false };
      h.view.refresh();
      expect(document.activeElement).toBe(chip("Ф"));
    });

    it("keeps it on A.Gain when the unit turns Hi-Z on under it", () => {
      h = consoleHost({ plan: withHiZ(false) });
      knob("ch3", "A.Gain").focus();
      h.plan.nodeParams[JACK] = { ...h.plan.nodeParams[JACK], hiZL: true };
      h.view.refresh();
      expect(document.activeElement).toBe(knob("ch3", "A.Gain"));
    });

    // A control the rebuild turned read-only is still there, out of the order, and still
    // able to take focus programmatically — it is not handed the focus: a key there operates
    // nothing.
    it("drops it from +48V when the unit turns Hi-Z on and locks +48V", () => {
      h = consoleHost({ plan: withHiZ(false) });
      chip("+48V").focus();
      h.plan.nodeParams[JACK] = { ...h.plan.nodeParams[JACK], hiZL: true };
      h.view.refresh();
      expect(chip("+48V").getAttribute("aria-disabled"), "the premise: +48V is locked").toBe("true");
      expect(h.host.contains(document.activeElement)).toBe(false);
    });

    // The control itself can be the one that left: the stereo EQ opener is withheld above
    // 96 kHz. Dropped then, rather than handed to the Ducker opener that moved up into its
    // place.
    it("drops it when the control it stood on is gone, rather than handing it on", () => {
      h = consoleHost();
      const opener = (kind: string): HTMLElement | null =>
        h.strip("ch_5_6").root.querySelector<HTMLElement>(`[data-dyn-open="${kind}"]`);
      opener("eq")!.focus();
      h.plan.sampleRate = 192000;
      h.view.refresh();
      expect(opener("eq"), "the premise: the rate took the opener away").toBeNull();
      expect(document.activeElement).not.toBe(opener("ducker"));
      expect(h.host.contains(document.activeElement)).toBe(false);
    });

    // A SEND PAN knob FIXED takes away leaves the popover's tab order the same way;
    // re-opened against the strip, the popover hands the focus to its trigger rather than
    // to the MIX 2 knob that is now its first.
    it("hands a row a lock took out of the popover's order to the trigger, not its neighbour", () => {
      h = consoleHost();
      const panBtn = (): HTMLElement => h.strip("ch1").root.querySelector<HTMLElement>(".con-panbtn")!;
      panBtn().click();
      const mix1 = (): HTMLElement => h.host.querySelector<HTMLElement>('.con-spop .con-knob[aria-label="MIX 1 Pan"]')!;
      mix1().focus();
      (h.plan.nodeParams["bus.mix1"] ??= {}).busType = BUS_TYPE_FIXED;
      h.view.refreshStrip("ch1");
      expect(mix1(), "the premise: the knob is gone now").toBeNull();
      expect(document.activeElement).toBe(panBtn());
    });
  });

  // Every control a strip offers the keyboard carries an identity, and no two in one strip
  // carry the same one, on every model — a control without one falls back to the position
  // key, and two with one would hand the focus between them.
  it.each(["URX22", "URX44", "URX44V"] as const)("names every keyboard control of a %s strip once", (modelId) => {
    const h = consoleHost({ modelId });
    try {
      for (const root of h.host.querySelectorAll<HTMLElement>(".con-strip")) {
        const ctls = [...root.querySelectorAll<HTMLElement>('input, select, button, [tabindex="0"]')].map(
          (c) => c.dataset.ctl,
        );
        expect(ctls.length).toBeGreaterThan(0);
        expect(ctls.includes(undefined), root.getAttribute("aria-label") ?? "").toBe(false);
        expect(new Set(ctls).size, root.getAttribute("aria-label") ?? "").toBe(ctls.length);
      }
    } finally {
      h.restore();
    }
  });

  // Not across a replaced plan, though: the control the focus stood on belongs to the plan
  // that is gone, so the rebuild for the plan that took its place hands the focus to nothing
  // — and a key still held on it reaches no control of the new plan. Both places the focus is
  // carried from: a strip control, and a popover row, which a rebuild hands to its trigger.
  for (const [where, focusIn] of [
    ["a strip control", (host: HTMLElement) => host.querySelector<HTMLElement>('.con-strip [role="slider"]')!.focus()],
    [
      "a popover row",
      (host: HTMLElement) => {
        host.querySelector<HTMLElement>(".con-strip .con-tap")!.click();
        host.querySelector<HTMLElement>(".con-tappop .crow")!.focus();
      },
    ],
  ] as const) {
    it(`hands no focus on from ${where} when the plan itself is replaced`, () => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const model = getModel("URX44V");
      let plan = defaultPlan("URX44V");
      const consoleInstance = new Console(host, {
        getModel: () => model,
        getPlan: () => plan,
        onChange: () => {},
        onSetFxEffectType: noTypeChoice,
      });
      consoleInstance.show();

      focusIn(host);
      expect(host.contains(document.activeElement), "the premise: the focus is in the console").toBe(true);
      plan = defaultPlan("URX44V");
      consoleInstance.refresh();
      expect(host.contains(document.activeElement)).toBe(false);

      consoleInstance.hide();
      document.body.removeChild(host);
    });
  }

  // Above 96 kHz no insert effect can run. The face must not hand over a toggle that
  // silently selects one the device would refuse — and it does not, because a press on a
  // strip holding nothing opens the type list instead of writing anything at all. What
  // the rate changes is which entries that list offers, and the reason it names on the
  // face: at 192 kHz it is the rate rather than the slots.
  it("offers no effect above 96 kHz, and takes none by being pressed", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const model = getModel("URX44V");
    const plan = defaultPlan("URX44V");
    const consoleInstance = new Console(host, {
      getModel: () => model,
      getPlan: () => plan,
      onChange: () => {},
      onSetFxEffectType: noTypeChoice,
    });

    const face = (): HTMLElement | null => host.querySelector<HTMLElement>(".con-ifxface");
    const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(".con-ifxpop .irow")];

    plan.sampleRate = 192000;
    consoleInstance.show();
    expect(face()).not.toBeNull();
    expect(face()!.title).toBe(t().inspector.insFxRateLocked);
    // Pressing it selects nothing and opens nothing: this strip holds none and every
    // effect is above the ceiling, so the list behind it would be one already-selected
    // row and a column of refusals. The face carries the reason instead.
    const before = plan.nodeParams["ch1"]?.insertFx;
    const beforeOn = plan.nodeParams["ch1"]?.insertFxOn;
    face()!.click();
    expect(plan.nodeParams["ch1"]?.insertFx).toBe(before);
    expect(plan.nodeParams["ch1"]?.insertFxOn).toBe(beforeOn);
    expect(rows().length).toBe(0);

    // Below the menu-wide ceiling the face names nothing, because something CAN be taken —
    // and it opens again, which is what says the lock above is the rate and not the face.
    // Not everything is offered: 96 kHz is still above Pitch Fix's own 48, and that
    // per-effect reading is the one a menu-wide answer cannot give.
    plan.sampleRate = 96000;
    consoleInstance.refresh();
    expect(face()!.title).toBe("");
    face()!.click();
    expect(rows().length).toBeGreaterThan(1);
    expect(
      rows()
        .filter((r) => !r.classList.contains("off"))
        .map((r) => r.querySelector(".nm")!.textContent)
        .includes("No Effect"),
    ).toBe(true);
    expect(
      rows()
        .filter((r) => r.classList.contains("off"))
        .map((r) => r.querySelector(".nm")!.textContent),
    ).toEqual(["Pitch Fix"]);

    consoleInstance.hide();
    document.body.removeChild(host);
  });
});

// Every head is clamped to the tallest one, measured off-screen once and cached. What
// the cache is keyed by decides whether a head that grew a row gets the space: keyed by
// model and hidden set alone, switching a channel back to COMP->EQ added a chip row the
// remembered height had no room for, and the head stayed clipped until something rebuilt
// the view under a different key (a model switch, a hide/show, a reload).
//
// jsdom lays nothing out, so the height comes from `headHeight` (console.test-util.ts):
// a stand-in that counts the head's chips. Only its direction is faithful — a head with
// more chips measures taller — which is the whole of what the cache key has to track.
// It doubles as the re-measure counter, since a call to it IS the view laying the strips
// out again; that is the only observable for a key term that changes no height, which is
// what the sample rate is (console.ts, `mainHeadHeight`).
describe("the head-height cache", () => {
  const chips = (head: HTMLElement): number => head.querySelectorAll(".con-chip").length;
  const px = (head: HTMLElement): number => 40 + 12 * chips(head);
  const headH = (h: ConsoleHost): string => h.host.style.getPropertyValue("--head-h");
  /** The tallest head as the stand-in measures it now, whatever the cache says. */
  const tallest = (h: ConsoleHost): number =>
    Math.max(...[...h.host.querySelectorAll<HTMLElement>(".con-head")].map(px));

  let h: ConsoleHost;
  let measures = 0;
  /** Mount with the content-derived head height, counting each off-screen measure. */
  const mount = (plan: Plan): ConsoleHost => {
    measures = 0;
    return consoleHost({
      modelId: "URX44V",
      plan,
      headHeight: (head) => {
        measures++;
        return px(head);
      },
    });
  };
  /** Every mono channel's COMP/EQ type at once — one channel's would not move the
   *  tallest head, since the others keep the openers it lost. */
  const setCompEq = (plan: Plan, type: number): void => {
    for (const [id, np] of Object.entries(plan.nodeParams))
      if (np?.compEqType !== undefined) plan.nodeParams[id] = { ...np, compEqType: type };
  };

  afterEach(() => h?.restore());

  /** The head's chips as text, over every strip — what a type change actually swaps. */
  const chipText = (h: ConsoleHost): string =>
    [...h.host.querySelectorAll<HTMLElement>(".con-head .con-chip")].map((c) => c.textContent).join(",");

  // The type change swaps what a mono strip's chips ARE — the morphing strip's own master
  // and its one opener stand where COMP's and EQ's two openers stand — and in SSMCS mode it
  // also costs one processing ROW, because SSMCS spends its spare slot on the SC chip and
  // the INS FX pair can then no longer share a row with EQ. So a spacer goes in beside EQ,
  // which is two chips in this stand-in's arithmetic: a row, not a rounding.
  //
  // What the cache has to do is therefore RE-MEASURE and land on the taller number, not
  // keep the one it had. Both are asserted, and so is the swap itself — without it a head
  // that never changed would satisfy the re-measure count on its own.
  it("re-measures when the COMP/EQ type changes, and follows the row it costs", () => {
    const plan = defaultPlan("URX44V");
    setCompEq(plan, COMP_EQ_SSMCS);
    h = mount(plan);
    const inSsmcs = headH(h);
    const chipsInSsmcs = chipText(h);
    const measuredOnce = measures;
    expect(measuredOnce).toBeGreaterThan(0);
    expect(inSsmcs).toBe(`${tallest(h)}px`);
    expect(chipsInSsmcs).toContain("SSMCS");

    setCompEq(plan, COMP_EQ_COMP_FIRST);
    h.view.refresh();

    expect(measures).toBeGreaterThan(measuredOnce);
    expect(chipText(h)).not.toBe(chipsInSsmcs);
    expect(chipText(h)).not.toContain("SSMCS");
    expect(headH(h)).toBe(`${tallest(h)}px`);
    // One row exactly, and in the direction that says which of the two modes is taller.
    // A row is two chips wide, and the stand-in prices a chip at 12 (`px`, above).
    expect(parseInt(inSsmcs) - parseInt(headH(h))).toBe(2 * 12);
  });

  // The rate is the other key term, and it is in the key for a different reason: it
  // changes what a stereo head CARRIES (above 96 kHz the EQ opener goes) without changing
  // its height, because the parity spacer takes the freed slot. So what a rate change has
  // to produce is the re-measure — the height it lands on is the same one.
  it("re-measures when the sample rate changes, at the same height", () => {
    const plan = defaultPlan("URX44V");
    h = mount(plan);
    const at48 = headH(h);
    const measuredOnce = measures;
    expect(measuredOnce).toBeGreaterThan(0);

    plan.sampleRate = 192000;
    h.view.refresh();

    expect(measures).toBeGreaterThan(measuredOnce);
    expect(headH(h)).toBe(at48);
    expect(headH(h)).toBe(`${tallest(h)}px`);
  });

  // The input stage a channel's head carries is its source's: a jack's +48V and Clip Safe chips,
  // HI-Z where that jack has it, none for a channel on no source. So a rewire is a key term too.
  it.each<[string, (plan: Plan) => void]>([
    [
      "CH 1/2 onto the jacks with HI-Z",
      (plan) => {
        for (const ch of ["ch1", "ch2"]) setExclusiveConnection(plan, "in.micline_3_4:out", `${ch}:in`, "source");
      },
    ],
    [
      "every mono channel onto no source",
      (plan) => {
        plan.connections = plan.connections.filter((c) => !(/^ch\d:in$/.test(c.to) && c.kind === "source"));
      },
    ],
  ])("re-measures when a rewire changes a head's chips: %s", (_name, rewire) => {
    const plan = defaultPlan("URX44V");
    for (const ch of ["ch1", "ch2", "ch3", "ch4"])
      setExclusiveConnection(plan, "in.micline_1_2:out", `${ch}:in`, "source");
    h = mount(plan);
    const before = chipText(h);
    const measuredOnce = measures;

    rewire(plan);
    h.view.refresh();

    expect(chipText(h), "the premise: the chips changed").not.toBe(before);
    expect(measures).toBeGreaterThan(measuredOnce);
    expect(headH(h)).toBe(`${tallest(h)}px`);
  });

  // …and it is still a cache. A re-render that changes none of its inputs must not pay
  // for a second off-screen build of every strip — which is the cost the key exists to
  // avoid, and what a key of "everything" would give up.
  it("does not re-measure when nothing that shapes a head changed", () => {
    h = mount(defaultPlan("URX44V"));
    const measuredOnce = measures;
    expect(measuredOnce).toBeGreaterThan(0);

    h.view.refresh();

    expect(measures).toBe(measuredOnce);
  });
});

// A device read that could not read a jack or a source leaves the plan's value on every strip
// reading it, so the gain knob there carries the board's "?" and says why.
describe("a gain the device read could not confirm", () => {
  let h: ConsoleHost;
  afterEach(() => h?.restore());
  const knob = (id: string, label: string): HTMLElement =>
    h.strip(id).root.querySelector<HTMLElement>(`.con-knob[aria-label="${label}"]`)!;

  it("marks the knob of every strip reading an unread jack or source, and of no other", () => {
    const plan = defaultPlan("URX44V");
    plan.unreadNodes = new Set(["in.micline_1_2", "in.aux"]);
    h = consoleHost({ modelId: "URX44V", plan });
    for (const [id, label] of [
      ["ch1", "A.Gain"],
      ["ch2", "A.Gain"],
      ["ch_5_6", "D.Gain"],
    ]) {
      expect(knob(id, label).querySelector(".con-unread")?.textContent, id).toBe("?");
      expect(knob(id, label).getAttribute("aria-description"), id).toBe(t().inspector.notReadFromDevice);
    }
    expect(knob("ch3", "A.Gain").querySelector(".con-unread"), "CH 3 reads a jack that was read").toBeNull();
    expect(knob("ch_7_8", "D.Gain").querySelector(".con-unread")).toBeNull();
  });

  // A strip's own node the read could not reach is marked on the strip itself, as the board
  // marks the node: a "?" on the scribble's right corner (the ON lamp holds the left one), and
  // the reason on its description. Nothing else on the strip changes.
  it("marks the scribble of a strip whose own node was not read, and of no other", () => {
    const plan = defaultPlan("URX44V");
    plan.unreadNodes = new Set(["ch1", "bus.mix2"]);
    h = consoleHost({ modelId: "URX44V", plan });
    const scrib = (id: string): HTMLElement => h.strip(id).root.querySelector<HTMLElement>(".con-scribble")!;
    for (const id of ["ch1", "bus.mix2"]) {
      const badge = scrib(id).querySelector<HTMLElement>(".con-unread");
      expect(badge?.textContent, id).toBe("?");
      expect(badge?.getAttribute("aria-hidden"), id).toBe("true");
      expect(badge?.title, id).toBe(t().inspector.notReadFromDevice);
      expect(h.strip(id).root.getAttribute("aria-description"), id).toBe(spoken(t().inspector.notReadFromDevice));
    }
    for (const id of ["ch2", "bus.mix1"]) {
      expect(scrib(id).querySelector(".con-unread"), id).toBeNull();
      expect(h.strip(id).root.getAttribute("aria-description"), id).toBeNull();
    }
    expect(h.strip("ch1").root.classList.contains("inactive"), "not drawn as a disabled strip").toBe(false);
    expect(knob("ch1", "A.Gain").querySelector(".con-unread"), "its jack was read").toBeNull();
  });
});

// The morphing strip's own master, which is the one head chip whose value does not sit at
// the top level of `nodeParams` — `boolChip`'s writer cannot reach it, so the strip builds
// its own. What that costs is a second writer for one flag, and nothing else asserted it
// wrote anywhere: the E2E case beside it only asks that the chip EXISTS.
describe("the SSMCS chip", () => {
  let h: ConsoleHost;
  afterEach(() => h?.restore());

  const mount = (): ConsoleHost => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, compEqType: COMP_EQ_SSMCS };
    return consoleHost({ modelId: "URX44V", plan });
  };
  const chip = (host: ConsoleHost, label: string): HTMLElement =>
    [...host.host.querySelectorAll<HTMLElement>(".con-chip")].find((c) => c.textContent === label)!;

  it("writes the strip's own on flag, and lights with it", () => {
    h = mount();
    const c = chip(h, "SSMCS");
    // It ships on, and the plan's nested value is what the chip reads.
    expect(c.getAttribute("aria-pressed")).toBe("true");

    c.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(h.plan.nodeParams.ch1?.ssmcs?.on).toBe(false);
    expect(chip(h, "SSMCS").getAttribute("aria-pressed")).toBe("false");

    // The rest of the strip's values are a level down from the flag and survive it: a
    // writer that replaced `ssmcs` instead of merging into it would take them with it.
    expect(h.plan.nodeParams.ch1?.ssmcs?.comp?.attack).toBeDefined();

    chip(h, "SSMCS").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(h.plan.nodeParams.ch1?.ssmcs?.on).toBe(true);
  });

  it("is not offered on a channel in the other bank", () => {
    h = consoleHost({ modelId: "URX44V" });
    expect(chip(h, "SSMCS")).toBeUndefined();
    // The positive control: the chips this strip DOES carry are found the same way.
    expect(chip(h, "GATE")).toBeDefined();
  });

  /** What each opener chip on CH 1's head says it opens, in the order they are laid out.
   *  By aria-label rather than by position: every opener carries the same "▸" glyph, so
   *  a count answers nothing about which screen a press reaches. */
  const openers = (host: ConsoleHost): string[] =>
    [...host.strip("ch1").root.querySelectorAll<HTMLElement>(".con-chip-open")].map(
      (c) => c.getAttribute("aria-label") ?? "",
    );

  // The morphing bank carries ONE opener, beside its own chip: its COMP and EQ faces are
  // reached from inside the screen, and the strip's COMP and EQ chips read exactly as they
  // do on a channel that has no strip at all. Asserted by what each opener opens — the
  // chips are identical glyphs, so a count answers nothing about which screen a press
  // reaches, and a position follows whatever was inserted above it.
  //
  // INS FX wears the same glyph and is deliberately not in either list: it is the one
  // disclosure in this row that opens a POPOVER rather than a screen, because the effect
  // type has to be settled before a screen has anything to show. Named here so that its
  // absence is a statement rather than an omission — and asserted as present, so a row
  // that stopped carrying it cannot pass as this rule holding.
  const insFxOpen = (h: ConsoleHost): string[] =>
    [...h.strip("ch1").root.querySelectorAll<HTMLElement>(".con-ifxopen")].map(
      (c) => c.getAttribute("aria-label") ?? "",
    );

  it("carries one opener in the morphing bank and three in the other", () => {
    h = mount();
    expect(openers(h)).toEqual([t().dynTuning.gate.open, t().dynTuning.ssmcs.open, t().console.insFxOpen]);
    expect(insFxOpen(h)).toEqual([t().console.insFxOpen]);

    h.restore();
    h = consoleHost({ modelId: "URX44V" });
    expect(openers(h)).toEqual([
      t().dynTuning.gate.open,
      t().dynTuning.comp.open,
      t().dynTuning.eq.open,
      t().console.insFxOpen,
    ]);
    expect(insFxOpen(h)).toEqual([t().console.insFxOpen]);
    // The opener and the chip beside it are two buttons, so they carry two names.
    expect(t().console.insFxOpen).not.toBe(t().inspector.insertFx);
  });

  // A tuning screen asks the rack for the control that opens it once it closes, by what that
  // control opens. The bank's faces share the one opener beside the SSMCS chip.
  it("hands focus to the opener a closing screen names, the bank's faces to the bank's one", () => {
    h = mount();
    const focusedLabel = (): string | null =>
      (document.activeElement as HTMLElement | null)?.getAttribute("aria-label") ?? null;
    for (const kind of ["ssmcs", "ssmcsComp", "ssmcsEq"] as const) {
      (document.activeElement as HTMLElement | null)?.blur();
      h.view.focusOpener(kind, "ch1");
      expect(focusedLabel(), kind).toBe(t().dynTuning.ssmcs.open);
      expect(h.strip("ch1").root.contains(document.activeElement), kind).toBe(true);
    }
    h.view.focusOpener("gate", "ch1");
    expect(focusedLabel()).toBe(t().dynTuning.gate.open);

    h.restore();
    h = consoleHost({ modelId: "URX44V" });
    h.view.focusOpener("insfx", "ch1");
    expect(document.activeElement).toBe(h.strip("ch1").root.querySelector(".con-ifxopen"));
    // The ducker's opener sits on the strip of the channel it hangs under, and opens the
    // ducker node's own screen.
    h.view.focusOpener("ducker", "out.ducker1");
    expect(focusedLabel()).toBe(t().dynTuning.ducker.open);
    expect(h.strip("ch_5_6").root.contains(document.activeElement)).toBe(true);
  });
});

describe("a bus's EQ opener", () => {
  let h: ConsoleHost | undefined;
  afterEach(() => {
    h?.restore();
    h = undefined;
  });

  const opener = (id: string): HTMLElement => h!.strip(id).root.querySelector<HTMLElement>(".con-eqopen")!;
  const face = (id: string): HTMLElement =>
    h!.strip(id).root.querySelector<HTMLElement>(`[data-ctl="${controlId(id, "eqOn")}"]`)!;
  const pop = (): HTMLElement => h!.host.querySelector<HTMLElement>(".con-ifxpop")!;
  const row = (type: number): HTMLElement => pop().querySelector<HTMLElement>(`[data-ctl="eqtype:${type}"]`)!;
  const launcher = (): HTMLElement => pop().querySelector<HTMLElement>('[data-ctl="open-screen"]')!;
  const busPlan = (geq: readonly string[], np: Plan["nodeParams"][string] = {}): Plan => {
    const plan = defaultPlan("URX44V");
    for (const id of geq) plan.nodeParams[id] = { ...plan.nodeParams[id], eqType: EQ_TYPE_GEQ, ...np };
    return plan;
  };

  // The face names the EQ the bus runs, and a channel's EQ keeps its plain opener.
  it("reads GEQ on a bus that runs Flex12GEQ, and a channel's opener still opens its screen", () => {
    h = consoleHost({ plan: busPlan(["bus.mix2"]) });
    expect(["bus.mix1", "bus.mix2", "bus.stereo"].map((id) => face(id).textContent)).toEqual([
      t().console.eq,
      t().console.geq,
      t().console.eq,
    ]);
    const ch = h.strip("ch1").root.querySelector<HTMLElement>('[data-dyn-open="eq"]')!;
    expect(ch.classList.contains("con-eqopen")).toBe(false);
    ch.click();
    expect(h.opened).toEqual([{ kind: "eq", id: "ch1" }]);
    expect(pop().hidden).toBe(true);
  });

  // The 4-band screen's values are kept on a bus that runs Flex12GEQ but do not reach the
  // signal, so the launcher goes to the screen of the EQ the bus runs.
  it("opens the EQ Type popover, whose launcher opens the screen of the EQ the bus runs", () => {
    h = consoleHost({ plan: busPlan(["bus.mix2"]) });
    expect(opener("bus.mix2").getAttribute("aria-label")).toBe(t().inspector.eqType);
    for (const [id, kind, active] of [
      ["bus.mix1", "eq", "4band PEQ"],
      ["bus.mix2", "geq", "Flex12GEQ"],
      ["bus.stereo", "eq", "4band PEQ"],
    ] as const) {
      opener(id).click();
      expect(pop().hidden, id).toBe(false);
      expect(opener(id).getAttribute("aria-expanded"), id).toBe("true");
      expect(pop().querySelector(".ph .cat")!.textContent).toBe(t().inspector.eqType);
      expect([...pop().querySelectorAll(".irow")].map((r) => r.textContent)).toEqual(["4band PEQ", "Flex12GEQ"]);
      expect(pop().querySelector(".irow.active")!.textContent, id).toBe(active);
      expect(launcher().textContent, id).toBe(t().dynTuning[kind].open);
      expect(opener(id).dataset.dynOpen, "what focusOpener finds it by").toBe(kind);
      launcher().click();
      expect(pop().hidden, id).toBe(true);
    }
    expect(h.opened).toEqual([
      { kind: "eq", id: "bus.mix1" },
      { kind: "geq", id: "bus.mix2" },
      { kind: "eq", id: "bus.stereo" },
    ]);
    expect(h.changes(), "opening a screen writes nothing").toBe(0);
  });

  it("writes Flex12GEQ with the EQ ON, the [GEQ] and a MIX's GEQ Link, renames the face and opens the GEQ screen", () => {
    const plan = defaultPlan("URX44V");
    const sides = ["geq.sides.0.on", "geq.sides.1.on"];
    for (const id of ["bus.mix1", "bus.stereo"]) {
      const geq = plan.nodeParams[id]?.geq;
      plan.nodeParams[id] = {
        ...plan.nodeParams[id],
        eqOn: false,
        geq: { ...geq, link: 1, sides: geq?.sides?.map((s) => ({ ...s, on: false })) },
      };
    }
    h = consoleHost({ plan });
    opener("bus.mix1").click();
    row(EQ_TYPE_GEQ).click();
    const mix = h.plan.nodeParams["bus.mix1"]!;
    expect([mix.eqType, mix.eqOn, mix.geq?.sides?.map((s) => s.on), mix.geq?.link]).toEqual([
      EQ_TYPE_GEQ,
      true,
      [true, true],
      0,
    ]);
    expect(h.changeKeys().at(-1)).toEqual(
      ["eqType", "eqOn", ...sides, "geq.link"].map((k) => nodeParamContestPath("bus.mix1", k)),
    );
    expect(pop().hidden).toBe(true);
    expect(face("bus.mix1").textContent).toBe(t().console.geq);
    expect(opener("bus.mix1").dataset.dynOpen).toBe("geq");
    expect(h.opened).toEqual([{ kind: "geq", id: "bus.mix1" }]);

    // STEREO's link is not the type's to move.
    opener("bus.stereo").click();
    row(EQ_TYPE_GEQ).click();
    expect(h.plan.nodeParams["bus.stereo"]!.geq?.link).toBe(1);
    expect(h.changeKeys().at(-1)).toEqual(
      ["eqType", "eqOn", ...sides].map((k) => nodeParamContestPath("bus.stereo", k)),
    );

    // And back: the same switches, and the 4-band screen.
    opener("bus.mix1").click();
    row(EQ_TYPE_PEQ).click();
    expect(h.plan.nodeParams["bus.mix1"]!.eqType).toBe(EQ_TYPE_PEQ);
    expect(h.changeKeys().at(-1)).toEqual(
      ["eqType", "eqOn", ...sides, "geq.link"].map((k) => nodeParamContestPath("bus.mix1", k)),
    );
    expect(face("bus.mix1").textContent).toBe(t().console.eq);
    expect(h.opened.at(-1)).toEqual({ kind: "eq", id: "bus.mix1" });
  });

  it("opens the screen of the type the bus runs, writing nothing, when that row is picked again", () => {
    h = consoleHost({ plan: busPlan(["bus.mix2"]) });
    for (const [id, type, kind] of [
      ["bus.mix1", EQ_TYPE_PEQ, "eq"],
      ["bus.mix2", EQ_TYPE_GEQ, "geq"],
      ["bus.stereo", EQ_TYPE_PEQ, "eq"],
    ] as const) {
      opener(id).click();
      row(type).click();
      expect(pop().hidden, id).toBe(true);
      expect(h.opened.at(-1), id).toEqual({ kind, id });
    }
    expect(h.changes(), "picking the type the bus already runs leaves the plan as saved").toBe(0);
  });

  it("holds Flex12GEQ off above 48 kHz with its ceiling beside it", () => {
    const plan = defaultPlan("URX44V");
    plan.sampleRate = 96_000;
    h = consoleHost({ plan });
    opener("bus.mix1").click();
    const geq = row(EQ_TYPE_GEQ);
    expect(geq.classList.contains("off")).toBe(true);
    expect(geq.getAttribute("aria-disabled")).toBe("true");
    expect(geq.title).toBe(t().inspector.geqRateLocked);
    expect(geq.querySelector(".why")!.textContent).toBe(t().console.insFxMax("48 kHz"));
    geq.click();
    expect([h.changes(), h.plan.nodeParams["bus.mix1"]!.eqType ?? EQ_TYPE_PEQ]).toEqual([0, EQ_TYPE_PEQ]);
    expect(row(EQ_TYPE_PEQ).classList.contains("off"), "the type it runs stays pickable").toBe(false);
  });

  // The bus carries the INS FX popover on the same element, so each disclosure has to ask
  // whether the popover is ITS before it reads a press as the second one that closes it.
  it("closes on its own second press, and gives way to the strip's INS FX", () => {
    h = consoleHost();
    opener("bus.stereo").click();
    h.strip("bus.stereo").root.querySelector<HTMLElement>(".con-ifxopen")!.click();
    expect(pop().hidden).toBe(false);
    expect(pop().querySelector(".ph .cat")!.textContent).toBe(t().console.insFxType);
    opener("bus.stereo").click();
    expect(pop().querySelector(".ph .cat")!.textContent).toBe(t().inspector.eqType);
    opener("bus.stereo").click();
    expect(pop().hidden).toBe(true);
    expect(opener("bus.stereo").getAttribute("aria-expanded")).toBe("false");
  });

  // A device follow repaints the one strip; the list it re-opens reads the type the unit moved to.
  it("re-reads the type when a one-strip repaint re-opens the list", () => {
    h = consoleHost();
    opener("bus.mix1").click();
    row(EQ_TYPE_PEQ).focus();
    h.plan.nodeParams["bus.mix1"] = { ...h.plan.nodeParams["bus.mix1"], eqType: EQ_TYPE_GEQ };
    h.view.refreshStrip("bus.mix1");
    expect(pop().hidden, "still open").toBe(false);
    expect(pop().querySelector(".irow.active")!.textContent).toBe("Flex12GEQ");
    expect(launcher().textContent).toBe(t().dynTuning.geq.open);
    expect(opener("bus.mix1").getAttribute("aria-expanded"), "on the rebuilt strip").toBe("true");
    expect(document.activeElement, "the same row of the rebuilt list").toBe(row(EQ_TYPE_PEQ));
    expect(face("bus.mix1").textContent).toBe(t().console.geq);
  });

  it("is where the focus lands when the screen it opened closes", () => {
    h = consoleHost({ plan: busPlan(["bus.mix2"]) });
    h.view.focusOpener("geq", "bus.mix2");
    expect(document.activeElement).toBe(opener("bus.mix2"));
    h.view.focusOpener("eq", "bus.stereo");
    expect(document.activeElement).toBe(opener("bus.stereo"));
  });
});

// While a MONITOR plays the CUE bus during Live sync — anything is cued and its Cue Interrupt is
// on — its strip's meter column and readout show the CUE bus, with the monitor's own meter kept
// as a thin line beside it. The switch reads the app's [CUE] flags, the plan's Cue Interrupt and
// the session, never the CUE bus's level, so a cue of something silent switches it too.
describe("the CUE bus over the MONITOR strips", () => {
  let h: ConsoleHost | undefined;
  afterEach(() => {
    h?.restore();
    h = undefined;
  });

  /** The [CUE] flags as the app keeps them, switched by the case. */
  const flags = (...cued: string[]): { on: Set<string>; hooks: ConsoleCueHooks } => {
    const on = new Set(cued);
    return {
      on,
      hooks: {
        has: (n) => on.has(n),
        any: () => on.size > 0,
        set: (n, v) => void (v ? on.add(n) : on.delete(n)),
        enabled: () => true,
      },
    };
  };
  /** A plan whose monitors' Cue Interrupt is as given (the factory has both on). */
  const planWith = (mon1: boolean, mon2: boolean): Plan => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["bus.mon1"] = { ...plan.nodeParams["bus.mon1"], cueInterrupt: mon1 };
    plan.nodeParams["bus.mon2"] = { ...plan.nodeParams["bus.mon2"], cueInterrupt: mon2 };
    return plan;
  };
  type Ref = {
    root: HTMLElement;
    readMtr: HTMLElement;
    lanes: Array<{ v: number }>;
    tap: MeterTap | null;
    cue?: { lanes: Array<{ v: number }> };
  };
  type Priv = { store: MeterStore; subSig: string; refs: Map<string, Ref> };
  const priv = (host: ConsoleHost): Priv => host.view as unknown as Priv;
  const ref = (host: ConsoleHost, id: string): Ref => priv(host).refs.get(id)!;
  const shown = (host: ConsoleHost, id: string): boolean => ref(host, id).root.classList.contains("cue-over");
  const caption = (host: ConsoleHost, id: string): string | null =>
    ref(host, id).root.querySelector(".con-readout .mtr .cap2")!.textContent;
  const reads = (host: ConsoleHost, id: string): string | null => ref(host, id).readMtr.textContent;
  const cueLanes = (host: ConsoleHost, id: string): number[] => ref(host, id).cue!.lanes.map((ln) => ln.v);
  /** Each monitor's own meter (L -36 / R -34 dBFS) and the CUE bus (L -20 / R -14 dBFS), raw. */
  const feed = (host: ConsoleHost, cueL = -200, cueR = -140): void => {
    const store = priv(host).store;
    for (const x of [0, 2]) {
      store.apply({ meterId: 129, x, value: -360 });
      store.apply({ meterId: 129, x: x + 1, value: -340 });
    }
    store.apply({ meterId: 128, x: 0, value: cueL });
    store.apply({ meterId: 128, x: 1, value: cueR });
  };
  const MONITORS = ["bus.mon1", "bus.mon2"];

  it("subscribes the CUE bus's meter once, beside every strip's own, cued or not", () => {
    h = consoleHost({ live: true, cue: flags().hooks });
    const sig = priv(h).subSig.split(",");
    const strips = tapAddrs([...priv(h).refs.values()].flatMap((r) => r.tap ?? []));
    expect(new Set(sig)).toEqual(new Set([...strips.map((a) => a.join(":")), "128:0", "128:1"]));
    expect(sig.length).toBe(strips.length + 2);
  });

  it("subscribes nothing with Live sync off", () => {
    h = consoleHost({ cue: flags("ch_7_8").hooks });
    expect(priv(h).subSig).toBe("");
  });

  it("shows the CUE bus on each monitor whose Cue Interrupt is on while anything is cued", () => {
    const f = flags();
    h = consoleHost({ live: true, cue: f.hooks });
    feed(h);
    h.frame();
    for (const id of MONITORS) {
      expect(shown(h, id), id).toBe(false);
      expect(caption(h, id), id).toBe(t().console.readMeter);
      expect(reads(h, id), id).toBe("-34.0");
    }

    f.on.add("ch_7_8");
    h.view.syncCues();
    for (const id of MONITORS) {
      expect(shown(h, id), id).toBe(true);
      expect(caption(h, id), id).toBe(t().console.cueChip);
      // Written in the same task, not on the next throttled readout frame.
      expect(reads(h, id), id).toBe("-14.0");
    }
    h.frame();
    for (const id of MONITORS) {
      const [l, r] = cueLanes(h, id);
      expect(l, id).toBeGreaterThan(0);
      expect(r, id).toBeGreaterThan(l);
      // The monitor's own lanes keep running: they are the thin line.
      expect(ref(h, id).lanes[0].v, id).toBeGreaterThan(0);
    }
    // STEREO is not one of them, and carries no CUE column at all.
    expect(ref(h, "bus.stereo").root.classList.contains("cue-over")).toBe(false);
    expect(ref(h, "bus.stereo").root.querySelector(".con-meter.cue-meter")).toBeNull();
  });

  it("shows it only on the monitor whose Cue Interrupt is on", () => {
    h = consoleHost({ live: true, plan: planWith(false, true), cue: flags("ch_7_8").hooks });
    feed(h);
    h.frame();
    expect(shown(h, "bus.mon1")).toBe(false);
    expect(reads(h, "bus.mon1")).toBe("-34.0");
    expect(shown(h, "bus.mon2")).toBe(true);
    expect(reads(h, "bus.mon2")).toBe("-14.0");
  });

  it("shows it on neither monitor with both Cue Interrupts off", () => {
    h = consoleHost({ live: true, plan: planWith(false, false), cue: flags("ch_7_8").hooks });
    feed(h);
    h.frame();
    for (const id of MONITORS) {
      expect(shown(h, id), id).toBe(false);
      expect(caption(h, id), id).toBe(t().console.readMeter);
      expect(reads(h, id), id).toBe("-34.0");
    }
  });

  it("follows a press on a monitor's C.INT, in place", () => {
    h = consoleHost({ live: true, cue: flags("ch_7_8").hooks });
    feed(h);
    h.frame();
    const root = ref(h, "bus.mon1").root;
    const cint = (): HTMLElement =>
      ref(h!, "bus.mon1").root.querySelector<HTMLElement>(`[data-ctl="${controlId("bus.mon1", "cueInterrupt")}"]`)!;
    cint().click();
    expect(shown(h, "bus.mon1")).toBe(false);
    expect(reads(h, "bus.mon1")).toBe("-34.0");
    expect(shown(h, "bus.mon2")).toBe(true);
    cint().click();
    expect(shown(h, "bus.mon1")).toBe(true);
    expect(reads(h, "bus.mon1")).toBe("-14.0");
    expect(ref(h, "bus.mon1").root).toBe(root);
  });

  it("raises a CUE column a C.INT press showed again to the CUE bus's reading, with no new reading", () => {
    h = consoleHost({ live: true, cue: flags("ch_7_8").hooks });
    feed(h);
    untilRest(h);
    const cint = (): HTMLElement =>
      ref(h!, "bus.mon1").root.querySelector<HTMLElement>(`[data-ctl="${controlId("bus.mon1", "cueInterrupt")}"]`)!;
    cint().click();
    untilRest(h);
    cint().click();
    // Shown again from the floor, under a reading the store has held all along.
    expect(cueLanes(h, "bus.mon1")).toEqual([0, 0]);
    untilRest(h);
    expect(cueLanes(h, "bus.mon1").every((v) => v > 0)).toBe(true);
  });

  it("shows each monitor's own reading again the moment the last cue goes off", () => {
    const f = flags("ch_7_8");
    h = consoleHost({ live: true, cue: f.hooks });
    feed(h);
    h.frame();
    expect(reads(h, "bus.mon1")).toBe("-14.0");

    f.on.clear();
    h.view.syncCues();
    for (const id of MONITORS) {
      expect(shown(h, id), id).toBe(false);
      expect(caption(h, id), id).toBe(t().console.readMeter);
      expect(reads(h, id), id).toBe("-34.0");
      // The CUE lanes rest at the floor, so a later cue raises them from there.
      expect(cueLanes(h, id), id).toEqual([0, 0]);
    }
  });

  it("shows the CUE bus on a cue of something silent, at its floor", () => {
    h = consoleHost({ live: true, cue: flags("ch1").hooks });
    feed(h, -1280, -1280);
    h.frame();
    expect(shown(h, "bus.mon1")).toBe(true);
    expect(reads(h, "bus.mon1")).toBe("-∞");
    expect(ref(h, "bus.mon1").readMtr.classList.contains("off")).toBe(true);
    expect(cueLanes(h, "bus.mon1")).toEqual([0, 0]);
  });

  it('holds "—" until the CUE bus has streamed, rather than the monitor\'s own reading', () => {
    const f = flags();
    h = consoleHost({ live: true, cue: f.hooks });
    priv(h).store.apply({ meterId: 129, x: 0, value: -360 });
    h.frame();
    expect(reads(h, "bus.mon1")).toBe("-36.0");
    f.on.add("ch1");
    h.view.syncCues();
    expect(reads(h, "bus.mon1")).toBe("—");
  });

  it("shows the monitors' own meters with Live sync off, whatever the flags say, and switches as the session does", () => {
    h = consoleHost({ cue: flags("ch_7_8").hooks });
    expect(shown(h, "bus.mon1")).toBe(false);
    h.view.setLive(true);
    expect(shown(h, "bus.mon1")).toBe(true);
    h.view.setLive(false);
    expect(shown(h, "bus.mon1")).toBe(false);
    expect(caption(h, "bus.mon1")).toBe(t().console.readMeter);
  });

  it("switches a hidden view in place when the session ends", () => {
    h = consoleHost({ live: true, cue: flags("ch_7_8").hooks });
    expect(shown(h, "bus.mon1")).toBe(true);
    h.view.hide();
    h.view.setLive(false);
    expect(shown(h, "bus.mon1")).toBe(false);
  });

  it("keeps showing the CUE bus across a re-render and a rebuild of the strip, its bars carried", () => {
    h = consoleHost({ live: true, cue: flags("ch_7_8").hooks });
    feed(h);
    h.frame();
    const lit = cueLanes(h, "bus.mon1")[1];
    h.view.refresh();
    expect(shown(h, "bus.mon1")).toBe(true);
    expect(cueLanes(h, "bus.mon1")[1]).toBeCloseTo(lit, 5);
    expect(reads(h, "bus.mon1")).toBe("-14.0");
    h.view.refreshStrip("bus.mon1");
    expect(shown(h, "bus.mon1")).toBe(true);
    expect(cueLanes(h, "bus.mon1")[1]).toBeCloseTo(lit, 5);
    expect(reads(h, "bus.mon1")).toBe("-14.0");
  });

  // The switch happens in place: the strip is not rebuilt, so a fader being dragged or focused
  // keeps its element.
  it("switches without rebuilding the strip", () => {
    const f = flags();
    h = consoleHost({ live: true, cue: f.hooks });
    const root = ref(h, "bus.mon1").root;
    f.on.add("ch1");
    h.view.syncCues();
    expect(ref(h, "bus.mon1").root).toBe(root);
    expect(shown(h, "bus.mon1")).toBe(true);
  });

  type Lane = { v: number; pk: number; over: number; clip: HTMLElement };
  const lanesOf = (host: ConsoleHost, id: string, which: "cue" | "own"): Lane[] => {
    const r = ref(host, id) as unknown as { lanes: Lane[]; cue: { lanes: Lane[] } };
    return which === "cue" ? r.cue.lanes : r.lanes;
  };
  const MODEL_LIST = ["URX44V", "URX22", "URX44"] as const;

  // A rebuild carries a column's bars only while that column is shown before and after it. One the
  // unit's own Cue Interrupt hid and then showed again starts from the floor, rather than with the
  // bars, peak and OVER latch it had when it was hidden. The unit's C.INT reaches the view as a plan
  // value and a rebuild — of the whole console, or of the one strip — which is what device follow
  // does; the C.INT chip's own press switches the strip in place instead.
  //
  // Either half of the rule alone keeps this path at the floor; the next case is the one the "after"
  // half answers. The "before" half guards a state no path produces — a column hidden in the
  // console is built at the floor, is not painted, and is reset when it is hidden in place — so a
  // mutation dropping it alone leaves every case green.
  for (const modelId of MODEL_LIST)
    for (const mon of MONITORS)
      for (const rebuild of ["console", "strip"] as const)
        it(`starts a CUE column the unit hid and showed again from the floor (${modelId}, ${mon}, ${rebuild})`, () => {
          const plan = defaultPlan(modelId);
          h = consoleHost({ modelId, plan, live: true, cue: flags("ch1").hooks });
          const redo = (): void => (rebuild === "console" ? h!.view.refresh() : h!.view.refreshStrip(mon));
          const store = priv(h).store;
          // The CUE bus clipping: its bars, its peak and its OVER latch all lit.
          store.apply({ meterId: 128, x: 0, value: METER_OVER_RAW });
          store.apply({ meterId: 128, x: 1, value: METER_OVER_RAW });
          h.frame();
          expect(lanesOf(h, mon, "cue").every((ln) => ln.v > 0 && ln.pk > 0 && ln.over > 0)).toBe(true);
          // The unit turns the Cue Interrupt off, the CUE bus falls silent, and the unit turns it on.
          plan.nodeParams[mon] = { ...plan.nodeParams[mon], cueInterrupt: false };
          redo();
          expect(shown(h, mon)).toBe(false);
          store.apply({ meterId: 128, x: 0, value: -1280 });
          store.apply({ meterId: 128, x: 1, value: -1280 });
          h.frame();
          plan.nodeParams[mon] = { ...plan.nodeParams[mon], cueInterrupt: true };
          redo();
          expect(shown(h, mon)).toBe(true);
          for (const ln of lanesOf(h, mon, "cue")) {
            expect([ln.v, ln.pk, ln.over]).toEqual([0, 0, 0]);
            expect(ln.clip.style.getPropertyValue("--clip")).toBe("0");
          }
          expect(reads(h, mon)).toBe("-∞");
        });

  // Hidden by a rebuild (the unit's C.INT off), shown again in place (the CONSOLE's own C.INT chip):
  // the column the rebuild built hidden is the one the press shows, so nothing may be carried into it.
  for (const modelId of MODEL_LIST)
    for (const mon of MONITORS)
      for (const rebuild of ["console", "strip"] as const)
        it(`starts a CUE column a rebuild hid and the C.INT chip showed again from the floor (${modelId}, ${mon}, ${rebuild})`, () => {
          const plan = defaultPlan(modelId);
          h = consoleHost({ modelId, plan, live: true, cue: flags("ch1").hooks });
          const store = priv(h).store;
          store.apply({ meterId: 128, x: 0, value: METER_OVER_RAW });
          store.apply({ meterId: 128, x: 1, value: METER_OVER_RAW });
          h.frame();
          expect(lanesOf(h, mon, "cue").every((ln) => ln.v > 0 && ln.pk > 0 && ln.over > 0)).toBe(true);
          plan.nodeParams[mon] = { ...plan.nodeParams[mon], cueInterrupt: false };
          if (rebuild === "console") h.view.refresh();
          else h.view.refreshStrip(mon);
          expect(shown(h, mon)).toBe(false);
          store.apply({ meterId: 128, x: 0, value: -1280 });
          store.apply({ meterId: 128, x: 1, value: -1280 });
          h.frame();
          ref(h, mon)
            .root.querySelector<HTMLElement>(`[data-ctl="${controlId(mon, "cueInterrupt")}"]`)!
            .click();
          expect(shown(h, mon)).toBe(true);
          for (const ln of lanesOf(h, mon, "cue")) {
            expect([ln.v, ln.pk, ln.over]).toEqual([0, 0, 0]);
            expect(ln.clip.style.getPropertyValue("--clip")).toBe("0");
          }
          expect(reads(h, mon)).toBe("-∞");
        });

  for (const modelId of MODEL_LIST)
    for (const mon of MONITORS)
      it(`carries the CUE column and the monitor's own meter across rebuilds while it stays shown (${modelId}, ${mon})`, () => {
        h = consoleHost({ modelId, plan: defaultPlan(modelId), live: true, cue: flags("ch_7_8").hooks });
        feed(h);
        h.frame();
        const snap = () => ({
          cue: lanesOf(h!, mon, "cue").map((ln) => [ln.v, ln.pk]),
          own: lanesOf(h!, mon, "own").map((ln) => [ln.v, ln.pk]),
        });
        const before = snap();
        expect(before.cue.flat().every((n) => n > 0)).toBe(true);
        expect(before.own.flat().every((n) => n > 0)).toBe(true);
        h.view.refresh();
        expect(shown(h, mon)).toBe(true);
        expect(snap()).toEqual(before);
        h.view.refreshStrip(mon);
        expect(snap()).toEqual(before);
        expect(reads(h, mon)).toBe("-14.0");
      });

  // Every model reads the CUE bus meter today, so the gate is shown on a registry entry switched
  // off for the case.
  it("carries no CUE column on a model whose registry entry says the app does not read the meter", () => {
    const model = getModel("URX44");
    const was = model.cueMeter;
    model.cueMeter = false;
    try {
      h = consoleHost({ modelId: "URX44", live: true, cue: flags("ch1").hooks });
      expect(h.host.querySelector(".con-meter.cue-meter")).toBeNull();
      for (const id of MONITORS) expect(shown(h, id), id).toBe(false);
      expect(
        priv(h)
          .subSig.split(",")
          .filter((a) => a.startsWith("128:")),
      ).toEqual([]);
    } finally {
      model.cueMeter = was;
    }
  });

  for (const modelId of ["URX44V", "URX22", "URX44"] as const) {
    it(`carries the CUE column on the ${modelId}'s two MONITOR strips and nowhere else, and shows it there`, () => {
      h = consoleHost({ modelId, live: true, cue: flags("ch1").hooks });
      const holders = [...priv(h).refs.entries()].filter(([, r]) => r.root.querySelector(".con-meter.cue-meter"));
      expect(holders.map(([id]) => id)).toEqual(MONITORS);
      for (const id of MONITORS) expect(shown(h, id), id).toBe(true);
      expect(
        priv(h)
          .subSig.split(",")
          .filter((a) => a.startsWith("128:")),
      ).toEqual(["128:0", "128:1"]);
    });
  }
});

describe("a full re-render of the strip rack", () => {
  let h: ConsoleHost | undefined;
  afterEach(() => {
    h?.restore();
    h = undefined;
  });

  // A read made while the new strips are being built — the scribble strips take their rail
  // inks from the computed root — can have the engine lay the page out there and then. A
  // rack holding only part of the strips at that moment is shorter than its scroll offset,
  // which the engine clips to the left edge; so the rack is never left part-built.
  it("swaps every group in with one change, and reads the rail inks against a whole rack", () => {
    h = consoleHost({ modelId: "URX44V" });
    const rack = h.host.querySelector<HTMLElement>(".con-strips")!;
    const before = [...rack.children];
    const whole = rack.querySelectorAll(".con-strip").length;
    expect(before.length).toBeGreaterThan(1);
    const seen: number[] = [];
    const real = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      seen.push(rack.querySelectorAll(".con-strip").length);
      return real.call(window, el, pseudo);
    }) as typeof window.getComputedStyle;
    const watch = new MutationObserver(() => {});
    watch.observe(rack, { childList: true });
    try {
      h.view.refresh();
    } finally {
      window.getComputedStyle = real;
    }
    const changes = watch.takeRecords();
    watch.disconnect();
    expect(changes).toHaveLength(1);
    expect([...changes[0]!.removedNodes]).toEqual(before);
    expect([...changes[0]!.addedNodes]).toEqual([...rack.children]);
    // The build did read the computed root, so the case says something about where it read.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((n) => n === whole)).toBe(true);
  });
});

describe("the meter paint loop at rest", () => {
  let h: ConsoleHost | undefined;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    h?.restore();
    h = undefined;
    vi.useRealTimers();
  });
  /** Run frames until the loop stops, then let the readings hold still until the readouts settle. */
  const settled = (host: ConsoleHost): void => {
    untilRest(host);
    vi.runOnlyPendingTimers();
  };

  type Lane = { lv: number; lpk: number; lov: number; col: HTMLElement };
  type Ref = { readMtr: HTMLElement; lanes: Lane[] };
  type Priv = { store: MeterStore; refs: Map<string, Ref>; meterTap: Map<string, string> };
  const priv = (host: ConsoleHost): Priv => host.view as unknown as Priv;
  const ch1 = (host: ConsoleHost): Ref => priv(host).refs.get("ch1")!;
  const POST = { meterId: 115, x: 0 }; // CH 1 POST
  const INPUT = { meterId: 100, x: 0 }; // CH 1 INPUT

  it("moves one column of preformatted readings, with only the selected value exposed as text", () => {
    h = consoleHost({ live: true });
    const host = h;
    const cell = ch1(host).readMtr;
    const feed = (value: number) => {
      priv(host).store.apply({ ...POST, value });
      settled(host);
    };
    const column = () => cell.querySelector<HTMLElement>(".meter-values");
    expect(column()).toBeNull();
    feed(-599);
    const first = column()!;
    expect(first).not.toBeNull();
    expect(first.getAttribute("aria-hidden")).toBe("true");
    expect(first.dataset.levels!.split("\n")).toEqual(Array.from({ length: 600 }, (_, i) => (-i / 10).toFixed(1)));
    for (const value of [-599, -100, -99, -1, 0, METER_OVER_RAW]) {
      feed(value);
      const level = value === METER_OVER_RAW ? 0 : value;
      expect(column()).toBe(first);
      expect(first.style.transform).toBe(`translateY(${level * 100}%)`);
      expect(cell.textContent).toBe((level / 10).toFixed(1));
    }
    feed(-600);
    expect(column()).toBeNull();
    expect(cell.classList.contains("off")).toBe(true);
    expect(cell.querySelector(".glyph-inf")?.textContent).toBe("∞");
    feed(-187);
    expect(column()!.style.transform).toBe("translateY(-18700%)");
    expect(cell.classList.contains("off")).toBe(false);
    host.view.setLive(false);
    expect(column()).toBeNull();
    expect(cell.textContent).toBe("—");
  });

  it("stops once every lane rests where its reading puts it, and a changed reading starts it again", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: -100 }); // -10.0 dBFS
    expect(h.queuedFrames()).toBe(1);
    settled(h);
    const lit = ch1(h).lanes[0].lv;
    expect(lit).toBeGreaterThan(0);
    expect(ch1(h).lanes[0].lpk).toBe(lit);
    expect(ch1(h).readMtr.textContent).toBe("-10.0");
    // The unit sends the same value again: nothing is queued.
    store.apply({ ...POST, value: -100 });
    expect(h.queuedFrames()).toBe(0);
    store.apply({ ...POST, value: -300 });
    expect(h.queuedFrames()).toBe(1);
    h.frame();
    expect(ch1(h).lanes[0].lv).toBeLessThan(lit);
  });

  it("runs after the signal stops until the peak hold has fallen to the floor", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: -100 });
    untilRest(h);
    store.apply({ ...POST, value: -1280 });
    settled(h);
    const ln = ch1(h).lanes[0];
    expect([ln.lv, ln.lpk, ln.lov]).toEqual([0, 0, 0]);
    expect(ln.col.classList.contains("live")).toBe(false);
    expect(ch1(h).readMtr.textContent).toBe("-∞");
  });

  it("runs until an OVER no longer reported has faded, with the bar already at the top", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: METER_OVER_RAW });
    untilRest(h);
    expect(ch1(h).lanes[0].lov).toBe(100); // held lit while the unit reports the clip
    store.apply({ ...POST, value: 0 }); // 0 dBFS: the bar and the peak stay where they are
    untilRest(h);
    expect([ch1(h).lanes[0].lv, ch1(h).lanes[0].lpk, ch1(h).lanes[0].lov]).toEqual([100, 100, 0]);
  });

  // A change below the bars' resolution moves no lane, so the loop stops on the frame it wakes
  // on, which is a readout frame only one time in five.
  it("leaves every readout on the reading it rests on, whichever frame it stops on", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: -100 });
    settled(h);
    for (const value of [-101, -102, -103, -104, -105, -106]) {
      store.apply({ ...POST, value });
      settled(h);
      expect(ch1(h).readMtr.textContent).toBe((value / 10).toFixed(1));
    }
  });

  // The same changes arriving one after another, as a meter that moves sends them: each stops
  // the loop on the frame it wakes on, and the next one comes before the readings have held
  // still. The readout is rewritten on the loop's readout frames, not at every stop.
  it("leaves the readouts to the loop's own cadence while the readings keep changing", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: -100 });
    settled(h);
    const readout = ch1(h).readMtr;
    let shown = readout.textContent;
    let rewrites = 0;
    for (let n = 0; n < 20; n++) {
      vi.advanceTimersByTime(100); // the gap between two readings of a moving meter
      store.apply({ ...POST, value: n % 2 ? -100 : -101 });
      untilRest(h);
      if (readout.textContent !== shown) rewrites++;
      shown = readout.textContent;
    }
    expect(rewrites).toBeGreaterThan(0);
    expect(rewrites).toBeLessThanOrEqual(20 / 5);
    // Once the readings hold still, the readout comes to the last of them.
    vi.runOnlyPendingTimers();
    expect(readout.textContent).toBe("-10.0");
  });

  it("runs again after a strip is rebuilt onto a tap whose reading the store already holds", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    store.apply({ ...POST, value: -1280 });
    store.apply({ ...INPUT, value: -100 });
    untilRest(h);
    expect(ch1(h).lanes[0].lv).toBe(0);
    priv(h).meterTap.set("ch1", "input");
    h.view.refreshStrip("ch1");
    settled(h);
    expect(ch1(h).lanes[0].lv).toBeGreaterThan(0);
    expect(ch1(h).readMtr.textContent).toBe("-10.0");
  });

  it("does not start for a reading while the console is hidden or its meters are lent", () => {
    h = consoleHost({ live: true });
    const store = priv(h).store;
    h.view.hide();
    store.apply({ ...POST, value: -100 });
    expect(h.queuedFrames()).toBe(0);
    h.view.show();
    untilRest(h);
    h.view.releaseMeters();
    store.apply({ ...POST, value: -200 });
    expect(h.queuedFrames()).toBe(0);
  });
});
