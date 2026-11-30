// @vitest-environment jsdom

// The status line and the error box around a write, on a unit holding every value this app writes inside its rule;
// and an HPF frequency the unit holds outside what the control link writes.
//
// The setup, the teardown and the helpers every desktop case shares are `main.device.test-util.ts`'s,
// which also states what the device table does and does not model.

import { describe, expect, it, vi } from "vitest";
import { $, bootApp, deviceCommands, statusText } from "./main.test-util";
import type { TauriShell } from "./main.test-util";
import { fxParams } from "./core/control/fx-effect";
import { PARAMS } from "./core/control/params";
import { cmdAddr, nodeLeafRules, planToCommandOrigins, planToCommands } from "./core/control/translate";
import { nodeParamContestPath } from "./core/plan-history";
import { getModel } from "./models";
import { defaultPlan } from "./models/initial-state";
import { t } from "./i18n";
import {
  SLOW,
  bootDevice,
  invoked,
  chooseRate,
  TRACK_COUNT_SEED,
  TRACK_COUNT_ADDR,
  countFor,
  pressNode,
  paramRow,
  deviceWrites,
  deviceWriteLog,
} from "./main.device.test-util";

/** A table seed holding the factory plan's value at every address a node-param leaf the write
 *  bounds is sent to, so a read of the unit finds each of those leaves inside its rule. */
function boundedLeavesAtFactory(): Record<string, number> {
  const model = getModel("URX44V");
  const factory = defaultPlan("URX44V");
  const leaves = new Set(
    model.nodes.flatMap((n) =>
      nodeLeafRules(model, n.id, factory.nodeParams[n.id]).map(([path]) => nodeParamContestPath(n.id, path)),
    ),
  );
  const origins = planToCommandOrigins(model, factory);
  const seed: Record<string, number> = {};
  for (const c of planToCommands(model, factory)) {
    const origin = origins.get(cmdAddr(c));
    if (typeof origin === "string" && leaves.has(origin)) seed[`${c.paramId}/${c.x}/${c.y}`] = c.vdValue;
  }
  return seed;
}

describe("the line a write leaves", () => {
  // Every node-param leaf the write bounds is seeded at the factory plan's value — a GATE attack,
  // a stereo channel's Rec Point and the oscillator interval all read 0 otherwise, and the write
  // takes each of those back as well — and each FX return at its factory type's values, from the
  // catalogue rather than by hand, since the control package reads an FX return only as an effect
  // it offers. A partial seed would move the count these cases assert for a reason they are not about.
  const unitInRule = (): Record<string, number> => {
    const seed: Record<string, number> = { ...boundedLeavesAtFactory(), [`${PARAMS.SAMPLE_RATE.id}/0/0`]: 48_000 };
    for (const [typeId, arrId, type] of [
      [679, 681, 0],
      [683, 685, 1024],
    ] as const) {
      seed[`${typeId}/0/0`] = type;
      for (const d of fxParams(type)) seed[`${arrId}/0/${d.slot}`] = d.def;
    }
    return seed;
  };

  // What the status assertions after a selection rest on: `pressNode` completes the press, so
  // the board's path-trace line does not land over the line a case is reading.
  it("completes the node press, so the path trace never writes over the line", SLOW, async () => {
    const shell = await bootDevice({}, true, unitInRule());
    const fx2 = (): SVGGElement => $("graph-host").querySelector<SVGGElement>('g.node[data-id="bus.fx2"]')!;

    // The control first, because it is what bounds the wait below. An OPEN press holds and
    // then writes the trace line, and the hold is TAKEN here rather than restated from the
    // board's own constant — a hold that grows carries this case with it instead of leaving
    // a copy behind to go stale.
    const armed = performance.now();
    fx2().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }));
    await vi.waitFor(() => expect(statusText()).toBe(t().status.pathNone("FX 2")), { timeout: 20_000 });
    const hold = performance.now() - armed;

    // …and the completed press does not, twice that hold later. The fetch supplies a line the
    // trace cannot be mistaken for, so an overwrite is visible rather than indistinguishable.
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    const line = statusText();
    expect(line).not.toBe(t().status.pathNone("FX 2"));

    pressNode("bus.fx2");
    await new Promise((resolve) => setTimeout(resolve, hold * 2));
    expect(statusText()).toBe(line);
  });

  // The dialog is where an error message is routed, and it can fail to be raised at all — the
  // shell's own command can reject. The status line is then the only surface left, and it has
  // just been cleared for the dialog: the operator would be looking at a run that says nothing
  // failed. Driven at the site that also KEEPS a line, so both halves have to survive.
  it("puts the error on the line when the dialog cannot be raised", SLOW, async () => {
    const seed = unitInRule();
    seed[TRACK_COUNT_SEED] = 8;
    const table = deviceCommands(
      {
        // Confirms still answer; only the error modal fails, which is the shape a broken
        // dialog plugin takes — a stub that rejected both would stop the write at its confirm.
        "plugin:dialog|message": (a: Record<string, unknown>) => {
          if (a.kind === "error") throw new Error("no dialog");
          return "Ok";
        },
      },
      seed,
    );
    const baseGet = table.vd_get as (a: Record<string, unknown>) => number;
    const baseSet = table.vd_set as (a: Record<string, unknown>) => void;
    let written = false;
    table.vd_set = (a: Record<string, unknown>) => {
      written = true;
      return baseSet(a);
    };
    table.vd_get = (a: Record<string, unknown>) => {
      if (written && `${a.paramId}:${a.x}:${a.y}` === TRACK_COUNT_ADDR) throw new Error("device-lost");
      return baseGet(a);
    };
    const shell = (await bootApp({ tauri: table }))!;
    chooseRate(96_000);
    $("btn-write").click();
    await invoked(shell, "vd_disconnect");

    // The positive control: the write went out, so the recorder tail ran and its read failed.
    expect(deviceWrites(shell)).toBeGreaterThan(10);
    const message = t().error.trackCountReread(t().error.shell.deviceLost);
    // The failure in a box of its own, and the line still saying what the write achieved.
    await vi.waitFor(() => expect($("error-box-modal").hidden).toBe(false));
    expect($("error-box-body").textContent).toBe(message);
    expect(countFor(statusText(), t().status.written)).toBeGreaterThan(0);
  });

  // …and it must not do that over a NEWER line. The dialog's rejection arrives whenever the
  // shell gets round to it, and by then the operator may have been told something else — the
  // failure it carries is already logged, while the line on screen is what they are reading.
  it("leaves a line written after the dialog failed alone", SLOW, async () => {
    const seed = unitInRule();
    seed[TRACK_COUNT_SEED] = 8;
    let refuseDialog = (): void => {};
    const table = deviceCommands(
      {
        // Held open, so the case decides WHEN the rejection lands rather than racing it.
        "plugin:dialog|message": (a: Record<string, unknown>) =>
          a.kind === "error" ? new Promise((_, reject) => (refuseDialog = () => reject(new Error("no dialog")))) : "Ok",
      },
      seed,
    );
    const baseGet = table.vd_get as (a: Record<string, unknown>) => number;
    const baseSet = table.vd_set as (a: Record<string, unknown>) => void;
    let written = false;
    table.vd_set = (a: Record<string, unknown>) => {
      written = true;
      return baseSet(a);
    };
    table.vd_get = (a: Record<string, unknown>) => {
      if (written && `${a.paramId}:${a.x}:${a.y}` === TRACK_COUNT_ADDR) throw new Error("device-lost");
      return baseGet(a);
    };
    const shell = (await bootApp({ tauri: table }))!;
    chooseRate(96_000);
    $("btn-write").click();
    await invoked(shell, "vd_disconnect");
    expect(deviceWrites(shell)).toBeGreaterThan(10);

    // Something newer on the line — holding a node traces its signal path and reports it —
    // and only then does the dialog give up. Waited for by the line CHANGING rather than by
    // the hold's own duration, so the case does not restate a constant the view owns.
    const before = statusText();
    $("graph-host")
      .querySelector<SVGGElement>('g.node[data-id="bus.fx2"]')!
      .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(statusText()).not.toBe(before), { timeout: 10_000 });
    const newer = statusText();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      refuseDialog();
      await vi.waitFor(() => expect(logged).toHaveBeenCalled());
      // Both readable at once, which is the whole reason the failure does not go to the line:
      // the newer thing the operator was told stands, and the failure is in a box of its own.
      expect(statusText()).toBe(newer);
      expect($("error-box-modal").hidden).toBe(false);
      expect($("error-box-body").textContent).toContain(t().error.shell.deviceLost);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("an HPF frequency the unit holds outside what the control link writes", () => {
  const HPF_CH1 = `${PARAMS.HPF_FREQ.id}/0/0`;
  // Whichever way a write went: the HPF frequency goes through the control package.
  const hpfWrites = (shell: TauriShell): number[] =>
    deviceWriteLog(shell).flatMap((w) => (w.paramId === PARAMS.HPF_FREQ.id ? [w.value] : []));
  const shownHpf = (): string => {
    pressNode("ch1");
    return paramRow(t().inspector.hpfFreq).querySelector(".param-val")?.textContent ?? "";
  };

  it("reads it as it stands, leaves it out of the write, and says so on the write's line", SLOW, async () => {
    const shell = await bootDevice({}, true, { [HPF_CH1]: 2500 });
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownHpf()).toBe("250 Hz");

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    expect(hpfWrites(shell), "no HPF frequency is written at all: the others already match").toEqual([]);
    expect(statusText()).toContain(t().status.hpfFreqNotSent("CH 1", 1));
    // …and the plan still holds what the unit does.
    expect(shownHpf()).toBe("250 Hz");
  });

  // 120 Hz is what a unit carries over from the firmware before 1.5, and no stop of the knob:
  // the plan reads the stop below it, and a write puts the unit on that stop.
  it("reads 120 Hz as 118 Hz, and writes 118 Hz", SLOW, async () => {
    const shell = await bootDevice({}, true, { [HPF_CH1]: 1200 });
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownHpf()).toBe("118 Hz");

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    expect(hpfWrites(shell)).toEqual([1180]);
    expect(statusText()).not.toContain("HPF Freq");
  });
});
