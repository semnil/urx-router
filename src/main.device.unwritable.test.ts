// @vitest-environment jsdom

// A raw the unit holds that this app cannot write, and what the plan may take from a write.
//
// The setup, the teardown and the helpers every desktop case shares are `main.device.test-util.ts`'s,
// which also states what the device table does and does not model.

import { describe, expect, it, vi } from "vitest";
import { $, bootApp, deviceCommands, statusText } from "./main.test-util";
import type { TauriShell } from "./main.test-util";
import { fxParams } from "./core/control/fx-effect";
import { INSERT_FX_NONE, OSC_MODE_BURST, PARAMS } from "./core/control/params";
import { ENGINE_COMPANDER_INPUT, insertFxDefaults } from "./core/control/insert-fx-effect";
import { EQ_TYPE_GEQ, GEQ_LIMIT_15, GEQ_LIMIT_OPTIONS, GEQ_LINK_OPTIONS, geqLinkFactory } from "./core/geq";
import { cmdAddr, nodeLeafRules, planToCommandOrigins, planToCommands } from "./core/control/translate";
import { nodeParamContestPath } from "./core/plan-history";
import { getModel } from "./models";
import { defaultPlan } from "./models/initial-state";
import { EDIT_MENU_EVENT, EDIT_UNDO_ID } from "./core/platform";
import { t } from "./i18n";
import {
  SLOW,
  bootDevice,
  invoked,
  live,
  chooseRate,
  TRACK_COUNT_SEED,
  TRACK_COUNT_ADDR,
  errors,
  countFor,
  syncCountFor,
  SAVES,
  pressNode,
  countedHead,
  paramRow,
  COMPANDER_H,
  pickInsertFx,
  undoEdit,
  quiet,
  deviceWrites,
  deviceWriteLog,
} from "./main.device.test-util";

// A raw the unit holds and this app cannot write. The load path repairs a document, so the way
// one reaches the plan is a DEVICE read: the unit's own encoder stops where the window does,
// but the wire does not, and an earlier build of this app could put one there. Only a value the
// read still takes as the unit's raw arrives this way — the oscillator's, the output buses'
// Flex12GEQ: an FX or Insert-FX value, an output bus's 4band PEQ or 1-knob value and the STREAMING
// delay's are read through the control package, which refuses one outside what it writes.
//
// What the plan may take from a write is keyed on the ADDRESSES the device confirmed, not on
// the write having succeeded — the last case is why. A live session whose snapshot already
// agrees sends nothing, so an unrelated edit produces a successful flush that never carried
// this address, and an earlier version of this adopted on that flush.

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

describe("a value the unit holds and the app cannot write", () => {
  // The oscillator's Interval, which a read still takes as the unit's raw and the write bounds to its
  // window. An FX value or an Insert-FX engine value outside what the app writes does not reach the
  // plan this way: the control package refuses it on the read, and the node is left unread.
  const OSC_INTERVAL = PARAMS.OSC_BURST_INTERVAL.id;
  const MIN = 1;
  const MAX = 30;
  const BELOW = MIN - 1;
  /** The Interval as the inspector draws it. */
  const interval = (v: number): string => `${v} s`;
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
  // The oscillator in Burst Noise, the mode the Interval belongs to, with the Interval below its window.
  const unitHoldingLowInterval = (): Record<string, number> => ({
    ...unitInRule(),
    [`${PARAMS.OSC_MODE.id}/0/0`]: OSC_MODE_BURST,
    [`${OSC_INTERVAL}/0/0`]: BELOW,
  });
  // …and CH 1 and CH 2 running Compander-H, with the effect's own values in their engine. No Effect
  // chosen on both after the read puts two insert-FX selectors, heads, in the write, for the cases
  // that stop a write on one: the refused one has the other behind it, unsent.
  const unitWithCompanders = (): Record<string, number> => {
    const seed = unitHoldingLowInterval();
    for (const y of [0, 1]) seed[`${PARAMS.INSERT_FX.id}/0/${y}`] = COMPANDER_H;
    for (const [slot, v] of Object.entries(insertFxDefaults("compander", COMPANDER_H)))
      seed[`${ENGINE_COMPANDER_INPUT}/0/${slot}`] = v;
    return seed;
  };
  /** The insert effect of each of `nodes` taken off, the way the operator takes it off: each
   *  selector is then a write. */
  const clearEffects = (...nodes: string[]): void => {
    for (const id of nodes) {
      pressNode(id);
      pickInsertFx(INSERT_FX_NONE);
    }
  };
  // Read off the surface rather than out of module state: what the operator sees IS the
  // question. The node is selected and the Interval's readout taken, per reading, so each one is
  // a fresh draw of the plan as it stands.
  const shownInterval = (): string => {
    pressNode("bus.osc");
    return paramRow(t().inspector.oscInterval).querySelector(".param-val")?.textContent ?? "";
  };
  /** One of the oscillator's sliders, taken fresh from the inspector: the Interval, or the Level,
   *  which is where an ordinary operator edit to the node is made here — a row that is NOT the
   *  Interval these cases are about. */
  const oscSlider = (label: string): HTMLInputElement => {
    pressNode("bus.osc");
    return paramRow(label).querySelector<HTMLInputElement>("input[type=range]")!;
  };
  /** Move `slider` to `value` the way a drag ends. */
  const slideTo = (slider: HTMLInputElement, value: string): void => {
    slider.value = value;
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  };

  // What the status assertions after a selection rest on: `pressNode` completes the press, so
  // the board's path-trace line does not land over the line a case is reading.
  it("completes the node press, so the path trace never writes over the line", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval());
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

  it("reads it verbatim, then takes the sent value once the device has confirmed it", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval());
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    // The read is verbatim: what the unit holds, not what the app could write.
    expect(shownInterval()).toBe(interval(BELOW));

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The line the WRITE ended on.
    expect(statusText()).toContain(t().status.paramsBounded(1));
    // …and the write's own value is what the plan ends up holding, so the panel and the unit
    // name the same setting from here on.
    expect(shownInterval()).toBe(interval(MIN));
  });

  // The document is where the plan's value goes on living, so the same is read back through two
  // saves: the read files the unit's raw there as the unit reported it, and the write's bound
  // replaces it once the device has confirmed it.
  it("takes a raw the read stored verbatim back in the document once the device confirmed it", SLOW, async () => {
    const shell = await bootDevice(SAVES, true, unitHoldingLowInterval());
    const saved = async (): Promise<unknown> => {
      const before = shell.count("write_text_file");
      $("btn-save").click();
      await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(before + 1), { timeout: 10_000 });
      const doc = JSON.parse(
        String((shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents),
      );
      return doc.nodeParams["bus.osc"].osc.interval;
    };

    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(await saved(), "the read is verbatim").toBe(BELOW);

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    expect(
      deviceWriteLog(shell).flatMap((w) => (w.paramId === OSC_INTERVAL ? [w.value] : [])),
      "the write sends the bound",
    ).toEqual([MIN]);
    expect(statusText()).toContain(t().status.paramsBounded(1));
    expect(await saved()).toBe(MIN);
  });

  // The recorder tail runs in a FINALLY, after the write has written its outcome. A read that
  // fails there raises a dialog through `showError`, which clears the status — right for a
  // stale "Connecting…" behind a dialog, wrong for the line that says the plan changed. The
  // dialog names the recorder read; nothing else names the values the write took back.
  //
  // Both halves are driven, because "the line is there" passes on its own whenever the tail
  // does not run at all: the rate has to land (which arms the tail) AND the cancel has to fall
  // inside the converge's re-read (which is what leaves something to take back).
  // The numeric phase can finish and the cancel still land — between the converge returning
  // and the name writes. The adoption has already changed the plan by then, so leaving that
  // gate to throw hands `withDevice` a bare "Canceled" and the count goes unsaid, which is
  // the same silence this whole block exists to close.
  it("reports what a cancel between the numeric phase and the names took back", SLOW, async () => {
    const table = deviceCommands({ "plugin:dialog|message": "Ok" }, unitHoldingLowInterval());
    const baseGet = table.vd_get as (a: Record<string, unknown>) => number;
    const baseSet = table.vd_set as (a: Record<string, unknown>) => void;
    // The address the confirm diff reads LAST, taken from that diff rather than named here:
    // it is the emit's own last command, and a name would go stale the day the emit grows one.
    const readSoFar: string[] = [];
    let lastOfDiff = "";
    table.vd_set = (a: Record<string, unknown>) => {
      if (!lastOfDiff) lastOfDiff = readSoFar[readSoFar.length - 1] ?? "";
      return baseSet(a);
    };
    table.vd_get = (a: Record<string, unknown>) => {
      const key = `${a.paramId}:${a.x}:${a.y}`;
      if (!lastOfDiff) readSoFar.push(key);
      const value = baseGet(a);
      // Answered, so the converge's re-read leaves its loop with nothing residual — the store
      // keeps every write — and the next thing the flow reaches is the gate before the names.
      if (lastOfDiff && key === lastOfDiff) $("btn-write").click();
      return value;
    };
    const shell = (await bootApp({ tauri: table }))!;
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The positive control: without a write there is no converge to finish, and the case would
    // be measuring a cancel taken before anything went out.
    expect(deviceWrites(shell)).toBeGreaterThan(10);
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled + ` — ${t().status.paramsBounded(1)}`));
    expect(shownInterval()).toBe(interval(MIN));
  });

  it("keeps the line that says the plan changed when the recorder re-read fails", SLOW, async () => {
    const withRecorderRead = async (failRead: boolean): Promise<TauriShell> => {
      const seed = unitHoldingLowInterval();
      seed[TRACK_COUNT_SEED] = 8;
      const table = deviceCommands({ "plugin:dialog|message": "Ok" }, seed);
      const baseGet = table.vd_get as (a: Record<string, unknown>) => number;
      const baseSet = table.vd_set as (a: Record<string, unknown>) => void;
      let written = false;
      table.vd_set = (a: Record<string, unknown>) => {
        written = true;
        return baseSet(a);
      };
      table.vd_get = (a: Record<string, unknown>) => {
        if (failRead && written && `${a.paramId}:${a.x}:${a.y}` === TRACK_COUNT_ADDR) throw new Error("device-lost");
        const value = baseGet(a);
        // Cancel during the converge's re-read, once this address has answered: the rate went
        // out earlier in the same round, so the recorder tail is armed by the time it lands.
        if (written && Number(a.paramId) === OSC_INTERVAL) $("btn-write").click();
        return value;
      };
      const shell = (await bootApp({ tauri: table }))!;
      $("btn-fetch").click();
      await invoked(shell, "vd_disconnect");
      const picker = $<HTMLSelectElement>("rate-picker");
      picker.value = "96000";
      picker.dispatchEvent(new Event("change"));
      $("btn-write").click();
      await invoked(shell, "vd_disconnect", 2);
      return shell;
    };
    const line = t().status.canceled + ` — ${t().status.paramsBounded(1)}`;

    // The control: with the re-read answering, the cancel line carries the count.
    await withRecorderRead(false);
    await vi.waitFor(() => expect(statusText()).toBe(line));
    expect(shownInterval()).toBe(interval(MIN));

    // And with it failing, which is the half that lost the line.
    const shell = await withRecorderRead(true);
    await vi.waitFor(() => expect(statusText()).toBe(line));
    expect(shownInterval()).toBe(interval(MIN));
    // The dialog is still raised — the read failure is news of its own, not something the
    // restored line stands in for.
    expect(errors(shell)).toContain(t().error.trackCountReread(t().error.shell.deviceLost));
  });

  it("takes what the device confirmed before a cancel, and says so", SLOW, async () => {
    // The cancel lands during the converge's re-read, after this address has answered with the
    // value the write sent. The loop throws and there is no result to read the confirmation
    // off — and this write was the plan's only chance at it, since the value that landed is
    // what stops the address differing: every later diff finds the unit already agreeing.
    const base = deviceCommands({ "plugin:dialog|message": "Ok" }, unitHoldingLowInterval());
    const get = base.vd_get as (a: Record<string, unknown>) => number;
    const set = base.vd_set as (a: Record<string, unknown>) => void;
    let writes = 0;
    const shell = (await bootApp({
      tauri: {
        ...base,
        vd_set: (a: Record<string, unknown>) => {
          writes++;
          return set(a);
        },
        vd_get: (a: Record<string, unknown>) => {
          const value = get(a);
          // A second press is what cancels an in-flight write. Only after a write has gone out,
          // so the diff that builds the confirm prompt runs to the end.
          if (writes > 0 && a.paramId === OSC_INTERVAL) $("btn-write").click();
          return value;
        },
      },
    }))!;
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The positive control: the write reached the unit and the cancel reached the flow. Without
    // both, "the plan took the value" would be a statement about a write that never ran.
    expect(writes).toBeGreaterThan(0);
    // The line is written in the handler that catches the abort, which runs AFTER the
    // connection is released — so the disconnect this case waited on does not imply it yet.
    await vi.waitFor(() => expect(statusText()).toContain(t().status.canceled));
    expect(shownInterval()).toBe(interval(MIN));
    expect(statusText()).toContain(t().status.paramsBounded(1));
  });

  /** The insert-FX selectors the operator's No Effect on CH 1 and CH 2 puts in the write accept
   *  their write and do not keep it, so a second round goes out, and that one fails with `fail` —
   *  which stops the loop before it can re-read. */
  const writeStoppedBySelector = async (fail: string): Promise<void> => {
    //
    // SAVES because a write that fails offers its report — an unstubbed save dialog rejects,
    // and the flow then reports a device failure instead of the partial write it had. The
    // write's own confirm is answered and the retry a STOPPED write offers is declined, or a
    // stub that agrees to everything retries the same refusal for ever; counted from the click
    // rather than from the run, since the fetch below raises a confirm of its own.
    let writing = false;
    let confirms = 0;
    const base = deviceCommands(
      {
        ...SAVES,
        "plugin:dialog|message": (a: Record<string, unknown>) =>
          a.buttons === "OkCancel" && writing && ++confirms > 1 ? "Cancel" : "Ok",
      },
      unitWithCompanders(),
    );
    const set = base.vd_set as (a: Record<string, unknown>) => void;
    // EVERY insert-FX selector, and counted per ADDRESS. Refusing one of the family would let
    // an earlier selector's acknowledgement clear the ledger, which is the other case and would
    // let this one pass without measuring its own; counting across the family instead refuses
    // the second selector of round 1, and the round the confirmations come from never happens.
    const writes = new Map<string, number>();
    let refusals = 0;
    const shell = (await bootApp({
      tauri: {
        ...base,
        vd_set: (a: Record<string, unknown>) => {
          if (a.paramId !== PARAMS.INSERT_FX.id) return set(a);
          const key = `${a.paramId}/${a.x}/${a.y}`;
          const n = (writes.get(key) ?? 0) + 1;
          writes.set(key, n);
          // Accepted and not kept the first time, so it is still differing when the re-read
          // comes round; answered the second, which is what stops the loop. The MESSAGE is the
          // point: `vd.rs` sends before it waits, so only its own refusal code says the write
          // did not land, and a bare failure would be the other case.
          if (n > 1) {
            refusals++;
            throw new Error(`${fail}: ${a.paramId}:${a.x}:${a.y}`);
          }
          return null;
        },
      },
    }))!;
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));
    clearEffects("ch1", "ch2");

    writing = true;
    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The positive control: without a second send there is no failing round, and the pair below
    // would be asserting the ordinary clean-write path under another name.
    expect(refusals).toBeGreaterThan(0);
    // …and the premise that makes this the side-effect case: what failed is a head, whose
    // acknowledgement — and whose unknown answer — empties the ledger.
    expect(PARAMS.INSERT_FX.sideEffect).toBe("converge");
  };

  // A cancel taken in a RETRY throws out of that attempt, and the line the neutral cancel
  // handler would write says nothing about what the attempt before it took back. The count is
  // carried across attempts for that: each attempt adopts different keys, since a key the plan
  // has already taken is no longer a problem the next one reports.
  /** What a retry offer says, whatever numbers it carries — the confirm has to be told apart
   *  from the write's own, and the stub sees only the message. */
  const RETRY_PHRASE = countedHead(t().confirm.writeRetry(0, 0));

  /**
   * A write whose FIRST attempt takes a value back and then stops, with the retry accepted —
   * the transition where a per-attempt count goes missing, since the plan has already taken
   * the key and the next attempt's diff no longer reports it.
   *
   * `insertFx(n)` decides what the nth write to an insert-FX selector does: dropping one and
   * refusing the next is what stops attempt 1 with commands behind it unsent. `onRead` sees
   * every read, with the attempt it belongs to, which is where a case puts its cancel.
   */
  const retryAfterStop = async (
    insertFx: (n: number, attempt: number) => "drop" | "refuse" | "keep",
    onRead?: (attempt: number, wroteThisAttempt: boolean) => void,
    retries = 1,
  ): Promise<TauriShell> => {
    let writing = false;
    let attempt = 1;
    let offers = 0;
    let wroteThisAttempt = false;
    const base = deviceCommands(
      {
        ...SAVES,
        "plugin:dialog|message": (a: Record<string, unknown>) => {
          const retry = a.buttons === "OkCancel" && writing && String(a.message ?? "").includes(RETRY_PHRASE);
          if (!retry) return "Ok";
          if (++offers > retries) return "Cancel";
          attempt++;
          wroteThisAttempt = false;
          return "Ok";
        },
      },
      unitWithCompanders(),
    );
    const set = base.vd_set as (a: Record<string, unknown>) => void;
    const get = base.vd_get as (a: Record<string, unknown>) => number;
    const writes = new Map<string, number>();
    const shell = (await bootApp({
      tauri: {
        ...base,
        vd_get: (a: Record<string, unknown>) => {
          const value = get(a);
          onRead?.(attempt, wroteThisAttempt);
          return value;
        },
        vd_set: (a: Record<string, unknown>) => {
          wroteThisAttempt = true;
          if (a.paramId !== PARAMS.INSERT_FX.id) return set(a);
          const key = `${a.paramId}/${a.x}/${a.y}`;
          const n = (writes.get(key) ?? 0) + 1;
          writes.set(key, n);
          const what = insertFx(n, attempt);
          if (what === "refuse") throw new Error(`broker-rejected: ${a.paramId}:${a.x}:${a.y}`);
          return what === "keep" ? set(a) : null;
        },
      },
    }))!;
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));
    clearEffects("ch1", "ch2");

    writing = true;
    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The positive control every case shares: attempt 1 stopped, so a retry was offered and
    // taken. The other — that the plan took the value back — is asserted per case AFTER its
    // status assertion, since reading the panel selects a node and that writes the line.
    expect(offers).toBeGreaterThan(0);
    return shell;
  };

  const BOUNDED_ONE = ` — ${t().status.paramsBounded(1)}`;

  // The dialog is where an error message is routed, and it can fail to be raised at all — the
  // shell's own command can reject. The status line is then the only surface left, and it has
  // just been cleared for the dialog: the operator would be looking at a run that says nothing
  // failed. Driven at the site that also KEEPS a line, so both halves have to survive.
  it("puts the error on the line when the dialog cannot be raised", SLOW, async () => {
    const seed = unitHoldingLowInterval();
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
    const seed = unitHoldingLowInterval();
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

  // Dropped once, refused once, kept after: attempt 1 stops, attempt 2 converges. This is the
  // transition a per-attempt count cannot survive — attempt 2 takes nothing back, because the
  // plan already holds what attempt 1 took.
  it("still reports what an earlier attempt took back once a retry succeeds", SLOW, async () => {
    await retryAfterStop((n, attempt) => (attempt > 1 ? "keep" : n === 1 ? "drop" : "refuse"));
    await vi.waitFor(() => expect(statusText().endsWith(BOUNDED_ONE)).toBe(true));
    expect(countFor(statusText().replace(BOUNDED_ONE, ""), t().status.written)).toBeGreaterThan(0);
    expect(shownInterval()).toBe(interval(MIN));
  });

  // …and once it stops again. The second stop reports its own outcome; the count is the
  // operation's, not that attempt's.
  it("still reports it when the retry stops as well", SLOW, async () => {
    await retryAfterStop((n) => (n === 1 ? "drop" : "refuse"));
    await vi.waitFor(() => expect(statusText().endsWith(BOUNDED_ONE)).toBe(true));
    expect(statusText().startsWith(countedHead(t().status.writeStopped(0, 0)))).toBe(true);
    expect(shownInterval()).toBe(interval(MIN));
  });

  // A cancel inside the retry's CONVERGE — after it has sent something, so the loop is past
  // its seed — which the converge answers with its own line rather than throwing.
  it("still reports it when the retry is cancelled inside its converge", SLOW, async () => {
    await retryAfterStop(
      (n, attempt) => (attempt > 1 ? "keep" : n === 1 ? "drop" : "refuse"),
      (attempt, wroteThisAttempt) => {
        if (attempt > 1 && wroteThisAttempt) $("btn-write").click();
      },
    );
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled + BOUNDED_ONE));
    expect(shownInterval()).toBe(interval(MIN));
  });

  // A cancel in a RETRY that throws out of the attempt — its diff, before anything is sent —
  // which the retry loop answers rather than leaving to the neutral handler.
  it("reports what an earlier attempt took back when a retry is cancelled", SLOW, async () => {
    await retryAfterStop(
      (n, attempt) => (attempt > 1 ? "keep" : n === 1 ? "drop" : "refuse"),
      (attempt, wroteThisAttempt) => {
        if (attempt > 1 && !wroteThisAttempt) $("btn-write").click();
      },
    );
    await vi.waitFor(() => expect(statusText()).toBe(t().status.canceled + BOUNDED_ONE));
    expect(shownInterval()).toBe(interval(MIN));
  });

  it("takes what earlier rounds confirmed when a later round's send is REFUSED", SLOW, async () => {
    // `broker-rejected` is the shell's own message for an answer that DECLINED the write: it
    // reached the broker and was turned down, so nothing moved — not this address, which round
    // 1 sent and read back, and not the values a head of this kind resets. And there is no
    // later write that would offer it again.
    await writeStoppedBySelector("broker-rejected");
    expect(shownInterval()).toBe(interval(MIN));
    expect(statusText()).toContain(t().status.paramsBounded(1));
  });

  it("takes nothing when the answer to a later round's send never came", SLOW, async () => {
    // The same arrangement, failing the way a lost link fails. `vd.rs` SENDS before it waits,
    // so the selector may have landed and reset this address on its way out; the plan may take
    // nothing from a write it cannot vouch for.
    await writeStoppedBySelector("device-lost");
    expect(shownInterval()).toBe(interval(BELOW));
    // The line the write ended on, named before the negative below reads it: a `not` alone is
    // satisfied by any other line, this one included, and by no line at all.
    expect(statusText().startsWith(countedHead(t().status.writeStopped(0, 0)))).toBe(true);
    expect(statusText()).not.toContain(t().status.paramsBounded(1));
  });

  it("takes nothing from a write the device did not keep", SLOW, async () => {
    // The one address under test accepts the write and does not hold it. The converge cannot
    // close on it, the write reports a residual, and the unit's value for that address is then
    // not what was sent — which is the whole reason nothing may be taken from it.
    const shell = await bootDevice(SAVES, true, unitHoldingLowInterval(), (a) => a.paramId === OSC_INTERVAL);
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));

    const sets = deviceWrites(shell);
    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    // The positive control. Without it the case passes on a write that never happened — with
    // `total === 0` forced, it goes green in a tenth of the time and asserts nothing.
    expect(deviceWrites(shell)).toBeGreaterThan(sets);
    expect(shownInterval()).toBe(interval(BELOW));
    // The line the write ended on, named rather than denied: a `not` alone is satisfied by any
    // other line and by no line at all. One residual — the single address this case makes the
    // unit decline to keep — and naming the whole line is also what says no bounded note rode
    // along on it, so there is nothing left for a `not` to add.
    expect(statusText()).toBe(t().status.writeResidual(1));
  });

  // Two nodes and two keys on one of them. Every flow case above carries exactly one problem,
  // so neither the per-node loop nor the count is pinned by them: adopting one node and
  // leaving the other stranded, or reporting 1 where 3 were taken, both pass. The other node is
  // MIX 1, on Flex12GEQ, whose GEQ Link the unit holds at a value its list does not offer and its
  // L side's Limit likewise — values the read still takes as the unit holds them, where an output
  // EQ value off its range leaves the bus unread.
  it("takes every confirmed value, across keys and across channels", SLOW, async () => {
    const model = getModel("URX44V");
    const onGeq = defaultPlan("URX44V");
    onGeq.nodeParams["bus.mix1"] = { ...onGeq.nodeParams["bus.mix1"], eqType: EQ_TYPE_GEQ };
    const origins = planToCommandOrigins(model, onGeq);
    const addrsOf = (path: string): string[] =>
      planToCommands(model, onGeq)
        .filter((c) => origins.get(cmdAddr(c)) === nodeParamContestPath("bus.mix1", path))
        .map((c) => `${c.paramId}/${c.x}/${c.y}`);
    const seed = unitHoldingLowInterval();
    const LINK_OFF_LIST = GEQ_LINK_OPTIONS.length;
    const LIMIT_OFF_LIST = GEQ_LIMIT_OPTIONS.length;
    for (const at of addrsOf("eqType")) seed[at] = EQ_TYPE_GEQ;
    for (const at of addrsOf("geq.link")) seed[at] = LINK_OFF_LIST;
    for (const at of addrsOf("geq.sides.0.limit")) seed[at] = LIMIT_OFF_LIST;
    expect(
      addrsOf("eqType").length * addrsOf("geq.link").length * addrsOf("geq.sides.0.limit").length,
      "the premise",
    ).toBeGreaterThan(0);
    const shell = await bootDevice(SAVES, true, seed);
    const saved = async (): Promise<{ link: unknown; limit: unknown }> => {
      const before = shell.count("write_text_file");
      $("btn-save").click();
      await vi.waitFor(() => expect(shell.count("write_text_file")).toBe(before + 1), { timeout: 10_000 });
      const doc = JSON.parse(
        String((shell.args[shell.invokes.lastIndexOf("write_text_file")] as { contents: string }).contents),
      );
      const geq = doc.nodeParams["bus.mix1"].geq;
      return { link: geq.link, limit: geq.sides[0].limit };
    };
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");
    expect(shownInterval()).toBe(interval(BELOW));
    expect(await saved(), "the premise: both read verbatim").toEqual({ link: LINK_OFF_LIST, limit: LIMIT_OFF_LIST });

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    expect(statusText()).toContain(t().status.paramsBounded(3));
    expect(shownInterval()).toBe(interval(MIN));
    // …and the OTHER node's two keys, which a loop over one node would have left where they were.
    expect(await saved()).toEqual({ link: geqLinkFactory("bus.mix1"), limit: GEQ_LIMIT_15 });
  });

  // The adoption lands in the history BASELINE rather than as an entry, so an undo taken after
  // it spends the operator's own edit and leaves the adopted value standing. Nothing pinned
  // that: skipping the absorb entirely left all four cases above green.
  it("survives an undo, which spends the operator's edit instead", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval());
    $("btn-fetch").click();
    await invoked(shell, "vd_disconnect");

    // An ordinary app edit first, so the undo has something of the operator's to spend.
    const level = (): string => oscSlider(t().inspector.oscLevel).value;
    const before = level();
    const slider = oscSlider(t().inspector.oscLevel);
    // To an END of its own range rather than by a fixed step, whatever the seed left it at:
    // a step from a value already AT an end is clamped back to where it was — an edit that
    // never happened, which the undo below then has nothing to spend.
    slideTo(slider, slider.value === slider.max ? slider.min : slider.max);
    expect(level()).not.toBe(before);

    $("btn-write").click();
    await invoked(shell, "vd_disconnect", 2);
    expect(shownInterval()).toBe(interval(MIN));

    // The chord goes to the focused range input otherwise (ui/history.ts routes it there).
    (document.activeElement as HTMLElement | null)?.blur();
    shell.emit(EDIT_MENU_EVENT, EDIT_UNDO_ID);
    await vi.waitFor(() => expect(level()).toBe(before), { timeout: 10_000 });
    // …and the adopted value is still there: the undo did not hand the unwritable raw back.
    expect(shownInterval()).toBe(interval(MIN));
  });

  it("takes it from a live flush that carried the address", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval());
    $("btn-live").click();
    await vi.waitFor(() => expect(shell.count("vd_params_subscribe")).toBe(1), { timeout: 20_000 });
    // A session on its own sends nothing, and NOT because the snapshot carries the unwritable
    // raw: `capture` fills it from `planToCommands`, so it holds the NORMALISED value while the
    // unit holds the raw. Nothing is sent because plan-normalised equals snapshot-normalised.
    // What sends the plan's own copy of this address is the undo of an edit to it: the Interval
    // moved to a value the app can write and sent, then the undo puts the raw it read back, and
    // that flush carries it.
    expect(shownInterval()).toBe(interval(BELOW));
    slideTo(oscSlider(t().inspector.oscInterval), String(MAX));
    await vi.waitFor(() => expect(shownInterval()).toBe(interval(MAX)), { timeout: 10_000 });
    await quiet(shell);
    undoEdit(shell);

    await vi.waitFor(() => expect(shownInterval()).toBe(interval(MIN)), { timeout: 20_000 });
    // …and the operator is told, on the line that reports the read which took the value back.
    expect(statusText()).toContain(t().status.paramsBounded(1));
  });

  // The reproduction the first version of this failed. An edit somewhere else flushes, the
  // flush succeeds, and this address is not in it — the snapshot holds the normalised value the
  // emit produces, so there is no diff to send. Keyed on the run's success rather than on the
  // addresses it carried, the plan took a value nothing had written.
  it("takes nothing from a live flush that did not carry the address", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval());
    $("btn-live").click();
    await vi.waitFor(() => expect(shell.count("vd_params_subscribe")).toBe(1), { timeout: 20_000 });
    expect(shownInterval()).toBe(interval(BELOW));

    // An unrelated control on an unrelated node, driven the way the operator drives it.
    const sets = deviceWrites(shell);
    pressNode("bus.stereo");
    const fader = paramRow(t().inspector.level).querySelector<HTMLInputElement>("input[type=range]")!;
    fader.value = String(Number(fader.value) - 3);
    fader.dispatchEvent(new Event("input", { bubbles: true }));
    fader.dispatchEvent(new Event("change", { bubbles: true }));

    // The flush happened — without this the case would pass on nothing having been sent at all.
    await vi.waitFor(() => expect(deviceWrites(shell)).toBeGreaterThan(sets), { timeout: 20_000 });
    // Read once the flush has finished, not after a fixed wait a slower flush outlasts.
    await quiet(shell);
    expect(shownInterval()).toBe(interval(BELOW));
  });

  // A session that ENDS on a failed converge after that converge confirmed the address. The
  // count is held for the line the flush writes once it has sent, and that line never comes;
  // the next session's first flush must not print it as its own.
  it("leaves a failed session's taken-back count behind with that session", SLOW, async () => {
    // The undo of an Interval edit and CH 1's No Effect go out in one flush. Once armed, CH 1's
    // insert-FX selector is accepted and not kept twice — by the flush's head write and by the
    // converge's first round — and refused on the third, which is the converge's second round.
    // The Interval the flush sends is accepted and not kept, so the converge's first round sends
    // it again — a converge confirms only what it sends itself — and the unit keeps that one: the
    // second round's re-read confirms it, then the loop fails.
    let selectorWrites = 0;
    let intervalWrites = 0;
    let armed = false;
    const base = deviceCommands({ "plugin:dialog|message": "Ok" }, unitWithCompanders());
    const set = base.vd_set as (a: Record<string, unknown>) => void;
    const shell = (await bootApp({
      tauri: {
        ...base,
        vd_set: (a: Record<string, unknown>) => {
          if (!armed) return set(a);
          if (a.paramId === OSC_INTERVAL && ++intervalWrites === 1) return null;
          if (a.paramId !== PARAMS.INSERT_FX.id) return set(a);
          if (++selectorWrites > 2) throw new Error(`broker-rejected: ${a.paramId}:${a.x}:${a.y}`);
          return null;
        },
      },
    }))!;
    $("btn-live").click();
    await vi.waitFor(() => expect(shell.count("vd_params_subscribe")).toBe(1), { timeout: 20_000 });
    expect(shownInterval()).toBe(interval(BELOW));
    slideTo(oscSlider(t().inspector.oscInterval), String(MAX));
    await quiet(shell);
    armed = true;
    undoEdit(shell);
    clearEffects("ch1");
    // The session ended on the refusal, and the converge had taken the value back first.
    await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("false"), { timeout: 20_000 });
    expect(selectorWrites).toBe(3);
    expect(intervalWrites, "the flush's write and the converge's").toBe(2);
    await vi.waitFor(() => expect(errors(shell).length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(shownInterval()).toBe(interval(MIN));

    // The next session, and an unrelated edit in it.
    await vi.waitFor(() => expect($<HTMLSelectElement>("rate-picker").disabled).toBe(false), { timeout: 20_000 });
    $("btn-live").click();
    await vi.waitFor(() => expect(live().getAttribute("aria-checked")).toBe("true"), { timeout: 20_000 });
    const sets = deviceWrites(shell);
    pressNode("bus.stereo");
    const fader = paramRow(t().inspector.level).querySelector<HTMLInputElement>("input[type=range]")!;
    fader.value = String(Number(fader.value) - 3);
    fader.dispatchEvent(new Event("input", { bubbles: true }));
    fader.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(deviceWrites(shell)).toBeGreaterThan(sets), { timeout: 20_000 });
    // The line that flush wrote is its own count, led by nothing it took back.
    await vi.waitFor(() => expect(syncCountFor(statusText(), t().status.liveSynced)).toBeGreaterThan(0), {
      timeout: 20_000,
    });
    expect(statusText()).not.toContain(t().status.paramsBounded(1));
  });

  // …and the same, with a flush whose converge DID confirm a set — just not this address. The
  // case above cannot separate "the set does not carry it" from "there is no set", because a
  // plain fader flush runs no converge and the set is empty. An effect-type change on the OTHER
  // channel converges, and its rounds write this address too, since the unit answers it with a
  // raw the plan's write differs from; the unit does not keep that write, so the set the converge
  // confirms is the other channel's alone.
  it("takes nothing from a flush whose confirmed addresses are another channel's", SLOW, async () => {
    const shell = await bootDevice({}, true, unitHoldingLowInterval(), (a) => a.paramId === OSC_INTERVAL);
    $("btn-live").click();
    await vi.waitFor(() => expect(shell.count("vd_params_subscribe")).toBe(1), { timeout: 20_000 });
    expect(shownInterval()).toBe(interval(BELOW));

    const sets = deviceWrites(shell);
    pressNode("bus.fx1");
    const sel = paramRow(t().inspector.fxEffect.effectType).querySelector("select")!;
    sel.value = "1";
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => expect(deviceWrites(shell)).toBeGreaterThan(sets), { timeout: 20_000 });
    // Read once the flush and its converge have finished: the type's array waits behind the
    // type's announcement, so a fixed wait can end before the converge does.
    await quiet(shell);
    expect(
      deviceWriteLog(shell).some((w) => w.paramId === OSC_INTERVAL),
      "the premise: the converge wrote this address, and the unit did not keep it",
    ).toBe(true);
    expect(shownInterval()).toBe(interval(BELOW));
  });
});

// The unit's own knob sets the HPF frequency on sixty stops from 20 to 600 Hz, and the control
// link takes a write only inside 40 … 120 Hz. A stop outside that window is a value the unit
// holds and the app cannot write — a different kind from the ones above, since it is a value
// the unit's panel does offer: the plan keeps it as read, and the write leaves it out.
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
