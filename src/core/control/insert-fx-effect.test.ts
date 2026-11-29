// Insert-FX effect emission + round-trip. Verifies the selector binds the engine
// and the engine parameter array is written/read at the calibrated slots, and
// that emit∘readback is a fixed point for the effect params (the device twin of
// the live double-write check). Slots/encodings: control/insert-fx-effect.ts.

import { describe, expect, it, vi } from "vitest";
import { getModel } from "../../models";
import { deserialize, emptyPlan, serialize } from "../plan";
import type { Plan } from "../plan";

// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn() }));
import { vdGet } from "../platform";
import { INSERT_FX_NONE } from "./params";
import { applyDeviceState } from "./readback";
import { planToCommands } from "./translate";
import type { VdCommand } from "./translate";
import {
  ENGINE_COMPANDER_INPUT,
  ENGINE_GUITAR,
  ENGINE_OUTPUT,
  ENGINE_PITCH,
  MBC_BANDS,
  MBC_BAND_PARAM,
  MBC_GLOBAL,
  MBC_ONE_KNOB,
  MBC_RELEASE_MS,
  MBC_XOVER_LM_RANGE,
  MBC_XOVER_MH_RANGE,
  insertFxDefaults,
  insertFxEngine,
  insertFxFamilyOf,
  insertFxLockedSlots,
  insertFxParamKey,
  insertFxParams,
  mbcDeviceDriven,
  mbcOneKnobSwitch,
  MBC_ONE_KNOB_FIXED,
  mergeReadInsertFxParams,
  PITCH_SCALE_CHROMATIC,
  PITCH_SCALE_SLOT,
  PITCH_NOTE_SLOTS,
  PITCH_MIDI_ENABLE_SLOT,
  PITCH_MIDI_REALTIME_SLOT,
  insertFxWritableSlots,
  pitchDeviceDriven,
  mbcOutGainLabel,
  mbcXoverHz,
  mbcXoverLabel,
  midiNoteName,
  qualifyInsertFxParams,
  seedInsertFxParams,
  type InsertFxFamily,
} from "./insert-fx-effect";
import { INSERT_FX_OPTIONS, OUTPUT_INSERT_FX_OPTIONS } from "./params";

const model = getModel("URX44V");

// First mono input channel that exposes the input insert FX (param 135).
const monoInput = model.nodes.find((n) => n.id === "ch1")?.id ?? model.nodes.find((n) => n.kind === "channel")!.id;

function engineWrites(cmds: VdCommand[], engine: number): Map<number, number> {
  const m = new Map<number, number>();
  for (const c of cmds) if (c.paramId === engine) m.set(c.y, c.vdValue);
  return m;
}

describe("insert-fx encodings (live calibration anchors)", () => {
  it("MBC crossover = exact R40 table (raw 0 = 15 Hz, raw 6 = 21.2 Hz)", () => {
    expect(mbcXoverHz(0)).toBeCloseTo(15, 5);
    expect(mbcXoverHz(6)).toBeCloseTo(21.2, 5);
    expect(Math.round(mbcXoverHz(37))).toBe(125); // device shows 125, not the 127 a pure formula gives
  });
  it("MBC crossover label switches Hz integer / Hz decimal / kHz", () => {
    expect(mbcXoverLabel(0)).toBe("15 Hz");
    expect(mbcXoverLabel(6)).toBe("21.2 Hz");
    expect(mbcXoverLabel(37)).toBe("125 Hz");
    expect(mbcXoverLabel(95)).toBe("3.55 kHz");
  });
  // The label prints an integer grade as an integer, so it is the reader that a float error in
  // the table surfaces in. The module used to build the grades from its own 1.0-based mantissa,
  // which multiplies up to 112.00000000000001 where the grade is 112 — and TWO raws of the
  // crossover's windows landed on such a product, reading "112.0 Hz" and "224.0 Hz" for
  // frequencies the unit shows as integers. Sharing one grade table removed that arithmetic.
  //
  // The two are named, and then the sweep is what holds the class: a row for a raw that was
  // already exact pins the label but says nothing about this fix, and listing more of them
  // than there were is how a case comes to look like a guard it is not.
  it("prints an integer grade as an integer, at every raw of both windows", () => {
    for (const [raw, label] of [
      [35, "112 Hz"],
      [47, "224 Hz"],
    ] as const) {
      expect(mbcXoverLabel(raw), `raw ${raw}`).toBe(label);
    }
    // …and every raw of both crossover windows prints without a spurious decimal.
    const withDecimal = [];
    for (let raw = MBC_XOVER_LM_RANGE.min; raw <= MBC_XOVER_MH_RANGE.max; raw++) {
      const hz = mbcXoverHz(raw);
      if (hz < 1000 && Number.isInteger(Math.round(hz * 10) / 10) && !Number.isInteger(hz)) withDecimal.push(raw);
    }
    expect(withDecimal).toEqual([]);
  });
  it("MBC crossover valid ranges hit the device endpoints", () => {
    expect(mbcXoverLabel(MBC_XOVER_LM_RANGE.min)).toBe("21.2 Hz");
    expect(mbcXoverLabel(MBC_XOVER_LM_RANGE.max)).toBe("4.00 kHz");
    expect(mbcXoverLabel(MBC_XOVER_MH_RANGE.min)).toBe("42.5 Hz");
    expect(mbcXoverLabel(MBC_XOVER_MH_RANGE.max)).toBe("8.00 kHz");
  });
  it("MBC band Gain prints what the unit prints (3 dB steps to raw 13, then raw − 37)", () => {
    const g = MBC_BAND_PARAM.gain.format;
    // The unit's own Gain readout for each raw: every raw of the 3 dB region, the corner at
    // raw 13 where the two laws meet, and the 1 dB region up to the top of the range.
    const lcd: Array<[number, string]> = [
      [0, "-∞"],
      [1, "-60"],
      [2, "-57"],
      [3, "-54"],
      [4, "-51"],
      [5, "-48"],
      [6, "-45"],
      [7, "-42"],
      [8, "-39"],
      [9, "-36"],
      [10, "-33"],
      [11, "-30"],
      [12, "-27"],
      [13, "-24"],
      [14, "-23"],
      [15, "-22"],
      [16, "-21"],
      [17, "-20"],
      [18, "-19"],
      [19, "-18"],
      [20, "-17"],
      [39, "2"],
      [47, "10"],
      [55, "18"],
    ];
    for (const [raw, shown] of lcd) expect(g(raw), `raw ${raw}`).toBe(`${shown} dB`);
  });
  it("MBC band Threshold = raw − 127 (raw 73..121 → -54..-6 dB)", () => {
    const th = MBC_BAND_PARAM.threshold.format;
    expect(th(73)).toBe("-54 dB");
    expect(th(107)).toBe("-20 dB");
    expect(th(121)).toBe("-6 dB");
  });
  it("MBC band Attack / Ratio are index tables", () => {
    expect(MBC_BAND_PARAM.attack.format(0)).toBe("1 ms");
    expect(MBC_BAND_PARAM.attack.format(MBC_BAND_PARAM.attack.rawMax)).toBe("200 ms");
    expect(MBC_BAND_PARAM.ratio.format(0)).toBe("1.0:1");
    expect(MBC_BAND_PARAM.ratio.format(MBC_BAND_PARAM.ratio.rawMax)).toBe("20.0:1");
  });
  it("MBC Out Gain = raw − 64 dB", () => {
    expect(mbcOutGainLabel(64)).toBe("0 dB");
    expect(mbcOutGainLabel(68)).toBe("4 dB");
    expect(mbcOutGainLabel(52)).toBe("-12 dB");
  });
  it("MBC Release table endpoints", () => {
    expect(MBC_RELEASE_MS[0]).toBe(10);
    expect(MBC_RELEASE_MS[MBC_RELEASE_MS.length - 1]).toBe(3000);
  });
  it("Guitar Amp Output prints what the unit prints (raw 0 = -∞, otherwise 40·log10(raw/127))", () => {
    const out = insertFxParams("guitar-clean").find((d) => d.slot === 14)!.format!;
    // The unit's own Output readout for each raw. Raws 1 / 7 / 26 / 51 / 75 sit within a few
    // thousandths of a dB of a rounding boundary, so a near-miss law prints a different last digit.
    const lcd: Array<[number, string]> = [
      [0, "-∞"],
      [1, "-84.2"],
      [4, "-60.1"],
      [7, "-50.3"],
      [8, "-48.0"],
      [20, "-32.1"],
      [26, "-27.6"],
      [40, "-20.1"],
      [42, "-19.2"],
      [43, "-18.8"],
      [47, "-17.3"],
      [51, "-15.8"],
      [64, "-11.9"],
      [75, "-9.1"],
      [82, "-7.6"],
      [96, "-4.9"],
      [109, "-2.7"],
      [126, "-0.1"],
      [127, "0.0"],
    ];
    for (const [raw, shown] of lcd) expect(out(raw), `raw ${raw}`).toBe(`${shown} dB`);
  });
  // The unit prints the Compander threshold in whole dB, cutting a finer value toward zero,
  // keeps the tenths a value holds, and its encoder moves it 1 dB at a time — so the readout
  // says what the unit says, the value is held to a tenth, and a turn is a whole dB.
  it("Compander Threshold reads whole dB toward zero, holds tenths and turns 1 dB", () => {
    const th = insertFxParams("compander", 1793).find((d) => d.slot === 6)!;
    for (const [raw, label] of [
      [-5400, "-54 dB"],
      [-2340, "-23 dB"],
      [-2350, "-23 dB"],
      [-2360, "-23 dB"],
      [-2250, "-22 dB"],
      [0, "0 dB"],
    ] as const) {
      expect(th.format!(raw), `raw ${raw}`).toBe(label);
    }
    expect(th.rawStep).toBe(10);
    expect(th.rawTurnStep).toBe(100);
  });
  it("Compander Release reads three significant figures, to no finer than 0.1 ms", () => {
    const rel = insertFxParams("compander", 1794).find((d) => d.slot === 9)!.format!;
    for (const [raw, label] of [
      [50, "5.0 ms"],
      [654, "65.4 ms"],
      [9990, "999 ms"],
      [12340, "1.23 s"],
      [423000, "42.3 s"],
    ] as const) {
      expect(rel(raw), `raw ${raw}`).toBe(label);
    }
  });
  // The unit's knob walks 160 fixed stops from 5.0 ms to 42.3 s, and both types' factory
  // values are stops. The slider stands on that table, so every stop has to be a value the
  // plan's 1 ms grid holds and the table's ends have to be the slider's.
  it.each([
    [1793, 2290],
    [1794, 1650],
  ])("Compander Release (%i) turns through the unit's 160 knob stops", (type, def) => {
    const d = insertFxParams("compander", type).find((p) => p.slot === 9)!;
    const stops = d.rawStops!;
    expect(stops).toHaveLength(160);
    expect(stops.every((s, i) => i === 0 || s > stops[i - 1]!)).toBe(true);
    expect([stops[0], stops[stops.length - 1]]).toEqual([d.rawMin, d.rawMax]);
    expect(stops.filter((s) => s % d.rawStep! !== 0)).toEqual([]);
    expect(d.def).toBe(def);
    expect(stops).toContain(def);
    // The run the unit's knob takes one click at a time: 5.33 ms apart for 32 stops, then
    // twice as far apart every 16, each run's mean within a unit of its last figure.
    const mean = (a: number, b: number): number => (stops[b]! - stops[a]!) / (b - a);
    expect(mean(0, 32)).toBeCloseTo(160 / 3, -1);
    for (let k = 0, a = 32; a < 159; k++, a += 16) {
      const b = Math.min(a + 16, 159);
      expect(Math.abs(mean(a, b) / ((160 / 3) * 2 ** (k + 1)) - 1), `stops ${a}-${b}`).toBeLessThan(0.01);
    }
  });
  it("Pitch Fix Coarse / Fine / Formant print the bare number, with no sign on a positive one", () => {
    const row = (slot: number) => insertFxParams("pitch").find((d) => d.slot === slot)!.format!;
    expect(row(6)(12)).toBe("12");
    expect(row(6)(-12)).toBe("-12");
    expect(row(7)(50)).toBe("50");
    expect(row(7)(-50)).toBe("-50");
    expect(row(8)(126)).toBe("62");
    expect(row(8)(2)).toBe("-62");
  });
  it("MIDI note name uses Yamaha numbering (C-2 = 0, C3 = 60)", () => {
    expect(midiNoteName(0)).toBe("C-2");
    expect(midiNoteName(60)).toBe("C3");
    expect(midiNoteName(69)).toBe("A3");
    expect(midiNoteName(127)).toBe("G8");
  });
});

describe("insert-fx family / engine / slot mapping", () => {
  it("maps each selector enum to its family (unknown → null)", () => {
    expect(insertFxFamilyOf(256)).toBe("guitar-clean");
    expect(insertFxFamilyOf(259)).toBe("guitar-drive");
    expect(insertFxFamilyOf(512)).toBe("pitch");
    expect(insertFxFamilyOf(1792)).toBe("mbc");
    expect(insertFxFamilyOf(1793)).toBe("compander");
    expect(insertFxFamilyOf(1794)).toBe("compander");
    expect(insertFxFamilyOf(999)).toBeNull();
  });
  it("compander binds 689 on input, 693 on output; others are fixed", () => {
    expect(insertFxEngine("compander", false)).toBe(ENGINE_COMPANDER_INPUT);
    expect(insertFxEngine("compander", true)).toBe(ENGINE_OUTPUT);
    expect(insertFxEngine("guitar-clean", false)).toBe(ENGINE_GUITAR);
    expect(insertFxEngine("pitch", false)).toBe(ENGINE_PITCH);
    expect(insertFxEngine("mbc", true)).toBe(ENGINE_OUTPUT);
  });
  it("writes the MIDI bits BEFORE the mask its transition clears", () => {
    const w = insertFxWritableSlots("pitch");
    const slots = w.map((s) => s.slot);
    expect(slots).toContain(PITCH_MIDI_ENABLE_SLOT);
    expect(slots).toContain(PITCH_MIDI_REALTIME_SLOT);
    expect(slots).toContain(PITCH_SCALE_SLOT);
    for (const n of PITCH_NOTE_SLOTS) expect(slots).toContain(n);
    // Turning the mode on clears the mask and takes the Scale to Custom, so a flush that
    // turns it on has to do that BEFORE it would write either — the other order writes the
    // mask and then erases it in the same flush.
    const at = (slot: number): number => slots.indexOf(slot);
    expect(at(PITCH_MIDI_ENABLE_SLOT)).toBeLessThan(at(PITCH_SCALE_SLOT));
    expect(at(PITCH_MIDI_REALTIME_SLOT)).toBeLessThan(at(PITCH_SCALE_SLOT));
    for (const n of PITCH_NOTE_SLOTS) expect(at(PITCH_MIDI_ENABLE_SLOT)).toBeLessThan(at(n));
    // The three mirrored values keep their twin.
    expect(w.filter((s) => s.mirror !== undefined).length).toBe(3);
  });

  it("stops writing the mask while MIDI Control is on, and keeps writing the Scale", () => {
    // In Setting and Real Time the notes come from a port of the unit's own, so re-sending the
    // plan's copy would put the pre-change mask straight back. The Scale stays the operator's:
    // the unit's own list offers it in both modes.
    const on = pitchDeviceDriven({ [insertFxParamKey("pitch", PITCH_MIDI_ENABLE_SLOT)]: 1 });
    expect(on.has(PITCH_SCALE_SLOT)).toBe(false);
    for (const n of PITCH_NOTE_SLOTS) expect(on.has(n)).toBe(true);
    // …and nothing else: Coarse and the rest stay the operator's in every mode.
    expect(on.size).toBe(PITCH_NOTE_SLOTS.length);
    // The positive control: with the mode off the same call claims nothing.
    expect(pitchDeviceDriven({}).size).toBe(0);
    // …and it reads the bare slot a readback writes, as well as the qualified key.
    expect(pitchDeviceDriven({ [String(PITCH_MIDI_ENABLE_SLOT)]: 1 }).size).toBeGreaterThan(0);
  });

  // The mode is asked of the raw the write sends at its enable bit, as the multi-band
  // compressor's switch is: `true` sent nothing there and still took the mask out of the
  // write.
  it.each([[true], [false], [-1], [0.4], [0.5], [1], [2], ["1"]])(
    "reads a MIDI Control enable holding %j the way the write sends it",
    (v) => {
      const plan = emptyPlan("URX44V");
      const params = { [insertFxParamKey("pitch", PITCH_MIDI_ENABLE_SLOT)]: v as number };
      plan.nodeParams[monoInput] = { insertFx: 512, insertFxParams: params };
      const sent = engineWrites(planToCommands(model, plan), ENGINE_PITCH).get(PITCH_MIDI_ENABLE_SLOT);
      expect(pitchDeviceDriven(params).size > 0).toBe(sent === 1);
    },
  );
});

describe("the multi-band compressor's Band Bypass", () => {
  it("is one per band, the fifth slot of each band's own block", () => {
    // The blocks run at a stride of five, so a bypass sits behind its band's four sliders
    // rather than beside the effect's global values.
    expect(MBC_BANDS.map((b) => b.bypass)).toEqual([12, 17, 22]);
    for (const b of MBC_BANDS) expect(b.bypass, b.band).toBe(b.gain + 1);
    // …and none of them is one of the effect's globals, which is a different emit path.
    for (const b of MBC_BANDS) expect(Object.values(MBC_GLOBAL), b.band).not.toContain(b.bypass);
  });

  it("is a writable toggle carried on its band", () => {
    for (const b of MBC_BANDS) {
      const d = insertFxParams("mbc").find((p) => p.slot === b.bypass)!;
      expect(d, b.band).toMatchObject({ label: "bypass", control: "toggle", band: b.band, def: 0 });
      expect(
        insertFxWritableSlots("mbc").some((s) => s.slot === b.bypass),
        b.band,
      ).toBe(true);
    }
  });

  it("belongs to the 1-knob while it is on", () => {
    // The knob holds all three while it is on, as it holds every other band value and the
    // Out Gain.
    const on = mbcDeviceDriven({ [insertFxParamKey("mbc", MBC_ONE_KNOB.on.slot)]: 1 });
    for (const b of MBC_BANDS) expect(on.has(b.bypass), b.band).toBe(true);
    expect(on.has(MBC_GLOBAL.outGain)).toBe(true);
    // The positive control: with the knob off the same call claims nothing.
    expect(mbcDeviceDriven({}).size).toBe(0);
  });
});

describe("the guitar amps' shared rows", () => {
  const labelOf = (family: Parameters<typeof insertFxParams>[0], slot: number): string =>
    insertFxParams(family).find((d) => d.slot === slot)!.label;

  it("names slot 7 Volume on Clean and Gain on the other three", () => {
    // The unit prints Volume there on Clean alone; the slot, its encoding and its range
    // are one thing across all four, so only the label differs.
    expect(labelOf("guitar-clean", 7)).toBe("volume");
    for (const f of ["guitar-crunch", "guitar-lead", "guitar-drive"] as const) {
      expect(labelOf(f, 7)).toBe("gain");
    }
  });

  it("keeps the read order the emit path walks", () => {
    // Substituting the label must not move the row: the writable-slot enumeration and the
    // Inspector both walk this list in order.
    const slots = (f: Parameters<typeof insertFxParams>[0]): number[] => insertFxParams(f).map((d) => d.slot);
    expect(slots("guitar-clean").slice(0, 9)).toEqual(slots("guitar-crunch").slice(0, 9));
  });
});

describe("insert-fx effect emission", () => {
  it("compander: selector + engine 689 array at calibrated slots", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[monoInput] = {
      insertFx: 1793,
      insertFxParams: { "6": -2000, "7": 400, "8": 5000, "9": 3000, "10": -600, "11": 1200 },
    };
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.name === "INSERT_FX" && c.vdValue === 1793)).toBe(true);
    const eng = engineWrites(cmds, ENGINE_COMPANDER_INPUT);
    expect(eng.get(6)).toBe(-2000); // threshold
    expect(eng.get(7)).toBe(400); // ratio
    expect(eng.get(9)).toBe(3000); // release
    expect(eng.get(11)).toBe(1200); // width
  });

  it("pitch: writes coarse and formant at their own slots only, the unit moving the mirrors 9 and 11", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[monoInput] = { insertFx: 512, insertFxParams: { "6": 7, "8": 100 } };
    const cmds = planToCommands(model, plan);
    const eng = engineWrites(cmds, ENGINE_PITCH);
    expect(eng.get(6)).toBe(7);
    expect(eng.has(9)).toBe(false);
    expect(eng.get(8)).toBe(100);
    expect(eng.has(11)).toBe(false);
  });

  it("guitar amp: writes to engine 697", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[monoInput] = { insertFx: 256, insertFxParams: { "11": 80 } }; // treble
    const cmds = planToCommands(model, plan);
    expect(engineWrites(cmds, ENGINE_GUITAR).get(11)).toBe(80);
  });

  it("MBC on STEREO master: writes to output engine 693", () => {
    const plan = emptyPlan("URX44V");
    const stereo = model.nodes.find((n) => n.id === "bus.stereo")?.id ?? model.nodes.find((n) => n.kind === "bus")!.id;
    plan.nodeParams[stereo] = { insertFx: 1792, insertFxParams: { "9": 100 } }; // LOW threshold
    const cmds = planToCommands(model, plan);
    expect(engineWrites(cmds, ENGINE_OUTPUT).get(9)).toBe(100);
  });

  it("compander on an output bus binds engine 693 (not the input 689)", () => {
    const plan = emptyPlan("URX44V");
    const bus = model.nodes.find((n) => n.kind === "bus")!.id;
    plan.nodeParams[bus] = { insertFx: 1793, insertFxParams: { "6": -2500 } };
    const cmds = planToCommands(model, plan);
    expect(engineWrites(cmds, ENGINE_OUTPUT).get(6)).toBe(-2500);
    expect(engineWrites(cmds, ENGINE_COMPANDER_INPUT).has(6)).toBe(false);
  });
});

// The plan keeps ONE engine-slot map per node. Keyed by slot alone it is handed to
// whatever family the selector names next, whose slot is a different parameter under
// a different law: Compander-H Threshold -3000 is MBC's 1-knob switch (a bool), its
// ratio, its band width. INSERT_FX is a converge side effect, so the emit path re-sends
// that until the device agrees — it never reads the device back into the plan.
// The unit fills the engine with the selected type's defaults on the transition into a type and
// not on a same-value write, so the plan holds them: a selection and a load put every writable
// slot of the type in the plan at its default, which is what the screen shows for it.
describe("the defaults a selection and a load give the plan", () => {
  const SELECTORS = [...new Set([...INSERT_FX_OPTIONS, ...OUTPUT_INSERT_FX_OPTIONS].map((o) => o.value))].filter(
    (v) => insertFxFamilyOf(v) !== null,
  );

  it("gives every writable slot of every type a default inside its own range", () => {
    expect(SELECTORS.length, "the premise: the catalogue has effects").toBeGreaterThan(1);
    for (const selector of SELECTORS) {
      const family = insertFxFamilyOf(selector)!;
      const defaults = insertFxDefaults(family, selector);
      for (const s of insertFxWritableSlots(family)) {
        const def = defaults[s.slot];
        expect(Number.isInteger(def), `${selector} slot ${s.slot}`).toBe(true);
        expect(def, `${selector} slot ${s.slot}`).toBeGreaterThanOrEqual(s.rawMin);
        expect(def, `${selector} slot ${s.slot}`).toBeLessThanOrEqual(s.rawMax);
      }
    }
  });

  // The slots no descriptor row carries, at what the unit comes up at.
  it("carries Pitch Fix's MIDI Control off, Scale Chromatic and every note on", () => {
    const defaults = insertFxDefaults("pitch");
    expect([defaults[PITCH_MIDI_ENABLE_SLOT], defaults[PITCH_MIDI_REALTIME_SLOT]]).toEqual([0, 0]);
    expect(defaults[PITCH_SCALE_SLOT]).toBe(PITCH_SCALE_CHROMATIC);
    expect(PITCH_NOTE_SLOTS.map((s) => defaults[s])).toEqual(PITCH_NOTE_SLOTS.map(() => 1));
  });

  it("asks the compander's of the selector", () => {
    const h = insertFxDefaults("compander", 1793);
    const s = insertFxDefaults("compander", 1794);
    expect(h[6]).not.toBe(s[6]);
  });

  it("seeds every slot the map does not hold, under the family's key, and keeps every one it does", () => {
    const params = { "compander:6": -1500, "7": 500, "pitch:16": 3 };
    const { params: next, seeded } = seedInsertFxParams(params, 1794);
    const defaults = insertFxDefaults("compander", 1794);
    const slots = insertFxWritableSlots("compander").map((s) => s.slot);
    expect(seeded.sort()).toEqual(
      slots
        .filter((s) => s !== 6 && s !== 7)
        .map((s) => insertFxParamKey("compander", s))
        .sort(),
    );
    for (const key of seeded) expect(next![key]).toBe(defaults[Number(key.split(":")[1])]);
    expect(next!["compander:6"]).toBe(-1500);
    expect(next!["7"], "a bare slot answers for its slot").toBe(500);
    expect(next!["compander:7"]).toBeUndefined();
    expect(next!["pitch:16"], "another family's value stays where it is").toBe(3);
    expect(params, "the map it was given is not written").toEqual({ "compander:6": -1500, "7": 500, "pitch:16": 3 });
  });

  it("seeds nothing for No Effect, an unknown selector, or a map holding every slot", () => {
    expect(seedInsertFxParams(undefined, INSERT_FX_NONE)).toEqual({ params: undefined, seeded: [] });
    expect(seedInsertFxParams(undefined, 4242)).toEqual({ params: undefined, seeded: [] });
    const full = seedInsertFxParams(undefined, 1793).params;
    expect(seedInsertFxParams(full, 1793)).toEqual({ params: full, seeded: [] });
  });

  // What the plan then holds is what the write sends: every writable slot goes out.
  it("makes the write send every slot of a selection that carried none", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[monoInput] = { insertFx: 1793, insertFxOn: true };
    expect(engineWrites(planToCommands(model, plan), ENGINE_COMPANDER_INPUT).size, "the premise").toBe(0);
    plan.nodeParams[monoInput]!.insertFxParams = seedInsertFxParams(undefined, 1793).params;
    const writes = engineWrites(planToCommands(model, plan), ENGINE_COMPANDER_INPUT);
    expect([...writes.keys()].sort((a, b) => a - b)).toEqual(
      insertFxWritableSlots("compander")
        .flatMap((s) => (s.mirror === undefined ? [s.slot] : [s.slot, s.mirror]))
        .sort((a, b) => a - b),
    );
  });
});

describe("insert-fx plan storage is qualified by family", () => {
  const stereo = model.nodes.find((n) => n.id === "bus.stereo")?.id ?? model.nodes.find((n) => n.kind === "bus")!.id;

  it("does not emit one family's stored values under the next family's slots", () => {
    const plan = emptyPlan("URX44V");
    // Compander-H on the STEREO master, Threshold -30 dB + Width 6 dB, then the
    // selector moved to Multi-Band Comp with the values left behind.
    plan.nodeParams[stereo] = {
      insertFx: 1793,
      insertFxParams: { [insertFxParamKey("compander", 6)]: -3000, [insertFxParamKey("compander", 11)]: 600 },
    };
    expect(engineWrites(planToCommands(model, plan), ENGINE_OUTPUT).get(6)).toBe(-3000);
    plan.nodeParams[stereo] = { ...plan.nodeParams[stereo], insertFx: 1792 };
    const mbc = engineWrites(planToCommands(model, plan), ENGINE_OUTPUT);
    expect(mbc.has(6)).toBe(false); // MBC 1-knob switch, not a compander threshold
    expect(mbc.has(11)).toBe(false); // MBC LOW band gain, not a compander width
    // Selecting the compander again finds its own values where it left them.
    plan.nodeParams[stereo] = { ...plan.nodeParams[stereo], insertFx: 1793 };
    expect(engineWrites(planToCommands(model, plan), ENGINE_OUTPUT).get(6)).toBe(-3000);
  });

  it("reads a bare slot number as the selected family's (the readback shape)", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[monoInput] = { insertFx: 1793, insertFxParams: { "6": -2000 } };
    expect(engineWrites(planToCommands(model, plan), ENGINE_COMPANDER_INPUT).get(6)).toBe(-2000);
  });

  it("qualifies a loaded document's bare slots against the selector it carries", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[stereo] = { insertFx: 1793, insertFxParams: { "6": -3000 } };
    const loaded = deserialize(serialize(plan));
    expect(loaded.nodeParams[stereo]?.insertFxParams).toEqual({ [insertFxParamKey("compander", 6)]: -3000 });
  });

  // A document saved with the selector on No Effect still carries the full engine map
  // of whatever was chosen before it (an older build's selector change kept it), and
  // the next selection reads it — the CONSOLE's INS FX chip restores an effect without
  // going near the map. Nothing can address those raws until a family is named, so the
  // load drops them; what a family already parked under its own key stays.
  it("drops bare slots a No Effect document has nothing to read them as", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams[stereo] = {
      insertFx: INSERT_FX_NONE,
      insertFxParams: { "6": -3000, [insertFxParamKey("compander", 11)]: 600 },
    };
    expect(deserialize(serialize(plan)).nodeParams[stereo]?.insertFxParams).toEqual({
      [insertFxParamKey("compander", 11)]: 600,
    });
    const bareOnly = emptyPlan("URX44V");
    bareOnly.nodeParams[stereo] = { insertFx: INSERT_FX_NONE, insertFxParams: { "6": -3000 } };
    expect(deserialize(serialize(bareOnly)).nodeParams[stereo]?.insertFxParams).toBeUndefined();
  });

  it("keeps the value a family authored over the bare one read back for it", () => {
    const params = qualifyInsertFxParams({ "6": -2000, [insertFxParamKey("compander", 6)]: -3000 }, "compander");
    expect(params).toEqual({ [insertFxParamKey("compander", 6)]: -3000 });
  });
});

/** A plan whose STEREO bus holds the multi-band compressor and the given slot values. */
const mbcPlan = (params: Record<string, number>): Plan => {
  const plan = emptyPlan("URX44V");
  const stereo = model.nodes.find((n) => n.id === "bus.stereo")?.id ?? model.nodes.find((n) => n.kind === "bus")!.id;
  plan.nodeParams[stereo] = { insertFx: 1792, insertFxParams: params };
  return plan;
};

// boundRaw is documented as the last line before an out-of-range raw reaches the
// hardware, and it is a no-op for a slot that states no bounds — an opt-out no
// catalog reader can see. MBC slot 6 is the case that showed it: a bool taking a
// compander's -3000 unchanged.
describe("insert-fx writable slots are all bounded", () => {
  const families: InsertFxFamily[] = [
    "guitar-clean",
    "guitar-crunch",
    "guitar-lead",
    "guitar-drive",
    "pitch",
    "compander",
    "mbc",
  ];
  for (const fam of families) {
    it(`${fam}: every emitted slot states a finite raw range`, () => {
      for (const s of insertFxWritableSlots(fam)) {
        expect.soft(Number.isFinite(s.rawMin), `${fam} slot ${s.slot} rawMin`).toBe(true);
        expect.soft(Number.isFinite(s.rawMax), `${fam} slot ${s.slot} rawMax`).toBe(true);
        expect.soft(s.rawMin, `${fam} slot ${s.slot} rawMin <= rawMax`).toBeLessThanOrEqual(s.rawMax);
      }
    });
  }

  it("bounds an out-of-range raw the plan carries", () => {
    const low = MBC_BANDS[0].threshold;
    const writes = engineWrites(
      planToCommands(model, mbcPlan({ [insertFxParamKey("mbc", low)]: -3000 })),
      ENGINE_OUTPUT,
    );
    expect(writes.get(low)).toBe(MBC_BAND_PARAM.threshold.rawMin);
  });
});

// The knob is an operator control, like the COMP and EQ knobs it is the third of. What the
// app does not write is the set its LEVEL recomputes — re-sending the plan's copy of one of
// those would put the pre-knob number back over what the knob computed — while everything
// the ON transition merely clobbered is emitted as usual, which restores it.
describe("the multi-band compressor's 1-knob", () => {
  const oneKnobSlots = [MBC_GLOBAL.oneKnobOn, MBC_GLOBAL.oneKnobLevel];

  it("is written like every other 1-knob on this device", () => {
    for (const slot of oneKnobSlots) {
      expect.soft(insertFxWritableSlots("mbc").some((s) => s.slot === slot)).toBe(true);
    }
    const writes = engineWrites(
      planToCommands(
        model,
        mbcPlan({
          [insertFxParamKey("mbc", MBC_GLOBAL.oneKnobOn)]: 1,
          [insertFxParamKey("mbc", MBC_GLOBAL.oneKnobLevel)]: 24,
        }),
      ),
      ENGINE_OUTPUT,
    );
    expect(writes.get(MBC_GLOBAL.oneKnobOn)).toBe(1);
    expect(writes.get(MBC_GLOBAL.oneKnobLevel)).toBe(24);
  });

  it("stops emitting Out Gain while the knob is on, with the values it pins", () => {
    // A Level change pins Attack, Release and both crossovers straight back to fixed
    // values whatever was written over them, and the switch sets Out Gain, which the
    // unit's own screen then turns no more: all of them are the unit's while the knob is on.
    const attack = MBC_BANDS[0].attack;
    const off = engineWrites(
      planToCommands(model, mbcPlan({ [insertFxParamKey("mbc", MBC_GLOBAL.outGain)]: 59 })),
      ENGINE_OUTPUT,
    );
    // The positive control: with the knob off the same Out Gain is written.
    expect(off.get(MBC_GLOBAL.outGain)).toBe(59);
    const writes = engineWrites(
      planToCommands(
        model,
        mbcPlan({
          [insertFxParamKey("mbc", MBC_GLOBAL.oneKnobOn)]: 1,
          [insertFxParamKey("mbc", attack)]: 5,
          [insertFxParamKey("mbc", MBC_GLOBAL.release)]: 3,
          [insertFxParamKey("mbc", MBC_GLOBAL.outGain)]: 59,
        }),
      ),
      ENGINE_OUTPUT,
    );
    expect(writes.has(MBC_GLOBAL.outGain)).toBe(false);
    expect(writes.has(attack)).toBe(false);
    expect(writes.has(MBC_GLOBAL.release)).toBe(false);
    expect(writes.has(MBC_GLOBAL.xoverLowMid)).toBe(false);
  });

  it("stops emitting the values the Level recomputes while it reads on", () => {
    const band = MBC_BANDS[0].threshold;
    const off = engineWrites(planToCommands(model, mbcPlan({ [insertFxParamKey("mbc", band)]: 100 })), ENGINE_OUTPUT);
    // The positive control: with the knob off the same plan does emit it, so the assertion
    // below is about the knob and not about a plan that carries nothing.
    expect(off.get(band)).toBe(100);
    const on = engineWrites(
      planToCommands(
        model,
        mbcPlan({ [insertFxParamKey("mbc", band)]: 100, [insertFxParamKey("mbc", MBC_GLOBAL.oneKnobOn)]: 1 }),
      ),
      ENGINE_OUTPUT,
    );
    expect(on.has(band)).toBe(false);
  });

  // Every reader of the switch asks what the WRITE sends there. A value the write sends as 0,
  // or does not send at all (a boolean, a string), drives nothing; one it sends as 1 drives the
  // set. Read for truth instead, `true` and `-1` locked eighteen rows the writer then skipped
  // while the unit never had the knob switched on.
  it.each([[true], [false], [-1], [0.4], [0.5], [1], [2], ["1"]])(
    "reads a switch holding %j the way the write sends it",
    (v) => {
      const params = { [insertFxParamKey("mbc", MBC_GLOBAL.oneKnobOn)]: v as number };
      const sent = engineWrites(planToCommands(model, mbcPlan(params)), ENGINE_OUTPUT).get(MBC_GLOBAL.oneKnobOn);
      const on = sent === 1;
      expect(mbcDeviceDriven(params).size > 0, "the writer's driven set").toBe(on);
      expect(insertFxLockedSlots("mbc", params).has(MBC_BANDS[0].threshold), "the lock").toBe(on);
    },
  );

  it("reads the knob under the bare slot a readback writes, as well as the qualified key", () => {
    const band = MBC_BANDS[0].threshold;
    const on = engineWrites(
      planToCommands(model, mbcPlan({ [insertFxParamKey("mbc", band)]: 100, [String(MBC_GLOBAL.oneKnobOn)]: 1 })),
      ENGINE_OUTPUT,
    );
    expect(on.has(band)).toBe(false);
  });
});

describe("insert-fx effect round-trip (emit∘readback fixed point)", () => {
  it("compander values read back then re-emit identically", async () => {
    const table = new Map<string, number>();
    // selector 135 on the mono input's instance + engine 689 slots.
    table.set("135:0:0", 1793);
    for (const [slot, v] of [
      [6, -1500],
      [7, 600],
      [8, 10000],
      [9, 2000],
      [10, -300],
      [11, 3000],
    ]) {
      table.set(`${ENGINE_COMPANDER_INPUT}:0:${slot}`, v);
    }
    vi.mocked(vdGet).mockImplementation((id, x, y) => {
      const k = `${id}:${x}:${y}`;
      if (table.has(k)) return Promise.resolve(table.get(k)!);
      return Promise.resolve(0);
    });
    const plan = emptyPlan("URX44V");
    await applyDeviceState(model, plan);
    // The mono input that owns selector 135:0:0 should have picked up the params.
    const owner = Object.entries(plan.nodeParams).find(([, p]) => p.insertFx === 1793)?.[0];
    expect(owner).toBeTruthy();
    expect(plan.nodeParams[owner!].insertFxParams?.["6"]).toBe(-1500);
    expect(plan.nodeParams[owner!].insertFxParams?.["11"]).toBe(3000);
    // Re-emit reproduces the same engine writes (fixed point).
    const eng = engineWrites(planToCommands(model, plan), ENGINE_COMPANDER_INPUT);
    expect(eng.get(6)).toBe(-1500);
    expect(eng.get(8)).toBe(10000);
  });

  it("pitch reads primary slots then re-emits the primaries alone", async () => {
    const table = new Map<string, number>();
    table.set("135:0:0", 512); // pitch selector on the mono input instance
    // Readback iterates writable slots by primary slot only; seed coarse/fine/formant
    // primaries (the mirror is enforced on write, not read).
    for (const [slot, v] of [
      [6, 5],
      [7, -20],
      [8, 90],
    ])
      table.set(`${ENGINE_PITCH}:0:${slot}`, v);
    vi.mocked(vdGet).mockImplementation((id, x, y) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0));
    const plan = emptyPlan("URX44V");
    await applyDeviceState(model, plan);
    const owner = Object.entries(plan.nodeParams).find(([, p]) => p.insertFx === 512)?.[0];
    expect(owner).toBeTruthy();
    expect(plan.nodeParams[owner!].insertFxParams?.["6"]).toBe(5);
    const eng = engineWrites(planToCommands(model, plan), ENGINE_PITCH);
    expect(eng.get(6)).toBe(5);
    expect(eng.has(9)).toBe(false); // the unit moves the coarse mirror
    expect(eng.get(8)).toBe(90);
    expect(eng.has(11)).toBe(false); // and the formant mirror
  });

  it("MBC on the STEREO master round-trips per-band + global engine 693 slots", async () => {
    const stereo = model.nodes.find((n) => n.id === "bus.stereo")?.id ?? model.nodes.find((n) => n.kind === "bus")!.id;
    const ctrl = (await import("./translate")).insertFxControl(model, stereo)!;
    const table = new Map<string, number>();
    table.set(`${ctrl.param}:0:${ctrl.instances[0]}`, 1792); // MBC selector on the STEREO bus
    table.set(`${ENGINE_OUTPUT}:0:9`, 100); // LOW threshold
    table.set(`${ENGINE_OUTPUT}:0:23`, 50); // L-M crossover
    table.set(`${ENGINE_OUTPUT}:0:17`, 1); // MID Bypass — a toggle, which carries no raw
    // bounds of its own and is the shape a "sliders only" narrowing of either loop drops
    // Every other engine slot at the effect's factory value: the read takes each through the control
    // package, which reads a 0 at a crossover as no value of it.
    const defaults = insertFxDefaults("mbc", 1792);
    vi.mocked(vdGet).mockImplementation((id, x, y) =>
      Promise.resolve(table.get(`${id}:${x}:${y}`) ?? (id === ENGINE_OUTPUT ? defaults[y] : undefined) ?? 0),
    );
    const plan = emptyPlan("URX44V");
    await applyDeviceState(model, plan);
    expect(plan.nodeParams[stereo]?.insertFx).toBe(1792);
    expect(plan.nodeParams[stereo]?.insertFxParams?.["9"]).toBe(100);
    expect(plan.nodeParams[stereo]?.insertFxParams?.["23"]).toBe(50);
    expect(plan.nodeParams[stereo]?.insertFxParams?.["17"]).toBe(1);
    const eng = engineWrites(planToCommands(model, plan), ENGINE_OUTPUT);
    expect(eng.get(9)).toBe(100);
    expect(eng.get(23)).toBe(50);
    // The Bypass goes out on the same flush. Both loops walk `insertFxWritableSlots`, so a
    // narrowing that drops a toggle drops it from the READ as well and the two would agree
    // about a value neither carries.
    expect(eng.get(17)).toBe(1);
  });
});

// The stored map is one namespace per family, so a node that has held three effects keeps
// all three and selecting an old one finds what the operator left. A READ answers for one
// family, and replacing the map with its answer is what deletes the other two — with live
// sync up a 1-knob write is enough to trigger one, and the loss shows only when the old
// effect is selected again.
describe("what a device read leaves in the stored map", () => {
  const guitar = insertFxParamKey("guitar-clean", 7);
  const mbcThr = insertFxParamKey("mbc", 14);

  it("keeps another family's values and takes the unit's for this one", () => {
    const out = mergeReadInsertFxParams({ [guitar]: 42, [mbcThr]: 100 }, "mbc", "mbc", { 14: 97, 15: 3 });
    // The guitar amp's, untouched.
    expect(out[guitar]).toBe(42);
    // …and the unit's answer for the family that was read, not the plan's older copy of it:
    // a qualified key beats a bare one when the value is read, so leaving it hides the read.
    expect(out[mbcThr]).toBeUndefined();
    expect(out["14"]).toBe(97);
    expect(out["15"]).toBe(3);
  });

  it("parks the bare slots under the family that wrote them before reading another", () => {
    // The bare namespace is what a read writes, so it belongs to whatever was selected
    // then — adopting it into the family being read now is how one effect's values end up
    // under another's name.
    const out = mergeReadInsertFxParams({ "7": 42 }, "guitar-clean", "mbc", { 14: 97 });
    expect(out[guitar]).toBe(42);
    expect(out["7"]).toBeUndefined();
    expect(out["14"]).toBe(97);
  });

  it("keeps the qualified values under No Effect and drops what nothing can claim", () => {
    const out = mergeReadInsertFxParams({ [guitar]: 42, "14": 97 }, null, null, {});
    expect(out[guitar]).toBe(42);
    // A bare slot whose family is No Effect belongs to nothing: no layout can address it,
    // and the next effect selected would read it as its own.
    expect(out["14"]).toBeUndefined();
  });
});

// The unit's 1-knob, switched on, sets the Level to 0 and each band's Attack and Bypass, the
// Release, both crossovers and the Out Gain to the type's own values; a switch to off, or to on over a knob
// already on, moves only the switch.
describe("the multi-band compressor's 1-knob switch", () => {
  const ON = MBC_ONE_KNOB.on.slot;
  const held = {
    [insertFxParamKey("mbc", MBC_ONE_KNOB.level.slot)]: 30,
    [insertFxParamKey("mbc", MBC_BANDS[0].attack)]: 5,
    [insertFxParamKey("mbc", MBC_GLOBAL.outGain)]: 59,
  };

  it("takes the Level and the fixed values to the unit's as it comes on", () => {
    const defs = insertFxDefaults("mbc");
    const patch = mbcOneKnobSwitch(held, true);
    expect(patch[ON]).toBe(1);
    expect(patch[MBC_ONE_KNOB.level.slot]).toBe(0);
    expect(
      Object.keys(patch)
        .map(Number)
        .sort((a, b) => a - b),
    ).toEqual([ON, MBC_ONE_KNOB.level.slot, ...MBC_ONE_KNOB_FIXED].sort((a, b) => a - b));
    for (const slot of MBC_ONE_KNOB_FIXED) expect(patch[slot], `slot ${slot}`).toBe(defs[slot]);
    // The values the unit puts there, which are the type's own.
    expect(MBC_ONE_KNOB_FIXED.map((slot) => patch[slot])).toEqual([17, 19, 9, 0, 0, 0, 7, 37, 94, 68]);
  });

  it("moves only the switch going off, or going on over a knob already on", () => {
    expect(mbcOneKnobSwitch(held, false)).toEqual({ [ON]: 0 });
    expect(mbcOneKnobSwitch({ ...held, [insertFxParamKey("mbc", ON)]: 1 }, true)).toEqual({ [ON]: 1 });
  });
});
