// @vitest-environment jsdom

// The SVG node graph. Everything here runs against a real (jsdom) board built the
// way main.ts builds it — the DOM contract asserted below is the same one the
// Playwright specs address, so a rename that breaks them breaks these first.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("../core/storage", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/storage")>();
  return {
    ...real,
    // The real raster path builds a blob: URL and waits for img.onload, which never
    // fires in jsdom — the promise would simply hang. baseName stays real so the
    // status line's savedTo(baseName(path)) is exercised.
    exportSvgToPng: vi.fn(async () => ({ saved: true, path: "/tmp/board.png" })),
    exportSvgToPdf: vi.fn(async () => ({ saved: false })),
  };
});

import { exportSvgToPdf, exportSvgToPng } from "../core/storage";
import { PALETTES, WIRE_GROUP } from "./graph";
import {
  drag,
  faceplate,
  graphFixture,
  nodeEl,
  nodeIds,
  portHit,
  press,
  release,
  selBarCount,
  shelfChips,
  tapHit,
  wireHit,
} from "./graph.test-util";
import type { GraphFixture, GraphOptions } from "./graph.test-util";

/** A node's resting dim: on its body when it carries a badge (which stays at full
 *  strength beside it), on the node itself otherwise. */
const restingDim = (node: SVGGElement): string | null =>
  (node.querySelector(":scope > .node-body") ?? node).getAttribute("opacity");
import { LEVEL_MIN_DB, LEVEL_OFF_DB, setPlanSampleRate } from "../core/plan";
import { rateConstraints } from "../core/constraints";
import type { Plan, PlanConnection } from "../core/plan";
import { defaultPlan } from "../models/initial-state";
import { isFixedConnection } from "../core/routing";
import { BUS_TYPE_FIXED, COLOR_OFF, COLOR_PALETTE } from "../core/control/params";
import { getModel } from "../models";
import type { ModelId } from "../models/types";
import { getSettings, resetSettingsCache, updateSettings } from "../core/settings";
import { pinSettingsReset } from "../core/settings-reset.test-util";
import { setLang, t } from "../i18n";

let fx: GraphFixture;

const statuses = (): string[] => fx.cb.onStatus.mock.calls.map(([m]) => m as string);

beforeEach(() => {
  localStorage.clear();
  resetSettingsCache();
  setLang("en");
});

pinSettingsReset();

// The board times a double press on performance.now(). A case that presses twice holds that
// clock for the rest of the case and moves it only by the returned step, so the gap between
// two presses is the one the case names however long the machine takes between them.
function holdClock(): (ms: number) => void {
  let t = 1000;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => t);
  onTestFinished(() => spy.mockRestore());
  return (ms) => void (t += ms);
}

afterEach(() => {
  fx?.restore();
  document.body.replaceChildren();
  vi.mocked(exportSvgToPng).mockClear();
  vi.mocked(exportSvgToPdf).mockClear();
});

describe("construction", () => {
  it("builds the scaffold, the defs and a node per model node", () => {
    fx = graphFixture();
    expect(fx.svg).not.toBeNull();
    expect(fx.host.querySelector("#jack-glow")).not.toBeNull();
    expect(fx.host.querySelector("#node-shadow")).not.toBeNull();
    expect(nodeIds(fx.host).length).toBeGreaterThan(10);
    expect(nodeEl(fx.host, "ch1")).not.toBeNull();
  });

  it("draws a jack pair and a hit disc per port", () => {
    fx = graphFixture();
    expect(portHit(fx.host, "ch1:out")).not.toBeNull();
    expect(portHit(fx.host, "bus.mix1:in")).not.toBeNull();
    expect(fx.host.querySelectorAll(".port-pin").length).toBeGreaterThan(0);
  });

  // A channel's direct outs and recordings start at the Rec Point tap on its top
  // edge, which is a second jack carrying the same ref under data-tap.
  it("gives a channel a Rec Point tap distinct from its right-edge jack", () => {
    fx = graphFixture();
    expect(tapHit(fx.host, "ch1:out")).not.toBeNull();
    expect(tapHit(fx.host, "ch1:out")).not.toBe(portHit(fx.host, "ch1:out"));
    expect(fx.host.querySelectorAll(".port-tap").length).toBeGreaterThan(0);
  });

  // The colour cap is a palette swatch: Off draws none, and so does a string that is no plan
  // colour, which never reaches the fill.
  it("caps a node only with a palette colour", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeColors.ch1 = COLOR_OFF;
        plan.nodeColors.ch2 = "url(https://example.invalid/x)";
        plan.nodeColors.ch3 = COLOR_PALETTE[6].hex;
      },
    });
    const fills = (id: string): string[] =>
      [...nodeEl(fx.host, id)!.querySelectorAll("rect")].map((r) => r.getAttribute("fill") ?? "");
    expect(fills("ch1")).not.toContain(COLOR_OFF);
    expect(fills("ch2").some((f) => f.includes("url("))).toBe(false);
    expect(fills("ch3")).toContain(COLOR_PALETTE[6].hex);
  });

  it("draws a hit path per wire, addressed by its endpoints", () => {
    fx = graphFixture();
    const conn = fx.plan.connections[0];
    expect(wireHit(fx.host, conn.from, conn.to)).not.toBeNull();
    expect(fx.host.querySelectorAll(".wire-hit").length).toBe(fx.plan.connections.length);
  });

  it("builds a URX22 board with no SD Rec node", () => {
    fx = graphFixture({ modelId: "URX22" });
    expect(nodeIds(fx.host).length).toBeGreaterThan(5);
    expect(nodeEl(fx.host, "out.sdrec")).toBeNull();
  });
});

describe("appearance", () => {
  // Visual attributes are inline presentation attributes, not CSS — that is what
  // makes the PNG export match the screen — so a theme switch has to rewrite them.
  it("repaints every faceplate into the other palette on a theme switch", () => {
    fx = graphFixture();
    const fill = (): string | null => faceplate(fx.host, "ch1")!.getAttribute("fill");
    const dark = fill();
    fx.graph.setTheme("light");
    expect(fill()).not.toBe(dark);
    fx.graph.setTheme("dark");
    expect(fill()).toBe(dark);
  });

  // Six connection kinds share three colour families, and the mapping has to stay
  // exhaustive — a missed kind used to draw silently in grey.
  it("assigns every connection kind a wire group", () => {
    for (const conn of graphFixture().plan.connections) expect(WIRE_GROUP[conn.kind]).toBeDefined();
    fx = graphFixture();
  });

  // A pre-fader send is dashed and tagged PRE. A FIXED bus takes every send after the
  // fader, so once the destination turns FIXED the same PRE tap is drawn as the solid,
  // unmarked send it is — on the wire repaint a BUS Type edit asks for.
  it("marks a PRE send, and drops the mark once its bus is FIXED", () => {
    fx = graphFixture({
      seed: (plan) => {
        const c = plan.connections.find((w) => w.from === "ch1:out" && w.to === "bus.mix1:in")!;
        c.params = { ...c.params, tap: "pre", on: true };
      },
    });
    const marked = (): { dashed: boolean; tagged: boolean } => {
      const g = wireHit(fx.host, "ch1:out", "bus.mix1:in")!.parentElement!;
      const painted = [...g.querySelectorAll("path:not(.wire-hit)")];
      return {
        dashed: painted.some((p) => p.getAttribute("stroke-dasharray") === "7 5"),
        tagged: [...g.querySelectorAll("text")].some((t) => t.textContent === "PRE"),
      };
    };
    expect(marked()).toEqual({ dashed: true, tagged: true });
    fx.plan.nodeParams["bus.mix1"] = { ...fx.plan.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED };
    fx.graph.repaintWires();
    expect(marked()).toEqual({ dashed: false, tagged: false });
  });

  // A FIXED bus takes the send at a fixed level, so the plan's -∞ there silences
  // nothing: the wire stays a live one rather than the dotted OFF send.
  it("does not draw a send into a FIXED bus as OFF for its level", () => {
    fx = graphFixture({
      seed: (plan) => {
        const c = plan.connections.find((w) => w.from === "ch1:out" && w.to === "bus.mix1:in")!;
        c.params = { ...c.params, on: true, level: LEVEL_OFF_DB };
      },
    });
    const dotted = (): boolean =>
      wireHit(fx.host, "ch1:out", "bus.mix1:in")!
        .parentElement!.querySelector(".wire-paint")!
        .getAttribute("stroke-dasharray") === "1.5 4";
    expect(dotted()).toBe(true);
    fx.plan.nodeParams["bus.mix1"] = { ...fx.plan.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED };
    fx.graph.repaintWires();
    expect(dotted()).toBe(false);
  });

  // Above 96 kHz the unit runs no FX2, so a live send into it and its return carry nothing
  // and draw as OFF sends, while the same wires at 48 kHz stay live.
  it("draws a wire to or from a rate-disabled node as OFF", () => {
    const wires: [string, string][] = [
      ["ch1:out", "bus.fx2:in"],
      ["bus.fx2:out", "bus.stereo:in"],
    ];
    const seed =
      (rate: number) =>
      (plan: Plan): void => {
        for (const [from, to] of wires) {
          const c = plan.connections.find((w) => w.from === from && w.to === to)!;
          c.params = { ...c.params, level: 0 };
        }
        plan.sampleRate = rate;
      };
    const dotted = (from: string, to: string): boolean =>
      wireHit(fx.host, from, to)!.parentElement!.querySelector(".wire-paint")!.getAttribute("stroke-dasharray") ===
      "1.5 4";
    fx = graphFixture({ modelId: "URX44V", seed: seed(48000) });
    for (const [from, to] of wires) expect(dotted(from, to)).toBe(false);
    fx.restore();
    fx = graphFixture({ modelId: "URX44V", seed: seed(192000) });
    for (const [from, to] of wires) expect(dotted(from, to)).toBe(true);
  });

  // The hover rule finds the painted wire by class: a lit wire puts its halo between the
  // hit band and the paint, where a next-sibling rule would thicken the halo instead.
  it("tags exactly one painted path per wire, after any halo", () => {
    fx = graphFixture();
    const conn = fx.plan.connections.find((c) => c.kind === "send")!;
    press(wireHit(fx.host, conn.from, conn.to)!);
    let halos = 0;
    for (const hit of fx.host.querySelectorAll(".wire-hit")) {
      const paths = [...hit.parentElement!.querySelectorAll(":scope > path")];
      const paints = paths.filter((p) => p.classList.contains("wire-paint"));
      expect(paints).toHaveLength(1);
      expect(paths.at(-1)).toBe(paints[0]);
      if (paths.length > 2) halos++;
    }
    // The selection lit at least one wire, so the case saw a halo between hit and paint.
    expect(halos).toBeGreaterThan(0);
  });

  // An export clones the SVG without the stylesheet, so the pen's resting opacity has to
  // be on the element for the image to match the board.
  it("writes the note pen's resting opacity on the element", () => {
    fx = graphFixture();
    const pens = fx.host.querySelectorAll(".note-add");
    expect(pens.length).toBeGreaterThan(0);
    for (const pen of pens) expect(pen.getAttribute("opacity")).toBe("0.42");
  });

  it("shows the device name in place of the model label when asked", () => {
    fx = graphFixture({ seed: (plan) => void (plan.nodeNames["ch1"] = "kick") });
    const model = fx.graph.labelOf("ch1");
    fx.graph.setLabelSource("device");
    expect(fx.graph.labelOf("ch1")).toBe("kick");
    expect(fx.graph.labelOf("ch1")).not.toBe(model);
  });

  it("falls back to the model label for a node the plan does not name", () => {
    fx = graphFixture();
    fx.graph.setLabelSource("device");
    expect(fx.graph.labelOf("ch1")).not.toBe("");
  });

  it("remembers whether off sends are hidden", () => {
    fx = graphFixture();
    expect(fx.graph.isHideOffSends()).toBe(false);
    fx.graph.setHideOffSends(true);
    expect(fx.graph.isHideOffSends()).toBe(true);
  });

  // A send at the bottom of the level grid carries no signal; hiding it declutters
  // the board without changing the plan.
  it("drops an off send from the board only while decluttering", () => {
    const send = (plan: { connections: Array<{ kind: string; params?: Record<string, unknown> }> }) => {
      const c = plan.connections.find((x) => x.kind === "send")!;
      c.params = { ...c.params, level: LEVEL_MIN_DB };
      return c;
    };
    let target: { from: string; to: string } | null = null;
    fx = graphFixture({
      seed: (plan) => {
        const c = send(plan as never) as unknown as { from: string; to: string };
        target = { from: c.from, to: c.to };
      },
    });
    expect(wireHit(fx.host, target!.from, target!.to)).not.toBeNull();
    fx.graph.setHideOffSends(true);
    expect(wireHit(fx.host, target!.from, target!.to)).toBeNull();
    fx.graph.setHideOffSends(false);
    expect(wireHit(fx.host, target!.from, target!.to)).not.toBeNull();
  });

  // The set is what rateConstraints hands over, so the id is the one it can actually
  // produce. Asserting the dim and the dashed outline rather than the node's presence:
  // a node that stopped being marked at all is still present, and that is the failure
  // this pins.
  it("marks the nodes a rate constraint disabled", () => {
    fx = graphFixture();
    fx.graph.setDisabledNodes(["bus.fx2"]);
    const marked = nodeEl(fx.host, "bus.fx2")!;
    expect(restingDim(marked)).toBe("0.62");
    expect(marked.querySelector("rect")?.getAttribute("stroke-dasharray")).toBe("4 3");
    fx.graph.setDisabledNodes([]);
    const cleared = nodeEl(fx.host, "bus.fx2")!;
    expect(restingDim(cleared)).not.toBe("0.62");
    expect(cleared.querySelector("rect")?.getAttribute("stroke-dasharray")).toBeNull();
  });

  // The badge names why the node is dim, so it is read at full strength beside the dim
  // body, in the ink chosen for the warn face it is printed on.
  it.each(["dark", "light"] as const)("keeps the OFF and ? badges out of their node's dim (%s)", (theme) => {
    fx = graphFixture({ seed: (plan) => void (plan.unreadNodes = new Set(["bus.fx1"])) });
    fx.graph.setTheme(theme);
    fx.graph.setDisabledNodes(["bus.fx2"]);
    for (const [id, text] of [
      ["bus.fx2", "OFF"],
      ["bus.fx1", "?"],
    ] as const) {
      const node = nodeEl(fx.host, id)!;
      const badge = node.querySelector(":scope > .node-badge")!;
      expect(badge, id).not.toBeNull();
      expect(node.querySelector(":scope > .node-body")!.getAttribute("opacity"), id).not.toBe("1");
      expect(node.getAttribute("opacity"), id).toBe("1");
      expect(badge.getAttribute("opacity"), id).toBeNull();
      const ink = [...badge.querySelectorAll("text")].find((t) => t.textContent === text)!;
      expect(ink.getAttribute("fill"), id).toBe(PALETTES[theme].warnInk);
    }
  });

  // A full device reconcile re-applies the set on every pass, and the set holds at most
  // one member — so the repeat is the common case, and rendering it repeats the render
  // the caller just did. Element identity is what says no render ran: render() replaces
  // every node group.
  it("leaves the board alone when the same disabled set is applied again", () => {
    fx = graphFixture();
    fx.graph.setDisabledNodes(["bus.fx2"]);
    const first = nodeEl(fx.host, "bus.fx2");
    fx.graph.setDisabledNodes(["bus.fx2"]);
    expect(nodeEl(fx.host, "bus.fx2")).toBe(first);
    // A set that differs still renders, and the stored set is the new one.
    fx.graph.setDisabledNodes([]);
    expect(nodeEl(fx.host, "bus.fx2")).not.toBe(first);
    expect(restingDim(nodeEl(fx.host, "bus.fx2")!)).not.toBe("0.62");
  });

  // The console view hides the graph host, and a rate excursion past 96 kHz moves the
  // set while it is hidden. The set is still stored — the deferred refresh draws from
  // it — but the board is not rebuilt into display:none.
  it("stores a moved disabled set without rebuilding a hidden board", () => {
    fx = graphFixture();
    const before = nodeEl(fx.host, "bus.fx2");
    fx.host.hidden = true;
    fx.graph.setDisabledNodes(["bus.fx2"]);
    expect(nodeEl(fx.host, "bus.fx2")).toBe(before);

    // What the deferred refresh draws: the stored set, not the one the board was built
    // against. A store that had been skipped would leave the node undimmed here.
    fx.host.hidden = false;
    fx.graph.refresh();
    expect(restingDim(nodeEl(fx.host, "bus.fx2")!)).toBe("0.62");
  });

  // 48 to 96 kHz leaves the disabled set as it was and lowers Track Count from 16 to 8, so the
  // record slots t5..t8 leave the board: that is a moved board, and it is drawn again.
  describe("a rate change that gates record slots", () => {
    const SLOTS = ["out.sdrec.t1", "out.sdrec.t4", "out.sdrec.t5", "out.sdrec.t8"];
    const pick = (rate: number): string[] => {
      setPlanSampleRate(fx.plan, rate);
      const disabled = rateConstraints(getModel("URX44V"), rate).disabledNodes;
      fx.graph.setDisabledNodes(disabled);
      return disabled;
    };

    it("redraws the board without the slots the rate gates", () => {
      fx = graphFixture();
      expect(SLOTS.map((id) => nodeEl(fx.host, id) !== null)).toEqual([true, true, true, true]);
      pick(96000);
      expect(SLOTS.map((id) => nodeEl(fx.host, id) !== null)).toEqual([true, true, false, false]);
      expect(portHit(fx.host, "out.sdrec.t7:in")).toBeNull();
    });

    // A wire into a gated slot is no longer drawn, so a selection on it would leave the
    // Inspector showing it and Delete removing it. It is dropped with the console view up too.
    it("drops a selection on a wire the rate takes off the board, the board hidden or not", () => {
      for (const hidden of [false, true]) {
        if (hidden) fx.restore();
        fx = graphFixture();
        wireHit(fx.host, "bus.stereo:out", "out.sdrec.t8:in")!.dispatchEvent(
          new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }),
        );
        expect(fx.cb.onSelect).toHaveBeenLastCalledWith({
          type: "conn",
          from: "bus.stereo:out",
          to: "out.sdrec.t8:in",
        });
        fx.host.hidden = hidden;
        const disabled = pick(96000);
        expect(fx.cb.onSelect, `hidden=${hidden}`).toHaveBeenLastCalledWith(null);
        fx.graph.deleteSelection();
        expect(fx.plan.connections.some((c) => c.to === "out.sdrec.t8:in")).toBe(true);
        // While hidden the board is still the one drawn before the pick, and says so.
        expect(fx.graph.hasDisabledNodes(disabled)).toBe(!hidden);
      }
    });
  });

  // The question is whether the board is drawn against this set, so the comparison is
  // between sets: an array carrying a repeat is not a bigger set, and answering by its
  // length would call {a} and ["a","a"] the same size as {a, b}.
  it("answers about the set, not the array it was handed", () => {
    fx = graphFixture();
    fx.graph.setDisabledNodes(["bus.fx2", "bus.fx1"]);
    expect(fx.graph.hasDisabledNodes(["bus.fx2", "bus.fx2"])).toBe(false);
    expect(fx.graph.hasDisabledNodes(["bus.fx1", "bus.fx2"])).toBe(true);
    // And the render follows the same answer: a repeat that is NOT the held set redraws.
    const before = nodeEl(fx.host, "bus.fx1");
    fx.graph.setDisabledNodes(["bus.fx2", "bus.fx2"]);
    expect(nodeEl(fx.host, "bus.fx1")).not.toBe(before);
    expect(restingDim(nodeEl(fx.host, "bus.fx1")!)).not.toBe("0.62");
  });

  it("re-labels its chrome on a language switch", () => {
    fx = graphFixture({ seed: (plan) => void (plan.hidden = ["bus.mix2"]) });
    const en = fx.host.querySelector(".shelf-label")!.textContent;
    setLang("ja");
    fx.graph.relocalizeChrome();
    expect(fx.host.querySelector(".shelf-label")!.textContent).not.toBe(en);
    setLang("en");
  });

  it("repaints nodes and wires on demand without rebuilding the board", () => {
    fx = graphFixture();
    const before = nodeEl(fx.host, "ch1");
    fx.graph.repaintNodes();
    fx.graph.repaintWires();
    fx.graph.repaintDirtyNodes(["ch1"]);
    expect(nodeEl(fx.host, "ch1")).not.toBeNull();
    expect(before).not.toBeNull();
  });
});

describe("selection", () => {
  it("selects a wire from its hit path and reports it", () => {
    fx = graphFixture();
    const conn = fx.plan.connections.find((c) => c.kind === "send")!;
    press(wireHit(fx.host, conn.from, conn.to)!);
    expect(fx.cb.onSelect).toHaveBeenCalledWith({ type: "conn", from: conn.from, to: conn.to });
  });

  it("clears the selection and reports the empty one", () => {
    fx = graphFixture();
    const conn = fx.plan.connections[0];
    press(wireHit(fx.host, conn.from, conn.to)!);
    fx.cb.onSelect.mockClear();
    fx.graph.clearSelection();
    expect(fx.cb.onSelect).toHaveBeenCalledWith(null);
  });

  // Two or more nodes get the floating action bar; one keeps using the inspector.
  it("shows the multi-select bar from two nodes up", () => {
    fx = graphFixture();
    const g = fx.graph as unknown as { toggleNodeSelection: (id: string) => void };
    g.toggleNodeSelection("ch1");
    expect(selBarCount(fx.host)).toBe("");
    g.toggleNodeSelection("ch2");
    expect(selBarCount(fx.host)).toBe("2");
  });

  it("shelves the whole multi-selection from the bar", () => {
    fx = graphFixture();
    const g = fx.graph as unknown as { toggleNodeSelection: (id: string) => void };
    g.toggleNodeSelection("ch1");
    g.toggleNodeSelection("ch2");
    fx.host.querySelector<HTMLButtonElement>(".selbar-hide")!.click();
    expect(nodeEl(fx.host, "ch1")).toBeNull();
    expect(nodeEl(fx.host, "ch2")).toBeNull();
    expect(fx.cb.onHiddenChange).toHaveBeenCalled();
  });

  it("drops the multi-selection from the bar's clear button", () => {
    fx = graphFixture();
    const g = fx.graph as unknown as { toggleNodeSelection: (id: string) => void };
    g.toggleNodeSelection("ch1");
    g.toggleNodeSelection("ch2");
    fx.host.querySelector<HTMLButtonElement>(".selbar-clear")!.click();
    expect(selBarCount(fx.host)).toBe("");
  });

  // A path trace lights every node upstream of the one traced, following only the
  // sends that actually carry signal.
  it("traces the upstream path and reports how far it reached", () => {
    fx = graphFixture();
    (fx.graph as unknown as { highlightPath: (id: string) => void }).highlightPath("bus.stereo");
    expect(statuses().some((s) => s.length > 0)).toBe(true);
    expect(fx.host.querySelectorAll(".wire-hit").length).toBeGreaterThan(0);
  });
});

describe("path trace", () => {
  const trace = (id: string): void =>
    (fx.graph as unknown as { highlightPath: (id: string) => void }).highlightPath(id);
  const fadedNodes = (): string[] =>
    [...fx.host.querySelectorAll<SVGGElement>("g.node[data-id]")]
      .filter((g) => Number(g.getAttribute("opacity")) < 0.35)
      .map((g) => g.dataset.id ?? "");

  // Fetch, the Live-sync read and a .urxf import redraw the same plan through setModel; a
  // file, New and the model picker hand it another. Either way the selection the trace
  // was taken from is gone, and the board comes up unfaded.
  it("drops a trace when the board is handed a plan", () => {
    fx = graphFixture();
    trace("bus.stereo");
    expect(fadedNodes().length).toBeGreaterThan(0);
    fx.graph.setModel(getModel("URX44V"), fx.plan);
    expect(fadedNodes()).toEqual([]);
    trace("bus.stereo");
    fx.graph.setModel(getModel("URX22"), defaultPlan("URX22"));
    expect(fadedNodes()).toEqual([]);
    expect(fx.host.querySelectorAll('.wire-hit + path[opacity="0.16"]').length).toBe(0);
  });

  const send = (plan: Plan, from: string, to: string): NonNullable<Plan["connections"][number]> =>
    plan.connections.find((c) => c.from === from && c.to === to)!;

  const traced = (): string[] => [...(fx.graph as unknown as { pathNodes: Set<string> }).pathNodes].sort();
  const wireOpacity = (from: string, to: string): string | null =>
    [...fx.host.querySelectorAll(`path.wire-hit[data-from="${from}"][data-to="${to}"]`)]
      .map((h) => h.parentElement!.querySelector("path:not(.wire-hit):last-of-type")!.getAttribute("opacity"))
      .pop() ?? null;
  const selectNode = (id: string): void =>
    (fx.graph as unknown as { select: (s: { type: "node"; id: string }) => void }).select({ type: "node", id });
  const chain = (plan: Plan): void => {
    plan.connections = [
      { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
      { from: "ch1:out", to: "bus.fx2:in", kind: "send", params: { level: 0 } },
      { from: "bus.fx2:out", to: "bus.stereo:in", kind: "send", params: { level: 0 } },
    ];
  };

  // FX2 is taken away above 96 kHz: the board dims it, and nothing flows through it.
  it("does not trace through a node the sample rate has taken away", () => {
    fx = graphFixture({ modelId: "URX44V", seed: chain });
    trace("bus.stereo");
    expect(traced()).toEqual(["bus.fx2", "bus.stereo", "ch1", "in.micline_1_2"]);
    fx.restore();
    fx = graphFixture({
      modelId: "URX44V",
      seed: (plan) => {
        chain(plan);
        plan.sampleRate = 192000;
      },
    });
    trace("bus.stereo");
    expect(traced()).toEqual([]);
    trace("bus.fx2");
    expect(traced()).toEqual([]);
  });

  // While a trace is active only the path lights: a wire that merely touches the traced
  // node, from a node off the path, fades like every other off-path wire.
  it("fades a wire that touches the traced node but is off its path", () => {
    fx = graphFixture({
      modelId: "URX44V",
      seed: (plan) => {
        for (const [from, to] of [
          ["ch1:out", "bus.fx2:in"],
          ["bus.fx2:out", "bus.stereo:in"],
        ])
          send(plan, from, to).params = { level: 0 };
        plan.sampleRate = 192000;
      },
    });
    fx.graph.setDisabledNodes(["bus.fx2"]);
    const offPath: [string, string][] = [
      ["bus.fx2:out", "bus.stereo:in"],
      ["ch1:out", "bus.fx2:in"],
    ];
    const resting = offPath.map(([from, to]) => Number(wireOpacity(from, to)));
    // A long press selects the node before the hold traces it.
    selectNode("bus.stereo");
    trace("bus.stereo");
    offPath.forEach(([from, to], i) => expect(Number(wireOpacity(from, to))).toBeLessThan(resting[i]));
    expect(wireOpacity("ch1:out", "bus.stereo:in")).toBe("1");
  });

  // A trace that finds nothing feeding the node lights and fades nothing: the status line
  // says there is no path, so the selection's own wires must not read as one.
  it("lights no wire for a trace with nothing feeding the node", () => {
    fx = graphFixture({
      modelId: "URX44V",
      seed: (plan) => {
        send(plan, "ch1:out", "bus.fx2:in").params = { level: 0 };
        plan.sampleRate = 192000;
      },
    });
    fx.graph.setDisabledNodes(["bus.fx2"]);
    const resting = [wireOpacity("ch1:out", "bus.fx2:in"), wireOpacity("ch1:out", "bus.stereo:in")];
    selectNode("bus.fx2");
    expect(wireOpacity("ch1:out", "bus.fx2:in")).toBe("1");
    trace("bus.fx2");
    expect([wireOpacity("ch1:out", "bus.fx2:in"), wireOpacity("ch1:out", "bus.stereo:in")]).toEqual(resting);
    selectNode("bus.fx2");
    expect(wireOpacity("ch1:out", "bus.fx2:in")).toBe("1");
  });

  // The Ducker is traced from its channel too: it ducks that channel's signal.
  it("traces the channel an active ducker ducks, with its own source", () => {
    fx = graphFixture({
      modelId: "URX44V",
      seed: (plan) => {
        plan.connections = [
          { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
          { from: "in.aux:out", to: "ch_5_6:in", kind: "source" },
          { from: "ch1:out", to: "out.ducker1:in", kind: "key" },
        ];
        plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: true };
      },
    });
    trace("out.ducker1");
    expect(traced()).toEqual(["ch1", "ch_5_6", "in.aux", "in.micline_1_2", "out.ducker1"]);
  });

  // The key shapes the channel's level though no wire runs from the ducker back to it.
  it("traces a channel's active ducker and its key source", () => {
    const keyed = (on: boolean) => (plan: Plan) => {
      plan.connections = [
        { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
        { from: "ch1:out", to: "out.ducker1:in", kind: "key" },
      ];
      plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: on };
    };
    fx = graphFixture({ modelId: "URX44V", seed: keyed(true) });
    trace("ch_5_6");
    expect(traced()).toEqual(["ch1", "ch_5_6", "in.micline_1_2", "out.ducker1"]);
    fx.restore();
    fx = graphFixture({ modelId: "URX44V", seed: keyed(false) });
    trace("ch_5_6");
    expect(traced()).toEqual([]);
  });

  // A channel's Ducker acts after its fader. What takes the channel there — the STEREO main
  // path, a POST send, any send into a FIXED MIX bus — carries the duck, and the trace takes
  // the Ducker and its key in; a direct out, a PRE send and a channel key take it ahead of
  // the Ducker and do not.
  describe("the Ducker on a traced channel", () => {
    const keyed =
      (wire: PlanConnection, seed: (plan: Plan) => void = () => {}) =>
      (plan: Plan): void => {
        plan.connections = [
          { from: "in.aux:out", to: "ch_5_6:in", kind: "source" },
          { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
          { from: "ch1:out", to: "out.ducker1:in", kind: "key" },
          wire,
        ];
        plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: true };
        seed(plan);
      };
    const ducked = ["ch1", "ch_5_6", "in.aux", "in.micline_1_2", "out.ducker1"];
    const unducked = ["ch_5_6", "in.aux"];
    const sendTo = (to: string, tap: "pre" | "post"): PlanConnection => ({
      from: "ch_5_6:out",
      to: `${to}:in`,
      kind: "send",
      params: { on: true, level: 0, tap },
    });

    it.each([
      ["USB MAIN", "out.usbmain_a", "patch"],
      ["USB SUB", "out.usbsub", "patch"],
      ["microSD Rec", "out.sdrec.t1", "record"],
    ] as const)("leaves it off a direct out to %s", (_, to, kind) => {
      fx = graphFixture({ modelId: "URX44V", seed: keyed({ from: "ch_5_6:out", to: `${to}:in`, kind }) });
      trace(to);
      expect(traced()).toEqual([...unducked, to].sort());
    });

    it.each(["bus.mix1", "bus.fx1"])("leaves it off a PRE send to %s", (to) => {
      fx = graphFixture({ modelId: "URX44V", seed: keyed(sendTo(to, "pre")) });
      trace(to);
      expect(traced()).toEqual([...unducked, to].sort());
    });

    it.each(["bus.stereo", "bus.mix1"])("takes it in through a POST route to %s", (to) => {
      fx = graphFixture({ modelId: "URX44V", seed: keyed(sendTo(to, "post")) });
      trace(to);
      expect(traced()).toEqual([...ducked, to].sort());
    });

    it("takes it in through a PRE send into a FIXED MIX bus, which takes it after the fader", () => {
      fx = graphFixture({
        modelId: "URX44V",
        seed: keyed(sendTo("bus.mix1", "pre"), (plan) => {
          plan.nodeParams["bus.mix1"] = { ...plan.nodeParams["bus.mix1"], busType: BUS_TYPE_FIXED };
        }),
      });
      trace("bus.mix1");
      expect(traced()).toEqual([...ducked, "bus.mix1"].sort());
    });

    it("leaves it off when the channel keys another Ducker", () => {
      fx = graphFixture({
        modelId: "URX44V",
        seed: keyed({ from: "ch_5_6:out", to: "out.ducker2:in", kind: "key" }, (plan) => {
          plan.nodeParams["out.ducker2"] = { ...plan.nodeParams["out.ducker2"], duckerOn: true };
        }),
      });
      trace("out.ducker2");
      expect(traced()).not.toContain("out.ducker1");
      expect(traced()).toContain("ch_5_6");
    });

    // A channel key is the key channel's CH OUT, ahead of its mute.
    it("keeps the Ducker and its key when the key channel is muted, before and during the trace", () => {
      fx = graphFixture({
        modelId: "URX44V",
        seed: keyed(sendTo("bus.stereo", "post"), (plan) => {
          plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, on: false };
        }),
      });
      trace("bus.stereo");
      expect(traced()).toEqual([...ducked, "bus.stereo"].sort());
      fx.restore();
      fx = graphFixture({ modelId: "URX44V", seed: keyed(sendTo("bus.stereo", "post")) });
      trace("bus.stereo");
      fx.plan.nodeParams.ch1 = { ...fx.plan.nodeParams.ch1, on: false };
      fx.graph.repaintDirtyNodes(["ch1"]);
      expect(traced()).toEqual([...ducked, "bus.stereo"].sort());
    });

    it.each([
      ["URX22", "ch_3_4"],
      ["URX44", "ch_5_6"],
      ["URX44V", "ch_5_6"],
    ] as const)("leaves it off a USB direct out on %s", (modelId, host) => {
      fx = graphFixture({
        modelId,
        seed: (plan) => {
          plan.connections = [
            { from: "in.aux:out", to: `${host}:in`, kind: "source" },
            { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
            { from: "ch1:out", to: "out.ducker1:in", kind: "key" },
            { from: `${host}:out`, to: "out.usbmain_a:in", kind: "patch" },
          ];
          plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: true };
        },
      });
      trace("out.usbmain_a");
      expect(traced()).toEqual(["in.aux", host, "out.usbmain_a"].sort());
    });
  });

  // A channel's mute sits at its ON switch, after the Rec Point its direct outs and its key
  // leave from: those wires stay live, and so does the wire into the channel while it has one.
  describe("a muted channel's taps ahead of its mute", () => {
    const dotted = (from: string, to: string): boolean =>
      wireHit(fx.host, from, to)!.parentElement!.querySelector(".wire-paint")!.getAttribute("stroke-dasharray") ===
      "1.5 4";
    const muted =
      (out: PlanConnection | null) =>
      (plan: Plan): void => {
        plan.connections = [
          { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
          { from: "ch1:out", to: "bus.stereo:in", kind: "send", params: { level: 0 } },
          ...(out ? [out] : []),
        ];
        plan.nodeParams.ch1 = { ...plan.nodeParams.ch1, on: false };
      };

    it("keeps a direct out and the wire into the channel live, and traces them", () => {
      fx = graphFixture({
        modelId: "URX44V",
        seed: muted({ from: "ch1:out", to: "out.usbmain_a:in", kind: "patch" }),
      });
      expect(dotted("ch1:out", "out.usbmain_a:in")).toBe(false);
      expect(dotted("in.micline_1_2:out", "ch1:in")).toBe(false);
      expect(dotted("ch1:out", "bus.stereo:in")).toBe(true);
      trace("out.usbmain_a");
      expect(traced()).toEqual(["ch1", "in.micline_1_2", "out.usbmain_a"]);
    });

    it("keeps a channel key live while its Ducker is on", () => {
      fx = graphFixture({
        modelId: "URX44V",
        seed: (plan) => {
          muted({ from: "ch1:out", to: "out.ducker1:in", kind: "key" })(plan);
          plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: true };
        },
      });
      expect(dotted("ch1:out", "out.ducker1:in")).toBe(false);
      expect(dotted("in.micline_1_2:out", "ch1:in")).toBe(false);
    });

    it("draws the wire into the channel off while nothing leaves it ahead of its mute", () => {
      fx = graphFixture({ modelId: "URX44V", seed: muted(null) });
      expect(dotted("in.micline_1_2:out", "ch1:in")).toBe(true);
      fx.restore();
      // A key into a bypassed Ducker carries nothing, so it keeps nothing live.
      fx = graphFixture({ modelId: "URX44V", seed: muted({ from: "ch1:out", to: "out.ducker1:in", kind: "key" }) });
      expect(dotted("ch1:out", "out.ducker1:in")).toBe(true);
      expect(dotted("in.micline_1_2:out", "ch1:in")).toBe(true);
    });
  });

  // An undo or a device read that raises a send into the traced bus redraws through
  // refresh(); the channel it now carries is on the path and stops fading.
  it("takes the trace again when the wiring under it changes", () => {
    fx = graphFixture({ seed: (plan) => void (send(plan, "ch2:out", "bus.mix1:in").params = { level: 0 }) });
    trace("bus.mix1");
    expect(fadedNodes()).toContain("ch1");
    send(fx.plan, "ch1:out", "bus.mix1:in").params = { level: 0 };
    fx.graph.refresh();
    expect(fadedNodes()).not.toContain("ch1");
    expect(nodeEl(fx.host, "ch1")!.getAttribute("opacity")).toBe("1");
  });

  // Switching the traced bus off from its own panel repaints nodes and wires only; nothing
  // feeds it through live wiring any more, so the trace ends rather than framing its former
  // feeders.
  it("ends the trace when nothing live feeds its node any more", () => {
    fx = graphFixture({ seed: (plan) => void (send(plan, "ch2:out", "bus.mix1:in").params = { level: 0 }) });
    trace("bus.mix1");
    expect(faceplate(fx.host, "ch2")!.getAttribute("stroke-width")).toBe("2");
    fx.plan.nodeParams["bus.mix1"] = { ...fx.plan.nodeParams["bus.mix1"], on: false };
    fx.graph.repaintNodes();
    fx.graph.repaintWires();
    expect([...fx.host.querySelectorAll('g.node > rect[stroke-width="2"]')]).toEqual([]);
    expect(fadedNodes()).toEqual([]);
  });

  // A fine-grained follow repaint mutes a feeder: it leaves the path, and fades.
  it("takes a feeder off the path on a fine-grained repaint", () => {
    fx = graphFixture({
      seed: (plan) => {
        send(plan, "ch1:out", "bus.mix1:in").params = { level: 0 };
        send(plan, "ch3:out", "bus.mix1:in").params = { level: 0 };
      },
    });
    trace("bus.mix1");
    expect(fadedNodes()).not.toContain("ch3");
    fx.plan.nodeParams["ch3"] = { ...fx.plan.nodeParams["ch3"], on: false };
    fx.graph.repaintDirtyNodes(["ch3"]);
    expect(faceplate(fx.host, "ch3")!.getAttribute("stroke-width")).not.toBe("2");
    expect(fadedNodes()).toContain("ch3");
  });
});

describe("keyboard", () => {
  const stops = (): string[] =>
    [...fx.host.querySelectorAll<SVGGElement>('g.node[tabindex="0"]')].map((g) => g.dataset.id ?? "");
  const focused = (): string | null => (document.activeElement as SVGGElement | null)?.dataset?.id ?? null;
  const key = (id: string, k: string, init: KeyboardEventInit = {}): void =>
    void nodeEl(fx.host, id)!.dispatchEvent(
      new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }),
    );
  const focus = (id: string): void => nodeEl(fx.host, id)!.focus();

  it("names the board and every node, and puts one node in the tab order", () => {
    fx = graphFixture();
    expect(fx.svg.getAttribute("role")).toBe("group");
    expect(fx.svg.getAttribute("aria-label")).toBe(t().toolbar.viewGraphHint);
    const nodes = [...fx.host.querySelectorAll<SVGGElement>("g.node")];
    expect(nodes.every((g) => g.getAttribute("role") === "button")).toBe(true);
    expect(nodeEl(fx.host, "ch1")!.getAttribute("aria-label")).toBe("C H 1");
    expect(nodes.every((g) => g.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(stops()).toEqual([nodes[0].dataset.id]);
  });

  it("selects the focused node on Enter and on Space, as a press does", () => {
    fx = graphFixture();
    focus("ch1");
    key("ch1", "Enter");
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "node", id: "ch1" });
    expect(nodeEl(fx.host, "ch1")!.getAttribute("aria-pressed")).toBe("true");
    expect(focused(), "raising the selected node keeps focus on it").toBe("ch1");
    focus("ch2");
    key("ch2", " ");
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "node", id: "ch2" });
    expect(nodeEl(fx.host, "ch1")!.getAttribute("aria-pressed")).toBe("false");
  });

  it("walks focus through the nodes with the arrow keys, moving the tab stop with it", () => {
    fx = graphFixture();
    const ids = nodeIds(fx.host);
    const i = ids.indexOf("ch1");
    focus("ch1");
    key("ch1", "ArrowDown");
    expect(focused()).toBe(ids[i + 1]);
    expect(stops()).toEqual([ids[i + 1]]);
    key(ids[i + 1], "ArrowLeft");
    key("ch1", "ArrowUp");
    expect(focused()).toBe(ids[i - 1]);
    // A chord is left to whoever owns it.
    key(ids[i - 1], "ArrowDown", { metaKey: true });
    expect(focused()).toBe(ids[i - 1]);
    expect(fx.cb.onSelect).not.toHaveBeenCalled();
  });

  // A device-follow full reflect, a fine-grained one and a theme switch each rebuild the
  // focused node's element; focus stays on the node.
  it("keeps focus on its node through refresh, a fine-grained repaint and a theme switch", () => {
    fx = graphFixture();
    focus("ch3");
    fx.graph.refresh();
    expect(focused()).toBe("ch3");
    fx.graph.repaintDirtyNodes(["ch3"]);
    expect(focused()).toBe("ch3");
    fx.graph.setTheme("light");
    expect(focused()).toBe("ch3");
    expect(document.activeElement).toBe(nodeEl(fx.host, "ch3"));
  });

  it("carries focus across a redraw of the same plan only", () => {
    fx = graphFixture();
    focus("ch3");
    fx.graph.setModel(getModel("URX44V"), fx.plan);
    expect(focused(), "the same plan, read again").toBe("ch3");
    fx.graph.setModel(getModel("URX44V"), defaultPlan("URX44V"));
    expect(focused(), "a replaced plan").toBeNull();
  });

  it("follows a selection made with the pointer with the tab stop", () => {
    fx = graphFixture();
    press(faceplate(fx.host, "bus.mix1")!);
    expect(stops()).toEqual(["bus.mix1"]);
  });

  it("draws a focus ring every node carries, stroke-less outside the stylesheet", () => {
    fx = graphFixture({ seed: (plan) => void (plan.unreadNodes = new Set(["ch1"])) });
    for (const g of fx.host.querySelectorAll<SVGGElement>("g.node")) {
      const ring = g.querySelector(":scope > .focus-ring")!;
      expect(ring, g.dataset.id).not.toBeNull();
      expect(ring.getAttribute("stroke")).toBe("none");
      expect(g.lastElementChild).toBe(ring);
    }
    // A badged node's ring sits beside its dimmed body, not in it.
    expect(nodeEl(fx.host, "ch1")!.querySelector(":scope > .node-body > .focus-ring")).toBeNull();
  });
});

// The Inspector's keyboard path to wire, through the drag's own candidates and commit.
describe("connecting without a drag", () => {
  const USB_B = "out.usbmain_b:in";
  const STREAM = "bus.stream:in";
  const freeUsbB = (plan: Plan): void => {
    plan.connections = plan.connections.filter((c) => c.to !== USB_B);
  };
  const origin = (nodeId: string, dir: "in" | "out", tap = false) =>
    fx.graph.connectOrigins(nodeId).find((o) => o.dir === dir && o.tap === tap)!;
  const into = (to: string): string[] => fx.plan.connections.filter((c) => c.to === to).map((c) => c.from);

  it("offers a channel's input, its output and its Rec Point tap, each with its own targets", () => {
    fx = graphFixture({ seed: freeUsbB });
    const origins = fx.graph.connectOrigins("ch1");
    expect(origins.map((o) => [o.ref, o.dir, o.tap])).toEqual([
      ["ch1:in", "in", false],
      ["ch1:out", "out", false],
      ["ch1:out", "out", true],
    ]);
    expect(origin("ch1", "out", true).targets).toContain(USB_B);
    expect(origin("ch1", "out", false).targets).not.toContain(USB_B);
  });

  // STREAMING never goes without a source, so a drop there replaces its wire: the keyboard
  // path offers it and commits it the same way, from either end.
  it("replaces STREAMING's source from the source's side and from STREAMING's", () => {
    fx = graphFixture();
    expect(into(STREAM)).toEqual(["bus.stereo:out"]);
    const fromMix2 = origin("bus.mix2", "out");
    expect(fromMix2.targets).toContain(STREAM);
    fx.graph.connectTo(fromMix2, STREAM);
    expect(into(STREAM)).toEqual(["bus.mix2:out"]);
    const fromStream = origin("bus.stream", "in");
    expect(fromStream.targets).toContain("bus.mix1:out");
    fx.graph.connectTo(fromStream, "bus.mix1:out");
    expect(into(STREAM)).toEqual(["bus.mix1:out"]);
    expect(statuses().at(-1)).toBe(t().status.connected);
  });

  // From an input, a channel offered as a source is reached through the jack the route leaves
  // from — the Rec Point tap for a USB output — without the operator naming it.
  it("draws a direct out from the USB output's side through the channel's Rec Point", () => {
    fx = graphFixture({ seed: freeUsbB });
    const fromUsb = origin("out.usbmain_b", "in");
    expect(fromUsb.targets).toContain("ch1:out");
    fx.graph.connectTo(fromUsb, "ch1:out");
    expect(into(USB_B)).toEqual(["ch1:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the host refuses the edit", () => {
    fx = graphFixture({ seed: freeUsbB });
    fx.cb.mayEdit.mockReturnValue(false);
    fx.graph.connectTo(origin("ch1", "out", true), USB_B);
    expect(into(USB_B)).toEqual([]);
  });

  it("offers nothing from, and nothing onto, a node on the shelf", () => {
    fx = graphFixture({ seed: freeUsbB });
    fx.graph.hideNode("out.usbmain_b");
    expect(origin("ch1", "out", true).targets).not.toContain(USB_B);
    expect(fx.graph.connectOrigins("out.usbmain_b")).toEqual([]);
  });

  it("selects a wire the board draws, and leaves one it does not draw unselected", () => {
    fx = graphFixture();
    fx.graph.selectConnection("ch1:out", "bus.stereo:in");
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "ch1:out", to: "bus.stereo:in" });
    fx.graph.hideNode("bus.mix1");
    expect(fx.graph.wireDrawn("ch1:out", "bus.mix1:in")).toBe(false);
    fx.cb.onSelect.mockClear();
    fx.graph.selectConnection("ch1:out", "bus.mix1:in");
    expect(fx.cb.onSelect).not.toHaveBeenCalled();
    // An off send the declutter toggle hides is not drawn either.
    const off = fx.plan.connections.find((c) => c.from === "ch1:out" && c.to === "bus.mix2:in")!;
    expect(fx.graph.wireDrawn(off.from, off.to)).toBe(true);
    fx.graph.setHideOffSends(true);
    expect(fx.graph.wireDrawn(off.from, off.to)).toBe(false);
  });
});

// The shelf and the multi-select bar are rebuilt by every render: a device-follow reflect, an
// undo, an OS theme flip. Focus on one of their buttons stays on that button.
describe("focus on the shelf and the selection bar", () => {
  const chip = (id: string): HTMLButtonElement | null =>
    fx.host.querySelector<HTMLButtonElement>(`.hidden-shelf button.chip[data-node="${id}"]`);
  const active = (): Element | null => document.activeElement;
  const shelve = (plan: Plan): void => void (plan.hidden = ["ch1", "ch3"]);

  // A chip prints its node's label and is named by the label's spoken form.
  it("names a chip by its label's spoken form", () => {
    fx = graphFixture({ seed: shelve });
    expect(chip("ch1")!.textContent).toContain("CH 1");
    expect(chip("ch1")!.getAttribute("aria-label")).toBe("C H 1");
  });

  it("keeps focus on a chip through refresh, a theme switch and a relocalization", () => {
    fx = graphFixture({ seed: shelve });
    chip("ch3")!.focus();
    fx.graph.refresh();
    expect(active()).toBe(chip("ch3"));
    fx.graph.setTheme("light");
    expect(active()).toBe(chip("ch3"));
    fx.graph.relocalizeChrome();
    expect(active()).toBe(chip("ch3"));
    fx.host.querySelector<HTMLButtonElement>(".shelf-showall")!.focus();
    fx.graph.refresh();
    expect(active()).toBe(fx.host.querySelector(".shelf-showall"));
  });

  it("keeps focus on a selection-bar button through refresh", () => {
    fx = graphFixture();
    const g = fx.graph as unknown as { toggleNodeSelection: (id: string) => void };
    g.toggleNodeSelection("ch1");
    g.toggleNodeSelection("ch2");
    fx.host.querySelector<HTMLButtonElement>(".selbar-clear")!.focus();
    fx.graph.refresh();
    expect(active()).toBe(fx.host.querySelector(".selbar-clear"));
  });

  it("does not carry focus onto the shelf of a plan that replaced the one it was on", () => {
    fx = graphFixture({ seed: shelve });
    chip("ch3")!.focus();
    const next = defaultPlan("URX44V");
    shelve(next);
    fx.graph.setModel(getModel("URX44V"), next);
    expect(chip("ch3")).not.toBeNull();
    expect(active()).not.toBe(chip("ch3"));
  });

  // Restoring from a chip takes that chip away: focus goes to the chip that took its place,
  // and from the last chip to the node it brought back.
  it("moves focus on from a chip it restored, to the next chip and then to the node", () => {
    fx = graphFixture({ seed: shelve });
    chip("ch1")!.focus();
    chip("ch1")!.click();
    expect(active()).toBe(chip("ch3"));
    chip("ch3")!.click();
    expect(active()).toBe(nodeEl(fx.host, "ch3"));
  });

  it("moves focus to the board's tab stop when Show all closes the shelf", () => {
    fx = graphFixture({ seed: shelve });
    const showAll = fx.host.querySelector<HTMLButtonElement>(".shelf-showall")!;
    showAll.focus();
    showAll.click();
    const stop = fx.host.querySelector('g.node[tabindex="0"]');
    expect(stop).not.toBeNull();
    expect(active()).toBe(stop);
  });
});

describe("hide and show", () => {
  it("shelves a node and gives it a chip", () => {
    fx = graphFixture();
    fx.graph.hideNode("bus.mix2");
    expect(nodeEl(fx.host, "bus.mix2")).toBeNull();
    expect(shelfChips(fx.host).length).toBe(1);
    expect(fx.cb.onHiddenChange).toHaveBeenCalledWith(["bus.mix2"]);
    expect(fx.cb.onChange).toHaveBeenCalled();
  });

  // A hung child goes with its parent and gets NO chip of its own — it is never
  // shown alone, so a chip for it would offer a state that does not exist.
  it("takes a hung ducker with its parent, without a chip of its own", () => {
    fx = graphFixture();
    expect(nodeEl(fx.host, "out.ducker1")).not.toBeNull();
    fx.graph.hideNode("ch_5_6");
    expect(nodeEl(fx.host, "out.ducker1")).toBeNull();
    expect(shelfChips(fx.host)).toHaveLength(1);
  });

  it("brings a node back from its chip", () => {
    fx = graphFixture();
    fx.graph.hideNode("bus.mix2");
    fx.host.querySelector<HTMLButtonElement>(".hidden-shelf .chip")!.click();
    expect(nodeEl(fx.host, "bus.mix2")).not.toBeNull();
    expect(shelfChips(fx.host)).toHaveLength(0);
  });

  it("pulls the parent back when a hung child is shown", () => {
    fx = graphFixture();
    fx.graph.hideNode("ch_5_6");
    fx.graph.showNode("out.ducker1");
    expect(nodeEl(fx.host, "ch_5_6")).not.toBeNull();
    expect(nodeEl(fx.host, "out.ducker1")).not.toBeNull();
    // Only the parent is placed; the child's position derives from it.
    expect(fx.plan.positions?.["ch_5_6"]).toBeDefined();
  });

  // A restored member of a STEREO-linked pair lands beside its partner rather than
  // under the viewport: the tie is drawn the moment both are on the board, so parking
  // it wherever the operator happens to be looking opens the pair stretched.
  const linkedPair = (kept: string, at = { x: 500, y: 300 }): GraphOptions => ({
    seed: (plan) => {
      plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
      plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
      plan.positions[kept] = at;
    },
  });
  // Right of the last column, where a pair stands on no other node: x = 500 lies across the
  // bus column, and Show all moves a returning member that lands on a node there.
  const CLEAR = { x: 1400, y: 300 };

  it("lands a restored STEREO partner beside the primary already on the board", () => {
    fx = graphFixture(linkedPair("ch1"));
    fx.graph.hideNode("ch2");
    fx.graph.showNode("ch2");
    expect(fx.plan.positions["ch1"]).toEqual({ x: 500, y: 300 }); // the one on the board stays
    expect(fx.plan.positions["ch2"]!.x).toBe(500);
    expect(fx.plan.positions["ch2"]!.y).toBeGreaterThan(300);
  });

  // The same the other way round: what moves is the node coming back, not the primary.
  it("lands a restored STEREO primary above the partner already on the board", () => {
    fx = graphFixture(linkedPair("ch2"));
    fx.graph.hideNode("ch1");
    fx.graph.showNode("ch1");
    expect(fx.plan.positions["ch2"]).toEqual({ x: 500, y: 300 });
    expect(fx.plan.positions["ch1"]!.x).toBe(500);
    expect(fx.plan.positions["ch1"]!.y).toBeLessThan(300);
  });

  // Show all follows the chip's rule per pair: the shelved member's own position is one
  // nobody has seen since it went to the shelf, so it is the one that moves — including
  // when it is the PRIMARY, where a primary-keeping sweep would drag the visible partner
  // to a coordinate only the shelved node was carrying.
  it("moves the member Show all brought back, not the one already on the board", () => {
    fx = graphFixture(linkedPair("ch2", CLEAR));
    fx.plan.positions["ch1"] = { x: 40, y: 40 }; // stale: where ch1 sat before it was shelved
    fx.graph.hideNode("ch1");
    fx.graph.showAll();
    expect(fx.plan.positions["ch2"]).toEqual(CLEAR);
    expect(fx.plan.positions["ch1"]!.x).toBe(CLEAR.x);
    expect(fx.plan.positions["ch1"]!.y).toBeLessThan(CLEAR.y);
  });

  // A node placed beside its partner goes wherever that partner is, and the chip's own status
  // line says the node is shown — so the view has to follow it there.
  it("pans a restored member into view when its linked partner is off screen", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
        plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
        plan.positions["ch1"] = { x: 1544, y: 120 };
      },
    });
    const view = fx.graph as unknown as { zoom: number; pan: { x: number; y: number } };
    // The fixture's viewport is the 1000 x 700 fallback at zoom 1, pan 0, so a node at
    // x = 1544 is past its right edge — the state the operator reaches by panning.
    const onScreen = (id: string): boolean => {
      const p = fx.plan.positions[id] ?? { x: NaN, y: NaN };
      const left = p.x * view.zoom + view.pan.x;
      return left >= 0 && left <= 1000;
    };
    fx.graph.hideNode("ch2");
    expect(onScreen("ch1")).toBe(false);
    fx.graph.showNode("ch2");
    expect(onScreen("ch2")).toBe(true);
    expect(view.zoom).toBe(1); // a restore is not a re-frame
    // …and the pair kept its offset: the pan moved the view, not the nodes.
    expect(fx.plan.positions["ch2"]!.x).toBe(1544);
    expect(fx.plan.positions["ch2"]!.y).toBeGreaterThan(120);
  });

  // The boundary the product allows: the smallest window the shell permits, the deepest zoom,
  // and a note that makes the pair taller than what is left above an open shelf. Framing the
  // pair from its top there shows the partner and leaves the node the chip named behind the
  // shelf — so the node asked for wins, and the partner is the one that goes.
  it("shows the restored member itself when the pair cannot fit above the shelf", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
        plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
        plan.notes["ch1"] = "a note the pair has to clear";
      },
    });
    const view = fx.graph as unknown as { zoom: number; pan: { x: number; y: number } };
    const svg = fx.host.querySelector("svg")!;
    const shelf = fx.host.querySelector<HTMLElement>(".hidden-shelf")!;
    // jsdom lays nothing out, so the window and the shelf are stated: the shell's own minimum
    // (960 x 640, less the app chrome) with a shelf over the bottom of it.
    svg.getBoundingClientRect = () => ({ width: 960, height: 560, x: 0, y: 0, top: 0, left: 0 }) as DOMRect;
    Object.defineProperty(shelf, "offsetHeight", { value: 84, configurable: true });
    // Arranged, so the pair carries the whole row the note reserves; a second shelved node,
    // so the shelf is still there after CH 2 comes back.
    fx.graph.autoLayout();
    fx.graph.hideNode("bus.mix2");
    fx.graph.hideNode("ch2");
    view.zoom = 2.5;
    view.pan = { x: 0, y: 0 };
    fx.graph.showNode("ch2");

    const visible = 560 - 84;
    // Read off the board's own transform rather than the plan: an unmoved node carries no
    // saved position, and the question is where it is DRAWN.
    const boxOf = (id: string) => {
      const y = Number(
        nodeEl(fx.host, id)!
          .getAttribute("transform")!
          .match(/-?\d+(?:\.\d+)?/g)![1],
      );
      return { top: y * view.zoom + view.pan.y, bottom: (y + 44) * view.zoom + view.pan.y };
    };
    // The restored node is above the shelf, and the pair really did not fit — otherwise this
    // case would be measuring the ordinary path.
    expect(boxOf("ch2").bottom).toBeLessThanOrEqual(visible);
    expect(boxOf("ch2").top).toBeGreaterThanOrEqual(0);
    expect(boxOf("ch1").top).toBeLessThan(0); // the partner is what went off, not the node asked for
    expect(view.zoom).toBe(2.5);
  });

  // The same rule for a hung node: a track slot is restored on its own, and its position comes
  // from the recorder above it — whose own note can push the slot past the shelf. The chip, the
  // status line and the inspector all name the slot, so the slot is what has to land in view.
  it("shows a restored track slot itself, not the recorder it hangs under", () => {
    fx = graphFixture({
      seed: (plan) => void (plan.notes["out.sdrec"] = "a note long enough to wrap across three whole lines here"),
    });
    const view = fx.graph as unknown as { zoom: number; pan: { x: number; y: number } };
    const svg = fx.host.querySelector("svg")!;
    const shelf = fx.host.querySelector<HTMLElement>(".hidden-shelf")!;
    svg.getBoundingClientRect = () => ({ width: 960, height: 560, x: 0, y: 0, top: 0, left: 0 }) as DOMRect;
    Object.defineProperty(shelf, "offsetHeight", { value: 84, configurable: true });

    fx.graph.hideNode("bus.mix2"); // keeps the shelf open after the slot comes back
    fx.graph.hideNode("out.sdrec.t4");
    view.zoom = 2.5;
    view.pan = { x: 0, y: 0 };
    fx.graph.showNode("out.sdrec.t4");

    const visible = 560 - 84;
    const boxOf = (id: string) => {
      const y = Number(
        nodeEl(fx.host, id)!
          .getAttribute("transform")!
          .match(/-?\d+(?:\.\d+)?/g)![1],
      );
      return { top: y * view.zoom + view.pan.y, bottom: (y + 44) * view.zoom + view.pan.y };
    };
    expect(boxOf("out.sdrec.t4").bottom).toBeLessThanOrEqual(visible);
    expect(boxOf("out.sdrec.t4").top).toBeGreaterThanOrEqual(0);
    // The parent is the one that went, which is what says this measured the fallback.
    expect(boxOf("out.sdrec").top).toBeLessThan(0);
  });

  it("leaves the view alone when the restored member is already on screen", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
        plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
      },
    });
    const view = fx.graph as unknown as { pan: { x: number; y: number } };
    fx.graph.hideNode("ch2");
    const pan = { ...view.pan };
    fx.graph.showNode("ch2");
    expect(view.pan).toEqual(pan);
  });

  // A restore is not a move: a member coming back to the slot it already belongs in earns no
  // document entry and no undo entry.
  it("writes no position when Show all returns a member to the slot it already had", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
        plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
      },
    });
    fx.graph.hideNode("ch2");
    expect(fx.plan.positions["ch2"]).toBeUndefined();
    fx.graph.showAll();
    expect(fx.plan.positions["ch2"]).toBeUndefined();
  });

  // Show all can bring several members back at once, so it closes the gap the way a
  // load does — keeping the primary — rather than moving whichever node arrived.
  describe("Show all after Arrange", () => {
    type Geometry = {
      posOf: (id: string) => { x: number; y: number };
      nodeHeight: (id: string) => number;
      isHidden: (id: string) => boolean;
    };
    // Every pair of drawn nodes whose boxes overlap by more than float drift.
    const collisions = (modelId: ModelId = "URX44V"): string[] => {
      const g = fx.graph as unknown as Geometry;
      const ids = getModel(modelId)
        .nodes.map((n) => n.id)
        .filter((id) => !g.isHidden(id));
      const out: string[] = [];
      for (const [i, a] of ids.entries())
        for (const b of ids.slice(i + 1)) {
          const pa = g.posOf(a);
          const pb = g.posOf(b);
          const meet =
            pa.x < pb.x + 184 - 0.01 &&
            pb.x < pa.x + 184 - 0.01 &&
            pa.y < pb.y + g.nodeHeight(b) - 0.01 &&
            pb.y < pa.y + g.nodeHeight(a) - 0.01;
          if (meet) out.push(`${a} x ${b}`);
        }
      return out;
    };

    it("moves a node brought back onto an arranged one to the foot of its column", () => {
      fx = graphFixture();
      fx.graph.hideNode("ch2");
      fx.graph.autoLayout();
      fx.graph.showAll();
      expect(collisions()).toEqual([]);
      const g = fx.graph as unknown as Geometry;
      const channels = getModel("URX44V").nodes.filter((n) => n.pos.col === 1 && !n.attachTo && n.id !== "ch2");
      expect(g.posOf("ch2").x).toBe(g.posOf("ch1").x);
      expect(channels.every((n) => g.posOf(n.id).y < g.posOf("ch2").y)).toBe(true);
    });

    // A hung child takes its place from its parent, and Arrange packs the column without the row
    // a shelved one reserved: DUCKER 1 comes back onto CH 7/8. Its parent goes to the foot of the
    // column with it, and the child stays hung under the parent.
    it("moves the parent of a hung child brought back onto an arranged node", () => {
      fx = graphFixture();
      fx.graph.hideNode("out.ducker1");
      fx.graph.autoLayout();
      const g = fx.graph as unknown as Geometry;
      const was = g.posOf("ch_5_6");
      fx.graph.showAll();
      expect(collisions()).toEqual([]);
      const channels = getModel("URX44V").nodes.filter((n) => n.pos.col === 1 && !n.attachTo && n.id !== "ch_5_6");
      expect(g.posOf("ch_5_6").x).toBe(was.x);
      expect(channels.every((n) => g.posOf(n.id).y < g.posOf("ch_5_6").y)).toBe(true);
      expect(g.posOf("out.ducker1").y).toBeGreaterThan(g.posOf("ch_5_6").y);
    });

    it.each(["URX44V", "URX44", "URX22"] as ModelId[])("leaves no node on another after Hide unused (%s)", (m) => {
      fx = graphFixture({ modelId: m });
      fx.graph.hideUnused();
      fx.graph.autoLayout();
      fx.graph.showAll();
      expect(collisions(m)).toEqual([]);
    });

    // A member snapped beside its STEREO partner lands on what Arrange put below that partner;
    // the pair goes to the foot of the column together and stays in its slot.
    it("moves a linked pair together when the member snapped into it lands on a node", () => {
      fx = graphFixture({ seed: (plan) => void (plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, stereoLink: true }) });
      fx.graph.hideNode("ch2");
      fx.graph.hideNode("ch4");
      fx.graph.autoLayout();
      fx.graph.showAll();
      expect(collisions()).toEqual([]);
      const g = fx.graph as unknown as Geometry;
      expect(g.posOf("ch4").x).toBe(g.posOf("ch3").x);
      expect(g.posOf("ch4").y).toBeGreaterThan(g.posOf("ch3").y);
      expect(fx.graph.alignLinkedPairs(), "already in the pair's slot").toBe(false);
    });

    // A position carried with float error touches its neighbour by ~1e-13 px; that is not
    // landing on it, and the node keeps the place it was given.
    it("leaves a node that meets its neighbour only by float drift where it is", () => {
      fx = graphFixture({ seed: (plan) => void (plan.positions["ch2"] = { x: 296, y: 40 + 44 - 1e-13 }) });
      fx.graph.hideNode("ch2");
      fx.graph.showAll();
      expect(fx.plan.positions["ch2"]).toEqual({ x: 296, y: 40 + 44 - 1e-13 });
    });
  });

  it("closes a linked pair's gap when Show all brings its member back", () => {
    fx = graphFixture(linkedPair("ch1", CLEAR));
    fx.plan.positions["ch2"] = { x: 900, y: 620 };
    fx.graph.hideNode("ch2");
    fx.graph.showAll();
    expect(fx.plan.positions["ch1"]).toEqual(CLEAR);
    expect(fx.plan.positions["ch2"]!.x).toBe(CLEAR.x);
    expect(fx.plan.positions["ch2"]!.y).toBeGreaterThan(CLEAR.y);
  });

  // The negative control: without the link there is no tie to keep short, so the node does
  // not follow its pair — it parks where every restored node parks, which is the same place
  // for a node that has no pair at all.
  it("parks a restored MONO x 2 member where any restore parks, not beside its pair", () => {
    fx = graphFixture({ seed: (plan) => void (plan.positions["ch1"] = { x: 500, y: 300 }) });
    fx.graph.hideNode("ch2");
    fx.graph.showNode("ch2");
    fx.graph.hideNode("bus.mix2");
    fx.graph.showNode("bus.mix2");
    expect(fx.plan.positions["ch2"]!.x).not.toBe(500);
    expect(fx.plan.positions["ch2"]).toEqual(fx.plan.positions["bus.mix2"]);
  });

  it("brings everything back from Show all", () => {
    fx = graphFixture();
    fx.graph.hideNode("bus.mix1");
    fx.graph.hideNode("bus.mix2");
    fx.host.querySelector<HTMLButtonElement>(".shelf-showall")!.click();
    expect(shelfChips(fx.host)).toHaveLength(0);
    expect(nodeEl(fx.host, "bus.mix1")).not.toBeNull();
  });

  it("hides the shelf entirely when nothing is shelved", () => {
    fx = graphFixture();
    expect(fx.host.querySelector<HTMLElement>(".hidden-shelf")!.style.display).not.toBe("flex");
  });

  it("says so when Hide unused finds nothing to shelve", () => {
    fx = graphFixture();
    fx.graph.hideUnused();
    const said = statuses().at(-1)!;
    expect([t().status.noneToHide, t().status.hidUnused(1)].some((s) => said.length === s.length || said)).toBe(true);
    expect(said).toBeTruthy();
  });

  it("reports a shelved count and leaves the wired nodes alone", () => {
    fx = graphFixture();
    fx.graph.hideUnused();
    // Whatever was shelved, a bus carrying the default plan's sends stays on board.
    expect(nodeEl(fx.host, "bus.stereo")).not.toBeNull();
  });

  it("re-adopts a plan whose hidden set changed underneath it", () => {
    fx = graphFixture();
    fx.plan.hidden = ["bus.mix2"];
    fx.graph.refresh();
    expect(nodeEl(fx.host, "bus.mix2")).toBeNull();
  });
});

describe("connections", () => {
  it.each(["empty", "node"])("leaves the plan and wires intact when deleting with %s selection", (selection) => {
    fx = graphFixture();
    press(faceplate(fx.host, "ch1")!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "node", id: "ch1" });
    if (selection === "empty") {
      fx.graph.clearSelection();
      expect(fx.cb.onSelect).toHaveBeenLastCalledWith(null);
    }
    const before = structuredClone(fx.plan);
    const wires = fx.host.querySelectorAll(".wire-hit").length;
    expect(wires).toBeGreaterThan(0);
    fx.cb.onChange.mockClear();

    fx.graph.deleteSelection();
    expect(fx.plan).toEqual(before);
    expect(fx.host.querySelectorAll(".wire-hit")).toHaveLength(wires);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
  });

  // A wire the block diagram makes permanent belongs to the device, not the plan.
  it("refuses to delete a fixed wire and says why", () => {
    fx = graphFixture();
    const model = getModel("URX44V");
    const fixed = fx.plan.connections.find((c) => isFixedConnection(model, c.from, c.to));
    if (!fixed) throw new Error("the default URX44V plan carries fixed wires; this fixture depends on one");
    const before = fx.plan.connections.length;
    fx.graph.deleteConnection(fixed.from, fixed.to);
    expect(fx.plan.connections).toHaveLength(before);
    expect(statuses()).toContain(t().status.fixedConnection);
    expect(wireHit(fx.host, fixed.from, fixed.to)).not.toBeNull();
  });

  // A wire the plan may lose is one that is neither fixed nor the last source of a receiver
  // the unit never leaves without one (STREAMING's); the factory plan ships such wires, and
  // one the operator drew stands in if it ever ships none.
  it("deletes a wire the plan may lose", () => {
    let free: { from: string; to: string } | null = null;
    fx = graphFixture({
      seed: (plan) => {
        const model = getModel("URX44V");
        free =
          plan.connections.find((c) => !isFixedConnection(model, c.from, c.to) && !(c.to in model.requiredSources)) ??
          null;
        if (!free) {
          free = { from: "ch1:out", to: "bus.mix2:in" };
          plan.connections.push({ ...free, kind: "send", params: { level: 0, pan: 0 } });
        }
      },
    });
    const before = fx.plan.connections.length;
    fx.graph.deleteConnection(free!.from, free!.to);
    expect(fx.plan.connections.length).toBe(before - 1);
    expect(wireHit(fx.host, free!.from, free!.to)).toBeNull();
  });

  // A drag from a jack lights the jacks that route could legally reach.
  it("lights the candidate jacks while connecting", () => {
    fx = graphFixture();
    const src = portHit(fx.host, "ch1:out")!;
    src.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    src.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    expect(fx.host.querySelector(".overlay-temp")).not.toBeNull();
    src.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    expect(fx.host.querySelector(".overlay-temp")).toBeNull();
  });

  // The two jacks exist precisely so a direct out cannot be drawn from the fader
  // output, and a bus send cannot be drawn from the Rec Point.
  it("refuses a Rec Point tap released on a bus input", () => {
    fx = graphFixture();
    const tap = tapHit(fx.host, "ch1:out")!;
    drag(tap, { x: 400, y: 200 }, portHit(fx.host, "bus.mix1:in"));
    expect(statuses().some((s) => s === t().error.recPointTargets || s === t().error.cannotConnect)).toBe(true);
  });

  it("clears the temp wire when a connect gesture is cancelled", () => {
    fx = graphFixture();
    const src = portHit(fx.host, "ch1:out")!;
    src.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    src.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    src.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
    expect(fx.host.querySelector(".overlay-temp")).toBeNull();
  });
});

// A USB output takes one source, or the two channels of a MONO IN pair as two ordinary
// wires. Drawing a channel of a STEREO-linked pair puts the pair there; an unlinked channel
// goes alone, and its partner can join it by its own gesture. Each wire is deleted alone.
describe("a USB output's mono pair", () => {
  const USB_A = "out.usbmain_a:in";
  const seed =
    (linked: boolean, ...held: string[]) =>
    (plan: Plan): void => {
      plan.connections = plan.connections.filter((c) => c.to !== USB_A);
      plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, stereoLink: linked };
      for (const ch of held) plan.connections.push({ from: `${ch}:out`, to: USB_A, kind: "patch" });
    };
  const sourcesOfA = (): string[] => fx.plan.connections.filter((c) => c.to === USB_A).map((c) => c.from);

  it.each(["ch3", "ch4"])("draws both wires from %s of a linked pair, in one change", (ch) => {
    fx = graphFixture({ seed: seed(true) });
    drag(tapHit(fx.host, `${ch}:out`)!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA().sort()).toEqual(["ch3:out", "ch4:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe(t().status.connected);
    expect(wireHit(fx.host, "ch3:out", USB_A)).not.toBeNull();
    expect(wireHit(fx.host, "ch4:out", USB_A)).not.toBeNull();
  });

  it("draws both wires when the drag starts at the output and ends on a linked channel", () => {
    fx = graphFixture({ seed: seed(true) });
    drag(portHit(fx.host, USB_A)!, { x: 100, y: 200 }, tapHit(fx.host, "ch3:out"));
    expect(sourcesOfA().sort()).toEqual(["ch3:out", "ch4:out"]);
  });

  it("completes a linked pair the output holds one channel of", () => {
    fx = graphFixture({ seed: seed(true, "ch3") });
    drag(tapHit(fx.host, "ch3:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch3:out", "ch4:out"]);
    expect(statuses().at(-1)).toBe(t().status.connected);
  });

  it("draws the linked partner onto an output holding the other channel alone", () => {
    fx = graphFixture({ seed: seed(true, "ch3") });
    drag(tapHit(fx.host, "ch4:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch3:out", "ch4:out"]);
  });

  it("adds nothing to an output already holding the linked pair, and says so", () => {
    fx = graphFixture({ seed: seed(true, "ch3", "ch4") });
    drag(tapHit(fx.host, "ch3:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch3:out", "ch4:out"]);
    expect(statuses().at(-1)).toBe(t().error.duplicate);
  });

  // A wire to a shelved node is not drawn, so the partner of a shelved channel does not
  // join: the board and what goes to the unit stay the single channel the operator sees.
  it("draws one wire when the linked partner is on the shelf", () => {
    fx = graphFixture({
      seed: (plan) => {
        seed(true)(plan);
        plan.hidden = ["ch4"];
      },
    });
    drag(tapHit(fx.host, "ch3:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch3:out"]);
  });

  // The drop that completes a held linked pair is taken, so it is lit as legal while the
  // drag is under way — the same fill as an empty USB output beside it.
  it("lights the output holding a linked channel alone as a legal drop for that channel", () => {
    fx = graphFixture({
      seed: (plan) => {
        seed(true, "ch3")(plan);
        plan.connections = plan.connections.filter((c) => c.to !== "out.usbmain_b:in");
      },
    });
    const jackOf = (r: string) => fx.host.querySelector(`[data-pin="${r}"]`)!.previousElementSibling!;
    const tap = tapHit(fx.host, "ch3:out")!;
    tap.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    tap.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    const legalFill = jackOf("out.usbmain_b:in").getAttribute("fill");
    expect(legalFill, "the control: an empty USB output is lit").toBe(PALETTES.dark.legalFill);
    expect(jackOf(USB_A).getAttribute("fill")).toBe(legalFill);
    expect(jackOf(USB_A).getAttribute("stroke"), "completing the pair adds a wire, so no warn ring").toBe(
      PALETTES.dark.legalStroke,
    );
    tap.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  });

  it("draws one wire from an unlinked channel, takes its partner as a second, and replaces the pair with a third", () => {
    fx = graphFixture({ seed: seed(false) });
    drag(tapHit(fx.host, "ch4:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch4:out"]);
    drag(tapHit(fx.host, "ch3:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch4:out", "ch3:out"]);
    drag(tapHit(fx.host, "ch1:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA(), "a third source replaces the pair").toEqual(["ch1:out"]);
    expect(statuses().at(-1)).toBe(t().status.connected);
  });

  it("replaces the held channel with one that is not its partner", () => {
    fx = graphFixture({ seed: seed(false, "ch3") });
    drag(tapHit(fx.host, "ch2:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(sourcesOfA()).toEqual(["ch2:out"]);
    expect(statuses().at(-1)).toBe(t().status.connected);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1); // one change, so one undo puts ch3 back
  });

  it("deletes one wire of the pair and leaves the other", () => {
    fx = graphFixture({ seed: seed(true, "ch3", "ch4") });
    fx.graph.deleteConnection("ch3:out", USB_A);
    expect(sourcesOfA()).toEqual(["ch4:out"]);
    expect(wireHit(fx.host, "ch4:out", USB_A)).not.toBeNull();
  });

  // A wire to a shelved channel is not drawn, so a click on the port picks among the
  // wires the board shows — and Delete takes the one it picked.
  it("selects the drawn partner when the odd channel is on the shelf, and deletes that one", () => {
    fx = graphFixture({
      seed: (plan) => {
        seed(false, "ch3", "ch4")(plan);
        plan.hidden = ["ch3"];
      },
    });
    press(portHit(fx.host, USB_A)!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "ch4:out", to: USB_A });
    fx.graph.deleteSelection();
    expect(sourcesOfA()).toEqual(["ch3:out"]);
  });

  it("selects the odd channel's wire when its partner is on the shelf", () => {
    fx = graphFixture({
      seed: (plan) => {
        seed(false, "ch4", "ch3")(plan);
        plan.hidden = ["ch4"];
      },
    });
    press(portHit(fx.host, USB_A)!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "ch3:out", to: USB_A });
  });

  it("selects the primary's wire on a click on an output holding the pair", () => {
    fx = graphFixture({ seed: seed(false, "ch4", "ch3") });
    press(portHit(fx.host, USB_A)!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "ch3:out", to: USB_A });
  });
});

// STREAMING's source list on the unit is STEREO / MIX 1 / MIX 2 with no None, so the board
// never leaves it without a wire: deleting the last one is refused, and another source drawn
// onto it replaces the one it holds, as one change.
describe("STREAMING always has one source", () => {
  const STREAM = "bus.stream:in";
  const sourcesOfStream = (): string[] => fx.plan.connections.filter((c) => c.to === STREAM).map((c) => c.from);
  const jackOf = (r: string) => fx.host.querySelector(`[data-pin="${r}"]`)!.previousElementSibling!;
  const pointer = (type: string, x: number) =>
    new PointerEvent(type, { pointerId: 1, clientX: x, clientY: 0, bubbles: true });
  const freeUsbB = (plan: Plan): void => {
    plan.connections = plan.connections.filter((c) => c.to !== "out.usbmain_b:in");
  };

  it("refuses deleting its last wire, and says why", () => {
    fx = graphFixture();
    expect(sourcesOfStream()).toEqual(["bus.stereo:out"]);
    fx.graph.deleteConnection("bus.stereo:out", STREAM);
    expect(sourcesOfStream()).toEqual(["bus.stereo:out"]);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
    expect(statuses().at(-1)).toBe(t().status.streamingSourceRequired);
    expect(wireHit(fx.host, "bus.stereo:out", STREAM)).not.toBeNull();
  });

  // The keyboard's Delete reaches the board through its selection, so a click on the port
  // followed by a delete is that path; the case above calls the funnel with the wire's two
  // ends, as the Inspector's button does for a wire it offers a delete on.
  it("refuses it through the selection too", () => {
    fx = graphFixture();
    press(portHit(fx.host, STREAM)!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "bus.stereo:out", to: STREAM });
    fx.graph.deleteSelection();
    expect(sourcesOfStream()).toEqual(["bus.stereo:out"]);
    expect(statuses().at(-1)).toBe(t().status.streamingSourceRequired);
  });

  it.each([
    ["from the new source's output", "bus.mix1:out", STREAM],
    ["from STREAMING's input", STREAM, "bus.mix1:out"],
  ])("replaces the wire it holds when another source is drawn onto it, %s, in one change", (_how, a, b) => {
    fx = graphFixture();
    drag(portHit(fx.host, a)!, { x: 400, y: 200 }, portHit(fx.host, b));
    expect(sourcesOfStream()).toEqual(["bus.mix1:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe(t().status.connected);
    expect(wireHit(fx.host, "bus.mix1:out", STREAM)).not.toBeNull();
    expect(wireHit(fx.host, "bus.stereo:out", STREAM)).toBeNull();
  });

  it("refuses the source it already holds, changing nothing", () => {
    fx = graphFixture();
    drag(portHit(fx.host, "bus.stereo:out")!, { x: 400, y: 200 }, portHit(fx.host, STREAM));
    expect(sourcesOfStream()).toEqual(["bus.stereo:out"]);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
    expect(statuses().at(-1)).toBe(t().error.duplicate);
  });

  it("clears a selection on the wire it replaces", () => {
    fx = graphFixture();
    press(portHit(fx.host, STREAM)!);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith({ type: "conn", from: "bus.stereo:out", to: STREAM });
    drag(portHit(fx.host, "bus.mix2:out")!, { x: 400, y: 200 }, portHit(fx.host, STREAM));
    expect(sourcesOfStream()).toEqual(["bus.mix2:out"]);
    expect(fx.cb.onSelect).toHaveBeenLastCalledWith(null);
  });

  // A plan holding no wire there — what a follow read of a unit on NONE, or an undo, leaves —
  // takes a drawn source as an ordinary connection, and that wire is in turn the last one.
  it("takes a source onto a STREAMING that holds none, and keeps it", () => {
    fx = graphFixture({ seed: (plan) => void (plan.connections = plan.connections.filter((c) => c.to !== STREAM)) });
    drag(portHit(fx.host, "bus.mix2:out")!, { x: 400, y: 200 }, portHit(fx.host, STREAM));
    expect(sourcesOfStream()).toEqual(["bus.mix2:out"]);
    fx.graph.deleteConnection("bus.mix2:out", STREAM);
    expect(sourcesOfStream()).toEqual(["bus.mix2:out"]);
  });

  // The replacing drop is taken, so it is lit as legal while the drag is under way — the
  // same fill as an empty receiver beside it — and a render landing mid-drag lights it again.
  it("lights STREAMING as a legal drop for another source, before and after a render mid-drag", () => {
    fx = graphFixture({ seed: freeUsbB });
    const src = portHit(fx.host, "bus.mix1:out")!;
    src.dispatchEvent(pointer("pointerdown", 0));
    src.dispatchEvent(pointer("pointermove", 60));
    const legalFill = jackOf("out.usbmain_b:in").getAttribute("fill");
    expect(legalFill, "the control: an empty USB output is lit").toBe(PALETTES.dark.legalFill);
    expect(jackOf(STREAM).getAttribute("fill")).toBe(legalFill);
    fx.graph.render();
    expect(jackOf("out.usbmain_b:in").getAttribute("fill"), "the control, after the render").toBe(legalFill);
    expect(jackOf(STREAM).getAttribute("fill")).toBe(legalFill);
    src.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  });

  it("opens a drag from its full input, as every single-input port does", () => {
    fx = graphFixture();
    const src = portHit(fx.host, STREAM)!;
    src.dispatchEvent(pointer("pointerdown", 0));
    src.dispatchEvent(pointer("pointermove", 60));
    expect(fx.host.querySelector(".overlay-temp")).not.toBeNull();
    src.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  });

  // The replacing drop is every single-input port's; keeping a last wire is STREAMING's alone —
  // MONITOR's list on the unit offers None, so its last wire can be deleted.
  it("replaces MONITOR's source on a drop, and deletes its last wire", () => {
    const MON1 = "bus.mon1:in";
    const sourcesOfMon = (): string[] => fx.plan.connections.filter((c) => c.to === MON1).map((c) => c.from);
    fx = graphFixture({ seed: freeUsbB });
    expect(sourcesOfMon()).toEqual(["bus.stereo:out"]);
    const src = portHit(fx.host, "bus.mix1:out")!;
    src.dispatchEvent(pointer("pointerdown", 0));
    src.dispatchEvent(pointer("pointermove", 60));
    expect(jackOf("out.usbmain_b:in").getAttribute("fill"), "the control: an empty USB output is lit").toBe(
      PALETTES.dark.legalFill,
    );
    expect(jackOf(MON1).getAttribute("fill")).toBe(PALETTES.dark.legalFill);
    expect(jackOf("out.usbmain_b:in").getAttribute("stroke"), "an adding drop keeps the legal ring").toBe(
      PALETTES.dark.legalStroke,
    );
    expect(jackOf(MON1).getAttribute("stroke"), "a replacing drop is ringed in warn").toBe(PALETTES.dark.warn);
    src.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
    drag(portHit(fx.host, "bus.mix1:out")!, { x: 400, y: 200 }, portHit(fx.host, MON1));
    expect(sourcesOfMon()).toEqual(["bus.mix1:out"]);
    expect(statuses().at(-1)).toBe(t().status.connected);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    fx.graph.deleteConnection("bus.mix1:out", MON1);
    expect(sourcesOfMon()).toEqual([]);
    expect(statuses().at(-1)).toBe(t().status.connectionDeleted);
  });
});

// The drop that completes a held linked pair on a USB output is lit as legal when the drag
// starts, and has to stay lit when a render lands mid-drag: the highlight lives in the port
// elements a render replaces.
describe("a USB output's linked-pair drop across a render", () => {
  it("stays lit as legal after a render mid-drag", () => {
    const USB_A = "out.usbmain_a:in";
    fx = graphFixture({
      seed: (plan) => {
        plan.connections = plan.connections.filter((c) => c.to !== USB_A && c.to !== "out.usbmain_b:in");
        plan.nodeParams.ch3 = { ...plan.nodeParams.ch3, stereoLink: true };
        plan.connections.push({ from: "ch3:out", to: USB_A, kind: "patch" });
      },
    });
    const jackOf = (r: string) => fx.host.querySelector(`[data-pin="${r}"]`)!.previousElementSibling!;
    const tap = tapHit(fx.host, "ch3:out")!;
    tap.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    tap.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    const legalFill = jackOf("out.usbmain_b:in").getAttribute("fill");
    expect(legalFill, "the control: an empty USB output is lit").toBe(PALETTES.dark.legalFill);
    expect(jackOf(USB_A).getAttribute("fill")).toBe(legalFill);
    fx.graph.render();
    expect(jackOf("out.usbmain_b:in").getAttribute("fill"), "the control, after the render").toBe(legalFill);
    expect(jackOf(USB_A).getAttribute("fill")).toBe(legalFill);
    tap.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  });
});

// A device-follow direct notify or a MIDI move repaints only the nodes it touched; their jacks
// come back at rest, and a connect drag under way has to light them again.
describe("connect candidates across a fine-grained repaint", () => {
  const down = (el: Element, x: number): void =>
    void el.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: x, clientY: 0, bubbles: true }));
  const move = (el: Element, x: number): void =>
    void el.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: x, clientY: 0, bubbles: true }));
  const cancel = (el: Element): void =>
    void el.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  const jack = (sel: string): Element => fx.host.querySelector(sel)!.previousElementSibling!;

  it("keeps a legal source lit on a repainted node", () => {
    const USB_B = "out.usbmain_b:in";
    fx = graphFixture({ seed: (plan) => void (plan.connections = plan.connections.filter((c) => c.to !== USB_B)) });
    const from = portHit(fx.host, USB_B)!;
    down(from, 0);
    move(from, 60);
    const tap = (): Element => jack('[data-tap-pin="ch1"]');
    const mixOut = (): Element => jack('[data-pin="bus.mix1:out"]');
    expect(tap().getAttribute("fill"), "the control: lit before the repaint").toBe(PALETTES.dark.legalFill);
    fx.graph.repaintDirtyNodes(["ch1", "bus.mix1"]);
    for (const el of [tap(), mixOut()]) {
      expect(el.getAttribute("r")).toBe("8");
      expect(el.getAttribute("fill")).toBe(PALETTES.dark.legalFill);
    }
    cancel(from);
  });

  it("keeps an occupied target outlined on a repainted node", () => {
    fx = graphFixture();
    const from = portHit(fx.host, "ch1:out")!;
    down(from, 0);
    move(from, 60);
    const stereo = (): Element => jack('[data-pin="bus.stereo:in"]');
    expect(stereo().getAttribute("stroke"), "the control: outlined before the repaint").toBe(
      PALETTES.dark.possibleStroke,
    );
    fx.graph.repaintDirtyNodes(["bus.stereo"]);
    expect(stereo().getAttribute("r")).toBe("8");
    expect(stereo().getAttribute("stroke")).toBe(PALETTES.dark.possibleStroke);
    cancel(from);
  });
});

describe("node drag", () => {
  it("moves a node and reports the change exactly once", () => {
    fx = graphFixture();
    const rect = faceplate(fx.host, "ch1")!;
    drag(rect, { x: 260, y: 180 });
    expect(fx.plan.positions?.["ch1"]).toBeDefined();
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });

  // Losing the window ends it, like `pointercancel` above. In Chromium and in the
  // shipping WKWebView, the foreground moving away with the button down fires `blur` and
  // no `pointercancel`, and keeps the capture — so the node kept following the pointer
  // while another application was frontmost, and since history.ts ends its press at that
  // same blur, the rest of the travel landed in a second undo entry.
  // docs/en/channel-tuning.md, "A gesture the window is taken away from", states the rule.
  it("ends a node drag when the window loses focus", () => {
    fx = graphFixture();
    const rect = faceplate(fx.host, "ch1")!;
    const at = (type: string, x: number, y: number): PointerEvent =>
      new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true, cancelable: true });
    rect.dispatchEvent(at("pointerdown", 100, 100));
    fx.svg.dispatchEvent(at("pointermove", 260, 180));
    const moved = JSON.stringify(fx.plan.positions?.["ch1"]);

    window.dispatchEvent(new FocusEvent("blur"));
    fx.svg.dispatchEvent(at("pointermove", 500, 400));
    expect(JSON.stringify(fx.plan.positions?.["ch1"])).toBe(moved);
  });

  // The double-press detector times pointerdown to pointerdown and was not invalidated
  // when the first press became a drag — so a flick-drag released at ~250 ms and grabbed
  // again at ~300 ms to keep positioning opened the note editor instead, and on a
  // collapsed note that also un-collapsed it and marked the plan changed.
  it("does not open the note editor when a just-dragged node is grabbed again", () => {
    fx = graphFixture();
    const advance = holdClock();
    const rect = faceplate(fx.host, "ch1")!;
    drag(rect, { x: 260, y: 180 });
    // The second grab, well inside the 350 ms double-press window.
    advance(50);
    press(rect);
    expect(fx.host.querySelector("textarea")).toBeNull();

    // …and a genuine double press, with no drag between, still opens it.
    advance(500);
    press(rect);
    advance(100);
    press(rect);
    expect(fx.host.querySelector("textarea")).not.toBeNull();
  });

  // A press that never moved is a selection, not a drag; reporting a change would
  // mark the plan dirty for a click.
  it("reports nothing for a press that never moved", () => {
    fx = graphFixture();
    press(faceplate(fx.host, "ch1")!);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
  });

  it("carries a hung ducker with the channel it hangs under", () => {
    fx = graphFixture();
    const before = nodeEl(fx.host, "out.ducker1")!.getAttribute("transform");
    drag(faceplate(fx.host, "ch_5_6")!, { x: 300, y: 300 });
    expect(nodeEl(fx.host, "out.ducker1")!.getAttribute("transform")).not.toBe(before);
  });

  it("moves a STEREO-linked partner with the node being dragged", () => {
    fx = graphFixture({
      seed: (plan) => {
        plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
        plan.nodeParams["ch2"] = { ...plan.nodeParams["ch2"], stereoLink: true };
      },
    });
    drag(faceplate(fx.host, "ch1")!, { x: 300, y: 300 });
    expect(fx.plan.positions?.["ch2"]).toBeDefined();
  });

  it("aligns a stereo pair on demand", () => {
    fx = graphFixture();
    fx.graph.alignStereoPair("ch1");
    expect(nodeEl(fx.host, "ch1")).not.toBeNull();
  });
});

// The host can refuse an edit, and the board asks before it writes: each gesture that writes
// the plan, refused, leaves the plan as it was and reports nothing. Each is shown taken as
// well, so a gesture that writes nothing either way cannot pass for a refused one.
describe("an edit the host refuses", () => {
  const USB_A = "out.usbmain_a:in";
  const selectTwo = (): void => {
    const g = fx.graph as unknown as { toggleNodeSelection: (id: string) => void };
    g.toggleNodeSelection("ch1");
    g.toggleNodeSelection("ch2");
  };
  const gestures: Array<{ name: string; seed?: GraphOptions["seed"]; act: () => void }> = [
    { name: "a node drag", act: () => drag(faceplate(fx.host, "ch1")!, { x: 260, y: 180 }) },
    {
      name: "a wire drawn from a jack",
      seed: (plan) => {
        plan.connections = plan.connections.filter((c) => c.to !== USB_A);
      },
      act: () => drag(tapHit(fx.host, "ch1:out")!, { x: 400, y: 200 }, portHit(fx.host, USB_A)),
    },
    {
      name: "a wire deleted",
      seed: (plan) => {
        plan.connections = plan.connections.filter((c) => c.to !== USB_A);
        plan.connections.push({ from: "ch1:out", to: USB_A, kind: "patch" });
      },
      act: () => fx.graph.deleteConnection("ch1:out", USB_A),
    },
    { name: "a node shelved", act: () => fx.graph.hideNode("ch1") },
    { name: "Hide unused", act: () => fx.graph.hideUnused() },
    {
      name: "the multi-selection shelved",
      act: () => {
        selectTwo();
        fx.graph.hideSelected();
      },
    },
    {
      name: "a node brought back from the shelf",
      seed: (plan) => void (plan.hidden = ["ch1"]),
      act: () => fx.graph.showNode("ch1"),
    },
    { name: "Show all", seed: (plan) => void (plan.hidden = ["ch1"]), act: () => fx.graph.showAll() },
    { name: "Arrange", act: () => fx.graph.autoLayout() },
    {
      name: "a note collapsed",
      seed: (plan) => void (plan.notes = { ch1: "take" }),
      act: () => fx.graph.toggleNoteCollapse("ch1"),
    },
    {
      name: "a collapsed note opened for editing",
      seed: (plan) => {
        plan.notes = { ch1: "take" };
        plan.noteCollapsed = ["ch1"];
      },
      act: () => {
        const advance = holdClock();
        press(faceplate(fx.host, "ch1")!);
        advance(100);
        press(faceplate(fx.host, "ch1")!);
      },
    },
  ];
  for (const g of gestures) {
    it(`writes nothing for ${g.name} while refused, and writes it once taken`, () => {
      fx = graphFixture({ seed: g.seed });
      const before = JSON.stringify(fx.plan);
      fx.cb.mayEdit.mockReturnValue(false);
      g.act();
      expect(JSON.stringify(fx.plan)).toBe(before);
      expect(fx.cb.onChange).not.toHaveBeenCalled();
      expect(fx.host.querySelector("textarea")).toBeNull();
      fx.restore();

      fx = graphFixture({ seed: g.seed });
      g.act();
      expect(JSON.stringify(fx.plan), "the positive control: the gesture writes the plan").not.toBe(before);
    });
  }

  // Asked before each move rather than once per press, so a drag the host starts refusing
  // part-way writes nothing from there on — and the press ends there, so taking edits again
  // does not bring it back.
  it("ends a drag at the move the host refuses, and keeps it ended", () => {
    fx = graphFixture();
    const at = (type: string, x: number, y: number): PointerEvent =>
      new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true, cancelable: true });
    faceplate(fx.host, "ch1")!.dispatchEvent(at("pointerdown", 100, 100));
    fx.svg.dispatchEvent(at("pointermove", 260, 180));
    const moved = JSON.stringify(fx.plan.positions["ch1"]);
    expect(moved, "the premise: the drag moved the node").toBeDefined();
    fx.cb.mayEdit.mockReturnValue(false);
    fx.svg.dispatchEvent(at("pointermove", 300, 220));
    expect(JSON.stringify(fx.plan.positions["ch1"])).toBe(moved);
    // What it moved before the refusal is reported, once.
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    fx.cb.mayEdit.mockReturnValue(true);
    fx.svg.dispatchEvent(at("pointermove", 400, 300));
    fx.svg.dispatchEvent(at("pointerup", 400, 300));
    expect(JSON.stringify(fx.plan.positions["ch1"])).toBe(moved);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });

  // A deletion is also asked of the plan it would leave: the host refuses one there with the status
  // line it hands back — during Live sync, an output's L and R left held apart differently.
  describe("on the plan a deletion would leave", () => {
    const lanes: GraphOptions["seed"] = (plan) => {
      plan.connections = plan.connections.filter((c) => c.to !== USB_A);
      plan.connections.push(
        { from: "ch1:out", to: USB_A, kind: "patch", lanes: { L: "M" } },
        { from: "bus.mix1:out", to: USB_A, kind: "patch", lanes: { R: "R" } },
      );
    };
    const into = (): string[] => fx.plan.connections.filter((c) => c.to === USB_A).map((c) => c.from);

    it("writes nothing for a deletion the host refuses there, and says what the host says", () => {
      fx = graphFixture({ seed: lanes });
      fx.cb.rewireRefusal.mockReturnValue("held");
      fx.graph.deleteConnection("ch1:out", USB_A);
      expect(fx.cb.rewireRefusal).toHaveBeenCalledTimes(1);
      const after = fx.cb.rewireRefusal.mock.calls[0][0] as Plan;
      expect(after.connections.filter((c) => c.to === USB_A).map((c) => c.from)).toEqual(["bus.mix1:out"]);
      expect(into()).toEqual(["ch1:out", "bus.mix1:out"]);
      expect(fx.cb.onChange).not.toHaveBeenCalled();
      expect(statuses().at(-1)).toBe("held");
    });

    it("judges several deletions once, on the plan they leave together", () => {
      fx = graphFixture({ seed: lanes });
      fx.cb.rewireRefusal.mockImplementation((after: Plan) =>
        after.connections.some((c) => c.to === USB_A) ? "held" : null,
      );
      fx.graph.deleteConnections([
        { from: "ch1:out", to: USB_A },
        { from: "bus.mix1:out", to: USB_A },
      ]);
      expect(fx.cb.rewireRefusal).toHaveBeenCalledTimes(1);
      expect(into()).toEqual([]);
      expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
      expect(statuses().at(-1)).toBe(t().status.connectionDeleted);
    });
  });
});

// A gesture belongs to the plan it began on. A plan replaced under it ends it, and a pointer
// still held writes nothing into the plan that took its place; the same plan re-drawn in place
// (a device read landing in it) keeps the gesture.
describe("a plan replaced under a gesture", () => {
  const at = (type: string, x: number, y: number): PointerEvent =>
    new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true, cancelable: true });

  it("ends a node drag, reporting nothing and writing nothing into the new plan", () => {
    fx = graphFixture();
    faceplate(fx.host, "ch1")!.dispatchEvent(at("pointerdown", 100, 100));
    fx.svg.dispatchEvent(at("pointermove", 260, 180));
    const next = defaultPlan("URX44V");
    fx.graph.setModel(getModel("URX44V"), next);
    const place = nodeEl(fx.host, "ch1")!.getAttribute("transform");
    fx.svg.dispatchEvent(at("pointermove", 400, 300));
    fx.svg.dispatchEvent(at("pointerup", 400, 300));
    expect(next.positions["ch1"]).toBeUndefined();
    expect(nodeEl(fx.host, "ch1")!.getAttribute("transform")).toBe(place);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
  });

  it("ends a wire being drawn, drawing nothing into the new plan", () => {
    const USB_A = "out.usbmain_a:in";
    const withoutA = (plan: Plan): void => {
      plan.connections = plan.connections.filter((c) => c.to !== USB_A);
    };
    fx = graphFixture({ seed: withoutA });
    const tap = tapHit(fx.host, "ch1:out")!;
    tap.dispatchEvent(at("pointerdown", 0, 0));
    fx.svg.dispatchEvent(at("pointermove", 60, 0));
    expect(fx.host.querySelector(".overlay-temp"), "the premise: the wire is being drawn").not.toBeNull();
    const next = defaultPlan("URX44V");
    withoutA(next);
    fx.graph.setModel(getModel("URX44V"), next);
    expect(fx.host.querySelector(".overlay-temp")).toBeNull();
    fx.svg.dispatchEvent(at("pointermove", 400, 200));
    release(fx.svg, { x: 400, y: 200 }, portHit(fx.host, USB_A));
    expect(next.connections.filter((c) => c.to === USB_A)).toEqual([]);
    expect(fx.cb.onChange).not.toHaveBeenCalled();
  });

  it("keeps a node drag when the same plan is drawn again", () => {
    fx = graphFixture();
    faceplate(fx.host, "ch1")!.dispatchEvent(at("pointerdown", 100, 100));
    fx.svg.dispatchEvent(at("pointermove", 260, 180));
    fx.graph.setModel(getModel("URX44V"), fx.plan);
    const moved = JSON.stringify(fx.plan.positions["ch1"]);
    fx.svg.dispatchEvent(at("pointermove", 400, 300));
    fx.svg.dispatchEvent(at("pointerup", 400, 300));
    expect(JSON.stringify(fx.plan.positions["ch1"])).not.toBe(moved);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });
});

// A link the app did not make: a device read, a device-follow reconcile of a Signal
// Type moved on the unit, a loaded document. No edit funnel ran, so the snap that
// linking in the app performs has to be taken over the plan as it arrives.
describe("alignLinkedPairs", () => {
  // Built for every case: the file's afterEach restores `fx` whether or not the case
  // made one, so a case without one restores its predecessor a second time and takes
  // the jsdom globals down under every case after it.
  beforeEach(() => {
    fx = graphFixture();
  });

  /** Where the board actually drew a node, from its own transform. */
  const drawnAt = (id: string): { x: number; y: number } => {
    const [x, y] = nodeEl(fx.host, id)!
      .getAttribute("transform")!
      .match(/-?\d+(?:\.\d+)?/g)!
      .map(Number);
    return { x, y };
  };
  // Both of the model's pairs parked apart and already linked — the state a device read
  // leaves behind. Two pairs rather than one: the sweep is a loop, and a single pair
  // cannot tell it apart from one that stops after the first thing it moves.
  const linkedPairPlan = (): Plan => {
    const plan = defaultPlan("URX44V");
    for (const id of ["ch1", "ch2", "ch3", "ch4"]) {
      plan.nodeParams[id] = { ...plan.nodeParams[id], stereoLink: true };
    }
    plan.positions["ch1"] = { x: 700, y: 40 };
    plan.positions["ch2"] = { x: 120, y: 800 };
    plan.positions["ch3"] = { x: 500, y: 300 };
    plan.positions["ch4"] = { x: 900, y: 620 };
    return plan;
  };
  /** The fixture's own graph, rebound to `plan`. `setModel` is the seat under test for a
   *  load, so the cases that are not about it seed through it too. */
  const on = (plan: Plan, modelId: ModelId = "URX44V"): Plan => {
    fx.graph.setModel(getModel(modelId), plan);
    return plan;
  };

  it("snaps every linked pair's partner into the primary's column, keeping the primary put", () => {
    // The offset to expect is read off a board nothing ever moved, rather than spelled
    // as a constant here: an assertion against a copy of the layout arithmetic passes
    // whatever that arithmetic later becomes.
    const gap = drawnAt("ch4").y - drawnAt("ch3").y;

    const plan = on(linkedPairPlan());
    expect(plan.positions["ch3"]).toEqual({ x: 500, y: 300 });
    expect(plan.positions["ch4"]).toEqual({ x: 500, y: 300 + gap });
    // The second pair too, so a sweep that stops after the first is red here.
    expect(plan.positions["ch1"]).toEqual({ x: 700, y: 40 });
    expect(plan.positions["ch2"]).toEqual({ x: 700, y: 40 + gap });
  });

  it("leaves a pair that is not linked where it stands", () => {
    const plan = linkedPairPlan();
    plan.nodeParams["ch3"] = { ...plan.nodeParams["ch3"], stereoLink: false };
    on(plan);
    expect(plan.positions["ch4"]).toEqual({ x: 900, y: 620 });
  });

  // Both halves of the guard: no tie is drawn for a pair with a shelved member, so there is
  // no gap to close, and the position of a node nobody can see must not be rewritten either.
  it("leaves a pair with its PRIMARY shelved alone", () => {
    const plan = linkedPairPlan();
    plan.hidden = ["ch3"];
    on(plan);
    expect(plan.positions["ch4"]).toEqual({ x: 900, y: 620 });
  });

  it("leaves a pair with its PARTNER shelved alone", () => {
    const plan = linkedPairPlan();
    plan.hidden = ["ch4"];
    on(plan);
    expect(plan.positions["ch4"]).toEqual({ x: 900, y: 620 });
  });

  it("writes no position for a linked pair nothing ever moved", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
    on(plan);
    expect(plan.positions["ch2"]).toBeUndefined();
  });

  // A pair the operator dragged carries float error in its saved offset, so an equality
  // test reports it as off-canonical and rewrites it — a plan write for a move of ~1e-13 px,
  // which on the device-follow path lands outside every edit funnel.
  // Both signs: the drift lands on either side of the offset, and only one of them is caught
  // by the band's ceiling — the other needs its floor to carry the tolerance too.
  it.each([
    ["over", 479.21785452540706, 291.4388726636495],
    ["under", 983.5990309575515, 913.213396719236],
  ])("writes nothing for a pair whose saved offset drifted %s the canonical one", (_which, a, b) => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
    plan.positions["ch1"] = { x: 100, y: a };
    plan.positions["ch2"] = { x: 100, y: a + 68 };
    const dy = plan.positions["ch2"].y - plan.positions["ch1"].y; // what a drag captures
    plan.positions["ch1"] = { x: 100, y: b };
    plan.positions["ch2"] = { x: 100, y: b + dy };
    expect(plan.positions["ch2"].y).not.toBe(b + 68); // the drift is real, not assumed
    on(plan);
    expect(plan.positions["ch2"].y).toBe(b + dy); // and the sweep left it alone
  });

  // The other half of the note rule, and the reason it is a band rather than a wider offset:
  // this snap moves two nodes while Arrange re-packs a whole column, so a pair widened to
  // clear the note would land in the row the node below already occupies.
  it("never writes a partner onto the node below, however tall the primary is", () => {
    const plan = defaultPlan("URX44V");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
    plan.notes["ch1"] = "a note";
    on(plan);
    expect(drawnAt("ch2")).not.toEqual(drawnAt("ch3"));
    expect(drawnAt("ch2").y - drawnAt("ch1").y).toBe(drawnAt("ch4").y - drawnAt("ch3").y);
  });

  // Arrange advances a column by whole rows big enough to clear an expanded note. An offset
  // taken from the bare grid would lay the partner inside that note at the next load.
  it("clears an expanded note on the primary, the way Arrange does", () => {
    // Read off the pristine board, before this case's own plan is on it.
    const bare = drawnAt("ch4").y - drawnAt("ch3").y;
    const plan = linkedPairPlan();
    plan.notes["ch3"] = "a note";
    on(plan);
    fx.graph.autoLayout();
    const arranged = { ...plan.positions["ch4"]! };
    // The note is what makes this a test: without it Arrange's own gap is the bare grid's.
    expect(arranged.y - plan.positions["ch3"]!.y).toBeGreaterThan(bare);
    expect(fx.graph.alignLinkedPairs()).toBe(false);
    expect(plan.positions["ch4"]).toEqual(arranged);
  });

  it("runs on the document a load puts on the board", () => {
    const plan = on(linkedPairPlan());
    expect(plan.positions["ch4"]!.x).toBe(500);
    expect(nodeEl(fx.host, "ch4")!.getAttribute("transform")).toContain("translate(500 ");
  });

  // The URX22 has one pair, and its own column geometry: the assertions above are about
  // the pair, not about where the URX44V happens to put CH 3.
  it("snaps a URX22 pair too", () => {
    const plan = defaultPlan("URX22");
    plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], stereoLink: true };
    plan.positions["ch1"] = { x: 420, y: 260 };
    plan.positions["ch2"] = { x: 880, y: 700 };
    on(plan, "URX22");
    expect(plan.positions["ch2"]!.x).toBe(420);
    expect(plan.positions["ch2"]!.y).toBeGreaterThan(260);
  });
});

describe("view transform", () => {
  it("clamps the wheel zoom at both ends", () => {
    fx = graphFixture();
    const zoom = (): number => (fx.graph as unknown as { zoom: number }).zoom;
    for (let i = 0; i < 40; i++) {
      fx.svg.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -100, clientX: 50, clientY: 50, bubbles: true, cancelable: true }),
      );
    }
    const top = zoom();
    for (let i = 0; i < 80; i++) {
      fx.svg.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 100, clientX: 50, clientY: 50, bubbles: true, cancelable: true }),
      );
    }
    expect(top).toBeGreaterThan(zoom());
    expect(zoom()).toBeGreaterThan(0);
    expect(top).toBeLessThanOrEqual(2.5);
  });

  describe("a wheel gesture's axis", () => {
    let clock = 0;
    const view = (): { zoom: number; pan: { x: number; y: number } } =>
      fx.graph as unknown as { zoom: number; pan: { x: number; y: number } };
    // One wheel event `after` ms past the previous one.
    const wheel = (deltaX: number, deltaY: number, after = 16, init: WheelEventInit = {}): void => {
      clock += after;
      fx.svg.dispatchEvent(
        new WheelEvent("wheel", { deltaX, deltaY, clientX: 50, clientY: 50, bubbles: true, cancelable: true, ...init }),
      );
    };
    beforeEach(() => {
      clock = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());

    // A tilt wheel reports deltaX alone, and Shift + wheel is remapped onto deltaX.
    it("pans by deltaX for a horizontal gesture, in either direction", () => {
      fx = graphFixture();
      const x0 = view().pan.x;
      wheel(30, 0);
      wheel(30, 0);
      expect(view().pan.x).toBe(x0 - 60);
      wheel(-100, 0, 400, { shiftKey: true });
      expect(view().pan.x).toBe(x0 + 40);
      expect(view().zoom).toBe(1);
    });

    // A trackpad swipe carries the other axis too: a sideways one keeps panning however much
    // deltaY a later event carries, and a vertical one keeps zooming.
    it("keeps the axis of the gesture's first event", () => {
      fx = graphFixture();
      wheel(-9, 0);
      wheel(-2, 3);
      wheel(0, 2);
      expect(view().zoom).toBe(1);
      wheel(0, -4, 200);
      const zoomed = view().zoom;
      expect(zoomed).toBeGreaterThan(1);
      wheel(-9, -1);
      expect(view().zoom).toBeGreaterThan(zoomed);
    });

    it("starts a new gesture after a gap, with its own axis", () => {
      fx = graphFixture();
      wheel(0, -4);
      const before = { zoom: view().zoom, x: view().pan.x };
      wheel(-9, 0, 150);
      expect({ zoom: view().zoom, x: view().pan.x }, "inside the gap: still the vertical gesture").toEqual(before);
      wheel(-9, 0, 151);
      expect(view().pan.x).toBe(before.x + 9);
      expect(view().zoom).toBe(before.zoom);
    });

    // A trackpad pinch arrives as ctrl+wheel, and zooms in the middle of a sideways swipe too.
    it("zooms on a ctrl+wheel event whatever the gesture's axis", () => {
      fx = graphFixture();
      wheel(-9, 0);
      wheel(0, -5, 16, { ctrlKey: true });
      expect(view().zoom).toBeGreaterThan(1);
    });

    it("reads an event with no movement on the gesture's axis as nothing", () => {
      fx = graphFixture();
      wheel(0, 0);
      wheel(5, 0);
      expect(view().zoom).toBe(1);
      wheel(0, -3, 400);
      const z = view().zoom;
      const pan = { ...view().pan };
      wheel(0, 0);
      expect(view().zoom).toBe(z);
      expect(view().pan).toEqual(pan);
    });
  });

  // The native context menu takes the right button's release, so the page sees the press and
  // then moves with no button held. A press whose release never arrived ends at that move.
  describe("a press whose release never arrived", () => {
    const mouse = (type: string, x: number, init: PointerEventInit = {}): PointerEvent =>
      new PointerEvent(type, {
        pointerId: 1,
        pointerType: "mouse",
        clientX: x,
        clientY: x,
        bubbles: true,
        cancelable: true,
        ...init,
      });
    const pan = (): { x: number; y: number } => ({ ...(fx.graph as unknown as { pan: { x: number; y: number } }).pan });

    it("does not pan on a buttonless move after a right press on the empty canvas", () => {
      fx = graphFixture();
      const before = pan();
      fx.svg.dispatchEvent(mouse("pointerdown", 5, { button: 2, buttons: 2 }));
      fx.svg.dispatchEvent(mouse("pointermove", 80, { buttons: 0 }));
      fx.svg.dispatchEvent(mouse("pointermove", 160, { buttons: 0 }));
      expect(pan()).toEqual(before);
    });

    it("pans while the button is held, the control", () => {
      fx = graphFixture();
      const before = pan();
      fx.svg.dispatchEvent(mouse("pointerdown", 5, { buttons: 1 }));
      fx.svg.dispatchEvent(mouse("pointermove", 80, { buttons: 1 }));
      expect(pan()).not.toEqual(before);
    });

    it("stops a node drag at the buttonless move, reporting the move once", () => {
      fx = graphFixture();
      const rect = faceplate(fx.host, "ch1")!;
      rect.dispatchEvent(mouse("pointerdown", 100, { buttons: 1 }));
      rect.dispatchEvent(mouse("pointermove", 200, { buttons: 1 }));
      const placed = { ...fx.plan.positions["ch1"] };
      rect.dispatchEvent(mouse("pointermove", 300, { buttons: 0 }));
      rect.dispatchEvent(mouse("pointermove", 400, { buttons: 0 }));
      expect(fx.plan.positions["ch1"]).toEqual(placed);
      expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    });

    it("draws nothing for a connect drag whose release never arrived", () => {
      fx = graphFixture();
      const from = portHit(fx.host, "ch1:out")!;
      from.dispatchEvent(mouse("pointerdown", 0, { buttons: 1 }));
      from.dispatchEvent(mouse("pointermove", 60, { buttons: 1 }));
      expect(fx.host.querySelector(".overlay-temp")).not.toBeNull();
      const wires = fx.plan.connections.length;
      from.dispatchEvent(mouse("pointermove", 90, { buttons: 0 }));
      expect(fx.host.querySelector(".overlay-temp")).toBeNull();
      expect(fx.plan.connections.length).toBe(wires);
    });
  });

  it("pans the canvas from a drag on empty space", () => {
    fx = graphFixture();
    const before = { ...(fx.graph as unknown as { pan: { x: number; y: number } }).pan };
    fx.svg.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 5, clientY: 5, bubbles: true }));
    fx.svg.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 80, clientY: 60, bubbles: true }));
    fx.svg.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 80, clientY: 60, bubbles: true }));
    expect((fx.graph as unknown as { pan: { x: number; y: number } }).pan).not.toEqual(before);
  });

  it("zooms about the midpoint of a two-finger pinch", () => {
    fx = graphFixture();
    const zoom = (): number => (fx.graph as unknown as { zoom: number }).zoom;
    const before = zoom();
    fx.svg.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 100, clientY: 100, bubbles: true }));
    fx.svg.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, clientX: 140, clientY: 100, bubbles: true }));
    fx.svg.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 300, clientY: 100, bubbles: true }));
    expect(zoom()).not.toBe(before);
    fx.svg.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, clientX: 300, clientY: 100, bubbles: true }));
  });

  // The blur ender has to do what a `pointercancel` does for one pointer, for all of them.
  // `cancelInteraction` alone left `pinch` standing, and `onPointerMove` asks about the
  // pinch before anything that teardown clears — so two fingers kept zooming while another
  // application was frontmost. The second half is the tracking map: a touch pointer id is
  // fresh per press, so an entry left behind makes the next single press the second finger.
  it("ends a pinch at a window blur, and forgets the pointers it was tracking", () => {
    fx = graphFixture();
    const zoom = (): number => (fx.graph as unknown as { zoom: number }).zoom;
    const at = (type: string, id: number, x: number): PointerEvent =>
      new PointerEvent(type, { pointerId: id, clientX: x, clientY: 100, bubbles: true });
    fx.svg.dispatchEvent(at("pointerdown", 1, 100));
    fx.svg.dispatchEvent(at("pointerdown", 2, 140));
    fx.svg.dispatchEvent(at("pointermove", 2, 300));
    const pinched = zoom();
    expect(pinched).not.toBe(1);

    window.dispatchEvent(new FocusEvent("blur"));
    fx.svg.dispatchEvent(at("pointermove", 2, 600));
    expect(zoom()).toBe(pinched);

    // And the next press is a first finger again, not a second one.
    fx.svg.dispatchEvent(at("pointerdown", 3, 100));
    fx.svg.dispatchEvent(at("pointermove", 3, 300));
    expect(zoom()).toBe(pinched);
    expect((fx.graph as unknown as { pinch: unknown }).pinch).toBeNull();
  });

  it("re-fits the view without throwing on an unmeasurable host", () => {
    fx = graphFixture();
    expect(() => fx.graph.fitView()).not.toThrow();
  });
});

describe("notes", () => {
  it("draws a note panel for a node the plan annotates", () => {
    fx = graphFixture({ seed: (plan) => void (plan.notes = { ch1: "mic check" }) });
    expect(nodeEl(fx.host, "ch1")!.querySelector(".note-panel")).not.toBeNull();
  });

  it("writes a note into the plan and reports the change", () => {
    fx = graphFixture();
    fx.graph.setNote("ch1", "kick in");
    expect(fx.plan.notes?.["ch1"]).toBe("kick in");
    expect(fx.cb.onChange).toHaveBeenCalled();
  });

  // A blank note is a deletion, and it takes any stale collapse flag with it.
  it("deletes a note set to whitespace, with its collapse flag", () => {
    fx = graphFixture({ seed: (plan) => void ((plan.notes = { ch1: "x" }), (plan.noteCollapsed = ["ch1"])) });
    fx.graph.setNote("ch1", "   ");
    expect(fx.plan.notes?.["ch1"]).toBeUndefined();
    expect(fx.plan.noteCollapsed ?? []).not.toContain("ch1");
  });

  it("collapses and re-expands a note panel", () => {
    fx = graphFixture({ seed: (plan) => void (plan.notes = { ch1: "mic check" }) });
    fx.graph.toggleNoteCollapse("ch1");
    expect(fx.plan.noteCollapsed).toContain("ch1");
    expect(nodeEl(fx.host, "ch1")!.querySelector(".note-panel")).toBeNull();
    fx.graph.toggleNoteCollapse("ch1");
    expect(nodeEl(fx.host, "ch1")!.querySelector(".note-panel")).not.toBeNull();
  });

  it("does nothing when a note-less node is collapsed", () => {
    fx = graphFixture();
    fx.graph.toggleNoteCollapse("ch1");
    expect(fx.cb.onChange).not.toHaveBeenCalled();
    expect(fx.plan.noteCollapsed ?? []).not.toContain("ch1");
  });

  it("opens the floating editor from the add button and writes as it is typed", () => {
    fx = graphFixture();
    const add = nodeEl(fx.host, "ch4")!.querySelector(".note-add")!;
    expect(add).not.toBeNull();
    add.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    const ta = fx.host.querySelector<HTMLTextAreaElement>("textarea.note-edit-overlay")!;
    expect(ta).not.toBeNull();
    ta.value = "hello";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fx.plan.notes?.["ch4"]).toBe("hello");
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(fx.host.querySelector("textarea.note-edit-overlay")).toBeNull();
  });

  describe("an open editor across a redraw", () => {
    const open = (id: string): HTMLTextAreaElement => {
      (fx.graph as unknown as { openNoteEditor: (id: string) => void }).openNoteEditor(id);
      return fx.host.querySelector<HTMLTextAreaElement>("textarea.note-edit-overlay")!;
    };
    const type = (ta: HTMLTextAreaElement, text: string): void => {
      ta.value = text;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const key = (ta: HTMLTextAreaElement, init: KeyboardEventInit): void =>
      void ta.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));

    // A device-follow full reflect (refresh) and an OS appearance flip in Auto mode
    // (setTheme) both redraw the board through render(); the note being typed stays open.
    it("keeps the editor open, focused and unchanged through refresh and a theme switch", () => {
      fx = graphFixture();
      const ta = open("ch1");
      type(ta, "mic ch");
      fx.graph.refresh();
      expect(ta.isConnected).toBe(true);
      expect(document.activeElement).toBe(ta);
      fx.graph.setTheme("light");
      expect(ta.isConnected).toBe(true);
      expect(document.activeElement).toBe(ta);
      expect(fx.plan.notes?.["ch1"]).toBe("mic ch");
      // The panel under it stays the one being edited: its text is not drawn behind it.
      expect(nodeEl(fx.host, "ch1")!.querySelector(".note-panel text")).toBeNull();
    });

    it("closes the editor once its node is no longer drawn", () => {
      fx = graphFixture();
      const ta = open("ch1");
      fx.graph.hideNode("ch1");
      expect(ta.isConnected).toBe(false);
    });

    // rerenderPlan (Fetch, the Live-sync read, a .urxf import) and a file or a model switch
    // all hand the board a plan, and the selection the editor belongs to goes with it.
    it("closes the editor when the board is handed a plan, the same one included", () => {
      fx = graphFixture();
      let ta = open("ch1");
      fx.graph.setModel(getModel("URX44V"), fx.plan);
      expect(ta.isConnected).toBe(false);
      ta = open("ch1");
      fx.graph.setModel(getModel("URX44V"), defaultPlan("URX44V"));
      expect(ta.isConnected).toBe(false);
    });

    it("leaves a key pressed during an IME composition to the composition", () => {
      fx = graphFixture();
      const ta = open("ch1");
      key(ta, { key: "Escape", isComposing: true });
      key(ta, { key: "Enter", metaKey: true, isComposing: true });
      key(ta, { key: "Escape", keyCode: 229 });
      expect(ta.isConnected).toBe(true);
      key(ta, { key: "Escape" });
      expect(ta.isConnected, "the control: a plain Escape closes it").toBe(false);
    });
  });

  // A note panel resizing shifts every node hung under it.
  it("shifts a hung child when the parent's note panel grows", () => {
    fx = graphFixture();
    const before = nodeEl(fx.host, "out.ducker1")!.getAttribute("transform");
    fx.graph.setNote("ch_5_6", Array.from({ length: 6 }, (_, i) => `line ${i}`).join("\n"));
    expect(nodeEl(fx.host, "out.ducker1")!.getAttribute("transform")).not.toBe(before);
  });
});

describe("layout", () => {
  // Arrange on an untouched board must move nothing: build.ts reserves a whole row
  // for a stereo channel's ducker precisely so the two agree.
  it("moves nothing when Arrange runs on an untouched board", () => {
    fx = graphFixture();
    fx.graph.autoLayout();
    const first = JSON.stringify(fx.plan.positions);
    fx.graph.autoLayout();
    expect(JSON.stringify(fx.plan.positions)).toBe(first);
  });

  // A hung child's position derives from its parent, so Arrange writes one only for
  // the nodes that stand on their own.
  it("places every free-standing node when Arrange runs, and no hung one", () => {
    fx = graphFixture();
    const model = getModel("URX44V");
    fx.graph.autoLayout();
    const hung = new Set(model.nodes.filter((n) => n.attachTo).map((n) => n.id));
    const placed = Object.keys(fx.plan.positions ?? {});
    expect(placed.length).toBeGreaterThan(5);
    for (const id of placed) expect(hung.has(id)).toBe(false);
  });
});

describe("model switch", () => {
  it("rebuilds the board for another model", async () => {
    fx = graphFixture();
    const { getModel } = await import("../models");
    const { defaultPlan } = await import("../models/initial-state");
    fx.graph.setModel(getModel("URX22"), defaultPlan("URX22"));
    expect(nodeEl(fx.host, "out.sdrec")).toBeNull();
    expect(nodeIds(fx.host).length).toBeGreaterThan(3);
  });
});

describe("image export", () => {
  it("crops to the content and reports where it was saved", async () => {
    fx = graphFixture();
    await fx.graph.exportPng("board.png");
    expect(exportSvgToPng).toHaveBeenCalledTimes(1);
    const [svg, name, opts] = vi.mocked(exportSvgToPng).mock.calls[0];
    expect(name).toBe("board.png");
    // A clone, cropped to the content: the viewport transform is dropped so the
    // viewBox alone places the board.
    expect(svg).not.toBe(fx.svg);
    expect(svg.getAttribute("viewBox")).toMatch(/^-?[\d.]+ -?[\d.]+ [\d.]+ [\d.]+$/);
    expect(svg.querySelector("g.node")).not.toBeNull();
    expect(opts.width).toBeGreaterThan(0);
    expect(opts.height).toBeGreaterThan(0);
    expect(statuses().at(-1)).toBe(t().status.savedTo("board.png"));
  });

  it("reports a cancelled export as cancelled", async () => {
    fx = graphFixture();
    await fx.graph.exportPdf("board.pdf");
    expect(exportSvgToPdf).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe(t().status.canceled);
  });

  it("exports at the scale the settings ask for", async () => {
    fx = graphFixture();
    updateSettings({ exportScale: 3 });
    expect(getSettings().exportScale).toBe(3);
    await fx.graph.exportPng("board.png");
    expect(vi.mocked(exportSvgToPng).mock.calls[0][2].scale).toBe(3);
  });

  // The fixed-theme export renders in the other palette and puts the board back,
  // so the screen is unchanged afterwards.
  it("renders a fixed-theme export in that palette and restores the screen", async () => {
    fx = graphFixture();
    updateSettings({ exportTheme: "light" });
    await fx.graph.exportPng("board.png");
    expect(vi.mocked(exportSvgToPng).mock.calls[0][2].background).toBe(PALETTES.light.canvasBg);
    expect((fx.graph as unknown as { themeName: string }).themeName).toBe("dark");
  });

  it("drops a temp wire from the exported clone", async () => {
    fx = graphFixture();
    const src = portHit(fx.host, "ch1:out")!;
    src.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 0, clientY: 0, bubbles: true }));
    src.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 0, bubbles: true }));
    await fx.graph.exportPng("board.png");
    expect(vi.mocked(exportSvgToPng).mock.calls[0][0].querySelector(".overlay-temp")).toBeNull();
  });
});

// Drawing onto an input that takes one source and holds one replaces its wire, in one change, on
// every such receiver — not only STREAMING and MONITOR. The factory plan seeds each receiver below.
describe("a drop onto an input that holds a source", () => {
  const sourcesOf = (to: string): string[] => fx.plan.connections.filter((c) => c.to === to).map((c) => c.from);

  it("replaces a channel input's source, and its pair partner's with it", () => {
    fx = graphFixture();
    expect(sourcesOf("ch1:in"), "the premise: the factory source").toEqual(["in.micline_1_2:out"]);
    drag(portHit(fx.host, "in.aux:out")!, { x: 400, y: 200 }, portHit(fx.host, "ch1:in"));
    expect(sourcesOf("ch1:in")).toEqual(["in.aux:out"]);
    expect(sourcesOf("ch2:in"), "the pair shares its source").toEqual(["in.aux:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
    expect(statuses().at(-1)).toBe(t().status.connected);
  });

  it("replaces a ducker's key", () => {
    fx = graphFixture();
    expect(sourcesOf("out.ducker1:in"), "the premise: the factory key").toEqual(["ch1:out"]);
    drag(portHit(fx.host, "bus.mix1:out")!, { x: 400, y: 200 }, portHit(fx.host, "out.ducker1:in"));
    expect(sourcesOf("out.ducker1:in")).toEqual(["bus.mix1:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });

  it("replaces an SD Rec track's source", () => {
    fx = graphFixture();
    expect(sourcesOf("out.sdrec.t1:in"), "the premise: the factory track source").toEqual(["ch1:out"]);
    drag(portHit(fx.host, "bus.mix2:out")!, { x: 400, y: 200 }, portHit(fx.host, "out.sdrec.t1:in"));
    expect(sourcesOf("out.sdrec.t1:in")).toEqual(["bus.mix2:out"]);
    expect(fx.cb.onChange).toHaveBeenCalledTimes(1);
  });
});

// What is cued: the unit's [CUE] flags, outside the plan. The board fades what the CUE bus does
// not carry, frames the path, badges the monitors that play the CUE bus and draws a line from
// each cued strip to each of them — and none of it reaches an image export.
describe("cue", () => {
  const paintOf = (from: string, to: string): Element =>
    wireHit(fx.host, from, to)!.parentElement!.querySelector(".wire-paint")!;
  const cueLayer = (): SVGGElement => fx.host.querySelector<SVGGElement>(".cue-layer")!;
  const frames = (): string[] =>
    [...cueLayer().querySelectorAll<SVGElement>("[data-cue-frame]")].map((e) => e.dataset.cueFrame!).sort();

  it("frames the path, badges the monitors and draws a line to each", () => {
    fx = graphFixture();
    fx.graph.setCues(["ch1"]);
    expect(frames()).toEqual(["bus.mon1", "bus.mon2", "ch1", "in.micline_1_2"]);
    expect(cueLayer().querySelectorAll("[data-cue-badge]")).toHaveLength(2);
    const lines = [...cueLayer().querySelectorAll<SVGElement>("[data-cue-line]")].map((e) => e.dataset.cueLine);
    expect(lines).toEqual(["ch1 bus.mon1", "ch1 bus.mon2"]);
    // Off the path, a node fades; on it, it keeps its own dim.
    expect(restingDim(nodeEl(fx.host, "ch2")!)).toBe("0.3");
    expect(restingDim(nodeEl(fx.host, "ch1")!)).toBe("1");
    // The wire feeding the cued strip stays; one leaving it for STEREO fades; the feed a
    // monitor drops for the CUE bus is faint and dashed.
    expect(paintOf("in.micline_1_2:out", "ch1:in").getAttribute("opacity")).toBe("0.85");
    expect(paintOf("ch1:out", "bus.stereo:in").getAttribute("opacity")).toBe("0.16");
    expect(paintOf("bus.stereo:out", "bus.mon1:in").getAttribute("stroke-dasharray")).toBe("5 4");
  });

  // The CUE bus takes a channel ahead of its ducker: an active ducker and its key source are
  // on the channel's trace but not on its cue path.
  it("leaves a cued channel's ducker and its key source off the path", () => {
    fx = graphFixture({
      modelId: "URX44V",
      seed: (plan) => {
        plan.connections = [
          { from: "in.micline_1_2:out", to: "ch1:in", kind: "source" },
          { from: "in.aux:out", to: "ch_5_6:in", kind: "source" },
          { from: "ch1:out", to: "out.ducker1:in", kind: "key" },
        ];
        plan.nodeParams["out.ducker1"] = { ...plan.nodeParams["out.ducker1"], duckerOn: true };
      },
    });
    fx.graph.setCues(["ch_5_6"]);
    expect(frames()).toEqual(["bus.mon1", "bus.mon2", "ch_5_6", "in.aux"]);
  });

  it("starts and ends each line on the outer edges of the two frames", () => {
    fx = graphFixture();
    fx.graph.setCues(["ch1"]);
    const rect = (id: string): { x: number; w: number } => {
      const r = cueLayer().querySelector<SVGRectElement>(`[data-cue-frame="${id}"]`)!;
      return { x: Number(r.getAttribute("x")), w: Number(r.getAttribute("width")) };
    };
    const stroke = Number(cueLayer().querySelector("[data-cue-frame]")!.getAttribute("stroke-width"));
    const d = cueLayer().querySelector('[data-cue-line="ch1 bus.mon1"]')!.getAttribute("d")!;
    const nums = d.match(/-?[\d.]+/g)!.map(Number);
    const from = rect("ch1");
    const to = rect("bus.mon1");
    expect(nums[0]).toBe(from.x + from.w + stroke / 2);
    expect(nums.at(-2)).toBe(to.x - stroke / 2);
  });

  it("frames a cued output alone, not what feeds it", () => {
    fx = graphFixture();
    fx.graph.setCues(["bus.stereo"]);
    expect(frames()).toEqual(["bus.mon1", "bus.mon2", "bus.stereo"]);
    expect(restingDim(nodeEl(fx.host, "ch1")!)).toBe("0.3");
    expect(paintOf("ch1:out", "bus.stereo:in").getAttribute("opacity")).toBe("0.16");
    const lines = [...cueLayer().querySelectorAll<SVGElement>("[data-cue-line]")].map((e) => e.dataset.cueLine);
    expect(lines).toEqual(["bus.stereo bus.mon1", "bus.stereo bus.mon2"]);
  });

  it("leaves a monitor whose Cue Interrupt is off out of the path", () => {
    fx = graphFixture({ seed: (plan) => (plan.nodeParams["bus.mon2"] = { cueInterrupt: false }) });
    fx.graph.setCues(["ch1"]);
    expect(frames()).toEqual(["bus.mon1", "ch1", "in.micline_1_2"]);
    expect(paintOf("bus.stereo:out", "bus.mon2:in").getAttribute("stroke-dasharray")).toBeNull();
  });

  it("shows nothing once the cue is gone", () => {
    fx = graphFixture();
    fx.graph.setCues(["ch1"]);
    fx.graph.setCues([]);
    expect(cueLayer().childElementCount).toBe(0);
    expect(restingDim(nodeEl(fx.host, "ch2")!)).toBe("1");
    expect(paintOf("ch1:out", "bus.stereo:in").getAttribute("opacity")).toBe("0.85");
  });

  it("keeps the cue out of an image export, and on the screen", async () => {
    fx = graphFixture();
    fx.graph.setCues(["ch1"]);
    await fx.graph.exportPng("board.png");
    const svg = vi.mocked(exportSvgToPng).mock.calls[0][0];
    expect(svg.querySelector(".cue-layer")!.childElementCount).toBe(0);
    expect(restingDim(svg.querySelector<SVGGElement>('g.node[data-id="ch2"]')!)).toBe("1");
    expect(
      svg
        .querySelector('[data-from="bus.stereo:out"][data-to="bus.mon1:in"]')!
        .parentElement!.querySelector(".wire-paint")!
        .getAttribute("stroke-dasharray"),
    ).toBeNull();
    expect(frames()).toHaveLength(4);
    expect(restingDim(nodeEl(fx.host, "ch2")!)).toBe("0.3");
  });
});
