// FX-channel effect catalog + encoding tests. Encoding anchors are the live LCD
// calibration points (the project's private notes, "FX channel EFFECT"); the
// translate / readback round-trip confirms the slot addressing and family layout.

import { describe, expect, it, vi } from "vitest";
import { getModel, MODEL_IDS } from "../../models";
import { defaultPlan } from "../../models/initial-state";
import { deserialize, emptyPlan, serialize } from "../plan";
import type { Plan } from "../plan";
import {
  balanceLabel,
  delayMs,
  FX_TYPE_DEFAULTS,
  formatFx1Hz,
  formatFx2Hz,
  fx2FreqHz,
  FX_EFFECT_TYPE_DEFAULT,
  fxEffectTypes,
  fxFamilyOf,
  fxParams,
  fxRawForDesc,
  fxTypeDefaults,
  initDelayMs,
  migrateFxEffectParams,
  MONO_DELAY_KEY,
  pingPongDelayMs,
  PINGPONG_DELAY_KEY,
  ratio10,
  revR3TimeSec,
  revxFreqHz,
  revxTimeSec,
  type FxFamily,
  type FxParamDesc,
} from "./fx-effect";
import { paramRangeProblems } from "../plan-validate";
import { cmdAddr, paramRangeAddrs, planToCommands, planToFollowOnlyAddrs } from "./translate";

describe("fx-effect encodings (live calibration anchors)", () => {
  // Every filter frequency read off the unit's own screen, and the law has to reproduce each
  // EXACTLY rather than closely. That is the whole difference between a preferred-number
  // series and the geometric formula it looks like: 10^(1/40) and 2^(1/12) agree to four
  // digits, so a formula passes at the bottom of a range and drifts at the top — which is how
  // the previous version stood, with two of these assertions written to the formula's own
  // answer and a comment beside each recording that the unit said otherwise.
  it("REV-X frequency is the R20 series, at every point read off the unit", () => {
    for (const [raw, hz] of [
      [0, 20],
      [9, 56],
      [52, 8000],
      [34, 1000],
      [45, 3550],
      [60, 20000],
      [28, 500],
      [59, 18000],
    ] as const) {
      expect(revxFreqHz(raw), `raw ${raw}`).toBe(hz);
    }
  });
  it("Rev.R3 / delay frequency is the R40 series, at every point read off the unit", () => {
    for (const [raw, hz] of [
      [6, 21.2],
      [21, 50],
      [31, 90],
      [41, 160],
      [53, 315],
      [101, 5000],
      [109, 8000],
      [111, 9000],
      [121, 16000],
    ] as const) {
      expect(fx2FreqHz(raw), `raw ${raw}`).toBe(hz);
    }
  });
  // Every filter frequency label read off the unit, both families. The two are printed to
  // DIFFERENT precisions and only the Hz band differs: FX1 drops the decimal FX2 keeps. That is
  // the shape of the two tables — R20's grades stay distinct as integers (20/22/25/28/32/36)
  // while R40's would not (10.6 and 11.2 both read 11) — so a single formatter cannot serve
  // both. FX2's is the app's shared `formatHz`, the form the EQ and SSMCS bands print in too.
  //
  // The app writes a space before the unit and the LCD does not; that is house typography,
  // applied to every frequency row in the app, and the VALUE is what the panel and the unit
  // have to agree on.
  it("prints each family at the precision the unit prints it", () => {
    for (const [hz, label] of [
      // FX1, below 1 kHz: an integer, so the grade's own decimal is dropped.
      [22.4, "22 Hz"],
      [25, "25 Hz"],
      [28, "28 Hz"],
      [31.5, "32 Hz"],
      [35.5, "36 Hz"],
      // …and at 100 Hz and up the grades are already integers, which is where "round to the
      // integer" and "two significant figures" part company (315 rather than 320).
      [250, "250 Hz"],
      [280, "280 Hz"],
      [315, "315 Hz"],
      [355, "355 Hz"],
      [450, "450 Hz"],
      // From 1 kHz, three significant figures, trailing zeros and all.
      [1120, "1.12 kHz"],
      [1400, "1.40 kHz"],
      [2800, "2.80 kHz"],
      [3150, "3.15 kHz"],
      [5000, "5.00 kHz"],
      [18000, "18.0 kHz"],
      // The band boundary itself. Exactly 1000 is a value the old octave formula never
      // produced from an integer raw, so which side of it the unit prints was a new question:
      // it takes the kHz form, and the grade below stays in Hz.
      [900, "900 Hz"],
      [1000, "1.00 kHz"],
    ] as const) {
      expect(formatFx1Hz(hz), `${hz}`).toBe(label);
    }
    for (const [hz, label] of [
      [21.2, "21.2 Hz"],
      [50, "50.0 Hz"],
      [315, "315 Hz"],
      [8000, "8.00 kHz"],
      [16000, "16.0 kHz"],
      // …and the same boundary on this family, read across it one grade at a time.
      [900, "900 Hz"],
      [950, "950 Hz"],
      [1000, "1.00 kHz"],
    ] as const) {
      expect(formatFx2Hz(hz), `${hz}`).toBe(label);
    }
    // The one value both families reach, printed the same way by each, so the pair above is a
    // difference in the Hz band rather than two unrelated formatters.
    expect(formatFx1Hz(315)).toBe(formatFx2Hz(315));
    // …and the difference itself: the same grade, one dropping the decimal.
    expect(formatFx1Hz(22.4)).not.toBe(formatFx2Hz(22.4));
  });

  // …and the rows themselves take it. Pinning the formatters alone leaves a REV-X descriptor
  // free to call the shared `formatHz` (FX2's form), which reads 3.55 kHz as "3.55 kHz" and
  // 22.4 Hz as "22.4 Hz" — right in one band and wrong in the other. The unit's own raws and
  // labels, through the descriptor the panel actually renders.
  it("renders each filter row through its own family's formatter", () => {
    const row = (type: number, key: string): FxParamDesc => fxParams(type).find((d) => d.key === key)!;
    for (const [type, key, raw, label] of [
      // REV-X Hall: the two readings taken one click above each control's floor, and the LPF
      // point the old record already carried.
      [0, "revxHpf", 1, "22 Hz"],
      [0, "lowFreq", 1, "22 Hz"],
      [0, "revxLpf", 44, "3.15 kHz"],
      [0, "revxLpf", 45, "3.55 kHz"],
      // The top of each REV-X window: three figures in kHz, trailing zero kept. One swap stays
      // green correctly: `revxLpf` to `formatHz` / `formatFx2Hz` (its window, raw 34-60, is
      // entirely at or above 1 kHz, where the two families print alike). That is an
      // equivalence of the window, not of the functions — `format` does not clamp, so the two
      // are separable at an out-of-window raw.
      [0, "lowFreq", 59, "18.0 kHz"],
      [0, "revxLpf", 60, "20.0 kHz"],
      // Mono Delay: one click above THRU, and both ends of the LPF's window.
      [1024, "delayHpf", 6, "21.2 Hz"],
      [1024, "delayLpf", 21, "50.0 Hz"],
      [1024, "delayLpf", 121, "16.0 kHz"],
      [1024, "delayHpf", 109, "8.00 kHz"],
      // The 1 kHz boundary through the rows that reach it — FX1's LPF has it at the very
      // bottom of its window, which is where the load-time repair lands an under-range
      // document, so it is the label a repaired plan shows.
      [1024, "delayHpf", 71, "900 Hz"],
      [1024, "delayHpf", 73, "1.00 kHz"],
      [0, "revxLpf", 34, "1.00 kHz"],
      // Rev.R3 shares the delay family's table and window, so it shares its precision. BOTH
      // of its rows: they are separate descriptors and each carries its own formatter call,
      // so one of them can be rewired without the other going red.
      [768, "revr3Hpf", 6, "21.2 Hz"],
      [768, "revr3Lpf", 21, "50.0 Hz"],
    ] as const) {
      expect(row(type, key).format!(raw, {}), `${key} raw ${raw}`).toBe(label);
    }
  });

  // What each control admits, asked of the function directly rather than through a plan. The
  // ends are the part a distance search cannot do: every option is the same distance from a
  // far-outside value once the subtraction saturates, so a nearest-of scan keeps whichever it
  // started with and the menu's FIRST item answers for a value past its LAST.
  it("takes a raw to the nearest value its own control admits, at the ends included", () => {
    const sync = fxParams(1024).find((d) => d.key === "sync")!;
    const note = fxParams(1024).find((d) => d.key === "note")!;
    const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
    const last = note.options!.at(-1)!.value;
    for (const [desc, raw, want] of [
      // A toggle has no bounds written down; 0 and 1 are its whole domain.
      [sync, 1.6, 1],
      [sync, -3, 0],
      [sync, Number.MAX_VALUE, 1],
      [sync, -Number.MAX_VALUE, 0],
      // A select admits its option values. Both ends, and a value so far outside that every
      // option is the same distance from it.
      [note, 14.6, last],
      [note, 9999, last],
      [note, Number.MAX_VALUE, last],
      [note, -Number.MAX_VALUE, 0],
      // …and a half-step resolves the way the round does, which is the way a slider's does.
      [note, 0.5, 1],
      [sync, 0.5, 1],
      [lpf, 35.5, 36],
      // A slider is its window.
      [lpf, 35.6, 36],
      [lpf, Number.MAX_VALUE, lpf.rawMax],
      [lpf, -Number.MAX_VALUE, lpf.rawMin],
    ] as const) {
      expect(fxRawForDesc(desc, raw), `${desc.key} ${raw}`).toBe(want);
    }
    // A TIE goes to the lower value. The delay Note's own options are consecutive integers, so
    // a rounded raw always lands exactly on one and no tie can arise from the shipped catalogue
    // — the rule is stated, so it is asked of a menu that can produce one.
    const gapped: FxParamDesc = {
      ...note,
      control: "select",
      options: [
        { value: 0, label: "a" },
        { value: 2, label: "b" },
      ],
    };
    expect(fxRawForDesc(gapped, 1)).toBe(0);
    expect(fxRawForDesc({ ...gapped, control: "select", options: [...gapped.options!].reverse() }, 1)).toBe(0);

    // The declared order of the options decides nothing: reversed, the answers are the same.
    const reversed: FxParamDesc = { ...note, control: "select", options: [...note.options!].reverse() };
    for (const raw of [0.5, 3.5, 14.6, 9999, -9999, Number.MAX_VALUE]) {
      expect(fxRawForDesc(reversed, raw), `reversed ${raw}`).toBe(fxRawForDesc(note, raw));
    }
  });

  // A series steps by its grade, which is what a formula cannot do: the neighbours of a
  // labelled value are the next labels, not the value times a ratio. Without this, a formula
  // fitted to the points above would still pass them.
  it("steps in grades, so a neighbour is the next label rather than a ratio", () => {
    expect([53, 54, 55].map(fx2FreqHz)).toEqual([315, 335, 355]);
    expect([44, 45, 46].map(revxFreqHz)).toEqual([3150, 3550, 4000]);
  });
  // The unit's LCD prints these to 0.1 ms, so each point is held to that: raw 0 is the
  // range's own 0.1 ms floor, raw 2 is REV-X's factory Initial Delay, and the other three
  // are the points a law through the ends has to pass on its way.
  it("Initial/ER delay = 0.1 + raw × 199.9/127, on the points the LCD prints", () => {
    expect(initDelayMs(0)).toBeCloseTo(0.1, 1);
    expect(initDelayMs(2)).toBeCloseTo(3.2, 1);
    expect(initDelayMs(4)).toBeCloseTo(6.4, 1);
    expect(initDelayMs(26)).toBeCloseTo(41.0, 1);
    expect(initDelayMs(127)).toBeCloseTo(200.0, 1);
  });
  it("Mono delay = raw / 10, on the three points that disproved raw / 14.976", () => {
    // Read off the unit with Sync off. 7563 is the raw the retired record claimed was
    // 505.0 ms; it is 756.3, which is what settled the law.
    expect(delayMs(5000)).toBeCloseTo(500.0, 1);
    expect(delayMs(20000)).toBeCloseTo(2000.0, 1);
    expect(delayMs(7563)).toBeCloseTo(756.3, 1);
    expect(Math.round(delayMs(27000))).toBe(2700); // official max
  });
  it("both delay types read a raw the same way", () => {
    for (const raw of [10, 5000, 13500]) expect(delayMs(raw)).toBe(pingPongDelayMs(raw));
  });
  // The LCD prints a delay to 0.1 ms across the whole range, and that is also the step an
  // arrow key moves a Mono row by — so a label rounded to whole ms above 10 ms gave ten
  // consecutive settings one reading.
  it("prints every delay time to 0.1 ms, as the LCD does", () => {
    const mono = fxParams(1024).find((d) => d.key === MONO_DELAY_KEY)!;
    expect(mono.format!(7563, {})).toBe("756.3 ms");
    expect(mono.format!(5000, {})).toBe("500.0 ms");
    expect(mono.format!(5004, {})).toBe("500.4 ms");
    expect(mono.format!(27000, {})).toBe("2700.0 ms");
    expect(mono.format!(1, {})).toBe("0.1 ms");
    // Initial / ER-Rev Delay, on the points its law is held to.
    const revx = fxParams(0).find((d) => d.key === "revxInitialDelay")!;
    expect([0, 2, 4, 127].map((r) => revx.format!(r, {}))).toEqual(["0.1 ms", "3.2 ms", "6.4 ms", "200.0 ms"]);
    const revr3 = fxParams(768).find((d) => d.label === "initialDelay")!;
    expect(revr3.format!(26, {})).toBe("41.0 ms");
  });
  it("prints a REV-X Reverb Time to three significant figures, as the LCD does", () => {
    const hall = fxParams(0).find((d) => d.key === "reverbTime")!;
    expect(hall.format!(24, { roomSize: 0 })).toBe("0.927 s");
    expect(hall.format!(69, { roomSize: 0 })).toBe("10.3 s");
    // The three types' floors, which a fixed two decimals printed as 0.10 / 0.15 / 0.18.
    expect([0, 1, 2].map((t) => fxParams(t).find((d) => d.key === "reverbTime")!.format!(0, { roomSize: 0 }))).toEqual([
      "0.103 s",
      "0.152 s",
      "0.176 s",
    ]);
  });
  it("Ping Pong delay = raw / 10 (LCD-confirmed 2026-07-19)", () => {
    expect(pingPongDelayMs(13500)).toBeCloseTo(1350, 1); // official max
    expect(pingPongDelayMs(20218)).toBeCloseTo(2021.8, 1);
    expect(pingPongDelayMs(10)).toBeCloseTo(1.0, 5); // official min
  });
  it("Ping Pong delay-time slot has its own RANGE, not its own law", () => {
    const pp = fxParams(1025).find((d) => d.key === PINGPONG_DELAY_KEY)!;
    const mono = fxParams(1024).find((d) => d.key === MONO_DELAY_KEY)!;
    expect(pp.rawMin).toBe(10); // 1.0 ms
    expect(pp.rawMax).toBe(13500); // 1350 ms
    expect(mono.rawMin).toBe(1); // 0.1 ms
    expect(mono.rawMax).toBe(27000); // 2700 ms
    // Same raw, same displayed ms — the split is the range, and it is what keeps a
    // Mono time above 1350 ms off a descriptor that would have the device clamp it.
    expect(pp.format!(13500, {})).toBe("1350.0 ms");
    expect(pp.format!(13500, {})).toBe(mono.format!(13500, {}));
    expect(mono.rawMax).toBeGreaterThan(pp.rawMax!);
  });
  it("the FX2 / delay filters read THRU at the ends the official range names", () => {
    const hpf = fxParams(1024).find((d) => d.key === "delayHpf")!;
    const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
    // "Thru, 21.2 Hz - 8 kHz" and "50 Hz - 16 kHz, Thru": the word sits on the end the
    // unit puts it on, and the window reaches the official limits at both ends.
    expect([hpf.rawMin, hpf.rawMax]).toEqual([0, 109]);
    expect([lpf.rawMin, lpf.rawMax]).toEqual([21, 122]);
    expect(hpf.format!(0, {})).toBe("THRU");
    expect(hpf.format!(5, {})).toBe("THRU");
    expect(lpf.format!(122, {})).toBe("THRU");
    // The ends themselves are pinned as VALUES, which is what the unit was read for. Where the
    // window reaches is this case's subject; how the row is spelled belongs to the formatter
    // cases above, which pin every label read off the unit.
    expect(fx2FreqHz(6)).toBe(21.2);
    expect(fx2FreqHz(109)).toBe(8000);
    expect(fx2FreqHz(21)).toBe(50);
    expect(fx2FreqHz(121)).toBe(16000);
    // Rev.R3 takes the same window on its own slots.
    for (const [k, want] of [
      ["revr3Hpf", [0, 109]],
      ["revr3Lpf", [21, 122]],
    ] as const) {
      const d = fxParams(768).find((x) => x.key === k)!;
      expect([d.rawMin, d.rawMax]).toEqual(want);
    }
  });
  describe("REV-X reverb time prints what the unit's LCD prints", () => {
    // The LCD's Rev.Time, as strings, for (type, Reverb Time raw, Room Size raw).
    const shown = (type: number, raw: number, roomSize: number): string =>
      fxParams(type).find((d) => d.key === "reverbTime")!.format!(raw, { roomSize }).replace(/ s$/, "");
    const AT_TOP: Record<number, string> = {
      0: "10.3 10.7 11.1 11.5 11.9 12.3 12.8 13.2 13.7 14.2 14.7 15.2 15.8 16.4 17.0 17.6 18.2 18.9 19.6 20.3 21.0 21.8 22.6 23.4 24.2 25.1 26.0 27.0 27.9 29.0 30.0 31.0",
      1: "15.2 15.8 16.4 17.0 17.6 18.2 18.9 19.6 20.3 21.0 21.8 22.6 23.4 24.2 25.1 26.0 27.0 27.9 29.0 30.0 31.0 32.1 33.3 34.4 35.6 36.9 38.2 39.5 40.9 42.3 43.8 45.3",
      2: "17.6 18.2 18.9 19.6 20.3 21.0 21.8 22.6 23.4 24.2 25.1 26.0 27.0 27.9 29.0 30.0 31.0 32.1 33.3 34.4 35.6 36.9 38.2 39.5 40.9 42.3 43.8 45.3 46.9 48.6 50.3 52.0",
    };
    const HALL_RS0 =
      "0.103 0.137 0.172 0.206 0.240 0.275 0.309 0.343 0.378 0.412 0.446 0.481 0.515 0.549 0.584 0.618 0.652 0.687 0.721 0.756 0.790 0.824 0.859 0.893 0.927 0.962 0.996 1.03 1.07 1.10 1.13 1.17 1.20 1.24 1.27 1.30 1.34 1.37 1.41 1.44 1.48 1.51 1.54 1.58 1.61 1.65 1.68 1.72 1.89 2.06 2.23 2.40 2.58 2.75 2.92 3.09 3.26 3.43 3.78 4.12 4.46 4.81 5.15 5.49 5.84 6.18 6.53 6.87 8.59 10.3";
    const HALL_RAW0 =
      "0.103 0.107 0.111 0.115 0.119 0.123 0.128 0.132 0.137 0.142 0.147 0.152 0.158 0.164 0.170 0.176 0.182 0.189 0.196 0.203 0.210 0.218 0.226 0.234 0.242 0.251 0.260 0.270 0.279 0.289 0.300 0.310";
    // [type, Reverb Time raw, Room Size raw, LCD]
    const POINTS: [number, number, number, string][] = [
      [0, 24, 31, "2.79"],
      [0, 62, 8, "6.85"],
      [1, 0, 0, "0.152"],
      [1, 57, 0, "5.08"],
      [1, 68, 31, "37.8"],
      [2, 62, 31, "26.0"],
      [2, 57, 31, "17.3"],
      [2, 0, 31, "0.520"],
      [2, 62, 9, "12.1"],
      [2, 3, 31, "1.04"],
      [2, 17, 31, "3.47"],
      [2, 33, 31, "6.24"],
      [2, 50, 31, "11.3"],
      [2, 63, 31, "27.7"],
      [2, 57, 3, "6.52"],
      [2, 57, 9, "8.07"],
      [2, 57, 15, "10.0"],
      [2, 57, 21, "12.3"],
      [2, 57, 27, "15.1"],
      [2, 47, 1, "3.04"],
      [2, 47, 7, "3.76"],
      [2, 47, 13, "4.66"],
      [2, 47, 19, "5.74"],
      [2, 47, 25, "7.05"],
      [0, 8, 23, "0.857"],
      [0, 25, 23, "2.18"],
      [0, 42, 23, "3.51"],
      [0, 55, 23, "7.01"],
      [0, 66, 23, "14.8"],
      [0, 57, 5, "4.10"],
      [0, 57, 11, "5.08"],
      [0, 57, 17, "6.29"],
      [0, 57, 23, "7.79"],
      [0, 57, 29, "9.65"],
      [0, 47, 2, "1.84"],
      [0, 47, 8, "2.28"],
      [0, 47, 14, "2.83"],
      [0, 47, 20, "3.50"],
      [0, 47, 26, "4.34"],
    ];
    it("at the top raw, every type and every Room Size", () => {
      for (const t of [0, 1, 2]) {
        const got = Array.from({ length: 32 }, (_, rs) => shown(t, 69, rs)).join(" ");
        expect(got).toBe(AT_TOP[t]);
      }
    });
    it("Hall at Room Size 0, every raw", () => {
      expect(Array.from({ length: 70 }, (_, raw) => shown(0, raw, 0)).join(" ")).toBe(HALL_RS0);
    });
    it("Hall at raw 0, every Room Size", () => {
      expect(Array.from({ length: 32 }, (_, rs) => shown(0, 0, rs)).join(" ")).toBe(HALL_RAW0);
    });
    it("the points between", () => {
      for (const [t, raw, rs, lcd] of POINTS) expect([t, raw, rs, shown(t, raw, rs)]).toEqual([t, raw, rs, lcd]);
    });
    it("a type's Room Size n is the shared step n + 11 (Room) / + 15 (Plate)", () => {
      for (let rs = 0; rs + 11 <= 31; rs++) expect(revxTimeSec(40, rs, 1)).toBe(revxTimeSec(40, rs + 11, 0));
      for (let rs = 0; rs + 4 <= 31; rs++) expect(revxTimeSec(40, rs, 2)).toBe(revxTimeSec(40, rs + 4, 1));
    });
    it("an unknown type reads as Hall, and out-of-window raws clamp", () => {
      expect(revxTimeSec(69, 0, 99)).toBe(revxTimeSec(69, 0, 0));
      expect(revxTimeSec(80, 40, 0)).toBe(revxTimeSec(69, 31, 0));
      expect(revxTimeSec(-3, -1, 0)).toBe(revxTimeSec(0, 0, 0));
    });
  });
  it("every EFFECT TYPE carries its own factory defaults", () => {
    // The device keeps these per type; a family-wide table would write one type's
    // values for all of them. Spot the rows that differ inside a family.
    expect(fxParams(0).find((d) => d.key === "reverbTime")!.def).toBe(23); // Rev-X Hall
    expect(fxParams(1).find((d) => d.key === "reverbTime")!.def).toBe(6); // Room
    expect(fxParams(2).find((d) => d.key === "revxHpf")!.def).toBe(12); // Plate
    expect(fxParams(770).find((d) => d.key === "erRevBalance")!.def).toBe(63); // Rev.R3 Plate
    for (const [key, mono, pp] of [
      ["delayFeedback", 20, 14],
      ["delayHiRatio", 7, 4],
      ["delayHpf", 40, 0],
      ["delayLpf", 110, 120],
    ] as const) {
      expect(fxParams(1024).find((d) => d.key === key)!.def).toBe(mono);
      expect(fxParams(1025).find((d) => d.key === key)!.def).toBe(pp);
    }
  });
  it("Hi/Low ratio = raw / 10", () => {
    expect(ratio10(8)).toBeCloseTo(0.8, 5);
  });
  it("ER/Rev balance label = 63 − raw", () => {
    expect(balanceLabel(54)).toBe("E9>R");
    expect(balanceLabel(63)).toBe("E=R");
    expect(balanceLabel(72)).toBe("E<R9");
  });
  it("Rev.R3 reverb time piecewise table", () => {
    expect(revR3TimeSec(0)).toBeCloseTo(0.3, 5);
    expect(revR3TimeSec(16)).toBeCloseTo(1.9, 5);
    expect(revR3TimeSec(57)).toBeCloseTo(10.0, 5);
    expect(revR3TimeSec(69)).toBeCloseTo(30.0, 5);
  });
  it("Rev.R3 reverb time reads one decimal across its whole range", () => {
    const rt = fxParams(768).find((d) => d.key === "reverbTime")!.format!;
    for (const [raw, label] of [
      [0, "0.3 s"],
      [16, "1.9 s"],
      [47, "5.0 s"],
      [58, "11.0 s"],
      [69, "30.0 s"],
    ] as const) {
      expect(rt(raw, {}), `raw ${raw}`).toBe(label);
    }
  });
  it("Feedback prints a positive value without a sign, on Rev.R3 and on both delays", () => {
    for (const [type, key] of [
      [768, "revr3Feedback"],
      [1024, "delayFeedback"],
      [1025, "delayFeedback"],
    ] as const) {
      const fb = fxParams(type).find((d) => d.key === key)!.format!;
      expect(fb(99, {}), `${type}`).toBe("99%");
      expect(fb(-99, {}), `${type}`).toBe("-99%");
    }
  });
  it("family of each effect type value", () => {
    expect(fxFamilyOf(0)).toBe("revx");
    expect(fxFamilyOf(768)).toBe("revr3");
    expect(fxFamilyOf(1024)).toBe("delay");
  });
});

describe("fx-effect translate", () => {
  const model = getModel("URX44V");

  it("emits the EFFECT TYPE (679/683) and the family's parameter slots", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = {
      fxEffect: { type: 0, params: { reverbTime: 24, revxHpf: 9 } },
    };
    plan.nodeParams["bus.fx2"] = {
      fxEffect: { type: 1024, params: { delay: 7563, note: 9 } },
    };
    const cmds = planToCommands(model, plan);
    const at = (id: number, y: number) => cmds.find((c) => c.paramId === id && c.y === y);

    // FX1 type selector 679 = 0 (Rev-X Hall); FX2 type 683 = 1024 (Mono Delay).
    expect(at(679, 0)!.vdValue).toBe(0);
    expect(at(683, 0)!.vdValue).toBe(1024);
    // FX1 (array 681) reverb-time slot 7 + hpf slot 10 carry their raw values.
    expect(at(681, 7)!.vdValue).toBe(24);
    expect(at(681, 10)!.vdValue).toBe(9);
    // FX2 (array 685) delay slot 6 + note slot 11.
    expect(at(685, 6)!.vdValue).toBe(7563);
    expect(at(685, 11)!.vdValue).toBe(9);
    // The delay family does NOT emit reverb-only slots (no roomSize slot 12 on 685).
    expect(cmds.some((c) => c.paramId === 685 && c.y === 12)).toBe(false);
  });

  // Silence is a statement, and this is the one place it is held. The skill's SKILL.md and
  // plan-schema.md both instruct a plan author to omit the FX section when the user did not
  // ask to change the effect, and promise that the unit keeps its current settings — so
  // emitting defaults for an undescribed channel resets a unit's FX from a document that says
  // nothing, and the EFFECT TYPE write is not recoverable (it refills the engine array with
  // that type's defaults, and selecting the old type back does not bring the old values).
  // This case carried no reason for a while, which is how it came to be rewritten as its own
  // opposite.
  it("emits nothing for an FX channel without an fxEffect", () => {
    const plan = emptyPlan("URX44V");
    const cmds = planToCommands(model, plan);
    expect(cmds.some((c) => c.paramId === 679 || c.paramId === 681)).toBe(false);
    expect(cmds.some((c) => c.paramId === 683 || c.paramId === 685)).toBe(false);
    // The positive control: the same plan DESCRIBING the channel writes it, so the assertion
    // above is about the omission rather than about an emit that never runs.
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 0 } };
    expect(planToCommands(model, plan).some((c) => c.paramId === 679)).toBe(true);
  });

  // …and the other half of that contract, which is the trap: there is no PARTIAL FX write.
  // An author told "author a selector only when the user asked to change the effect" can
  // write one parameter believing no selector goes out. The whole channel is authored the
  // moment the section exists — the array is absolute state, and a type write would refill
  // the slots left out anyway.
  it("writes the whole channel, selector included, once the plan describes it at all", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { params: { revxLpf: 40 } } };
    const cmds = planToCommands(model, plan).filter((c) => c.paramId === 679 || c.paramId === 681);
    // The selector goes out although the document names no type…
    expect(cmds.find((c) => c.paramId === 679)?.vdValue).toBe(0);
    // …and every parameter slot with it, the one the document names at its value and the rest
    // at the type's own defaults. Nothing else goes to the array.
    const full = fxParams(0);
    expect(cmds.filter((c) => c.paramId === 681).length).toBe(full.length);
    for (const d of full) {
      expect(cmds.find((c) => c.y === d.slot)?.vdValue, d.key).toBe(d.key === "revxLpf" ? 40 : d.def);
    }
  });

  // Both types read a raw as raw / 10 and differ in the range they take. A 2000 ms Mono
  // delay is raw 20000, which is past Ping Pong's 13500, so re-keying it onto that type
  // would have the device clamp it to 1350 ms while the plan still showed 2000.
  it("does not re-interpret a Mono delay time as a Ping Pong one across a type switch", () => {
    const plan = emptyPlan("URX44V");
    const mono = 20000; // 2000 ms
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { [MONO_DELAY_KEY]: mono } } };
    expect(planToCommands(model, plan).find((c) => c.paramId === 685 && c.y === 6)?.vdValue).toBe(mono);
    // The EFFECT TYPE menu patches the type and keeps the params (inspector.ts).
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1025, params: { [MONO_DELAY_KEY]: mono } } };
    const pingPong = planToCommands(model, plan).find((c) => c.paramId === 685 && c.y === 6)?.vdValue;
    expect(pingPong).not.toBe(mono);
    expect(pingPong).toBe(fxParams(1025).find((d) => d.key === PINGPONG_DELAY_KEY)!.def);
    // And back: the Mono value is still there, under its own key.
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { [MONO_DELAY_KEY]: mono } } };
    expect(planToCommands(model, plan).find((c) => c.paramId === 685 && c.y === 6)?.vdValue).toBe(mono);
  });

  // The two channels' menus are different lists (FX1 reverbs are Rev-X, FX2's are
  // Rev.R3), so a type real on the other channel is still one this selector does not
  // offer — writing it verbatim would hand the device a reverb the channel has not got.
  it("coerces a type off THIS channel's menu to the channel's factory type", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 768 } }; // Rev.R3 Hall: FX2 only
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 0 } }; // Rev-X Hall: FX1 only
    const cmds = planToCommands(model, plan);
    expect(cmds.find((c) => c.paramId === 679 && c.y === 0)?.vdValue).toBe(FX_EFFECT_TYPE_DEFAULT[0]);
    expect(cmds.find((c) => c.paramId === 683 && c.y === 0)?.vdValue).toBe(FX_EFFECT_TYPE_DEFAULT[1]);
    // …and the parameter slots follow the type actually written, not the plan's.
    expect(cmds.some((c) => c.paramId === 681 && c.y === 12)).toBe(true); // Rev-X roomSize
    expect(cmds.some((c) => c.paramId === 685 && c.y === 6)).toBe(true); // Mono Delay time
  });
});

// The three families share one plan params map, so a key two of them use is one
// storage slot: whatever the effect type is switched to reads what the previous type
// left there. That is the intent for reverbTime (slot 7 in both reverb families, one
// device parameter) and a defect for anything else.
// What the unit does to the array on a type write, as the plan takes it: every key the incoming
// type uses at that type's factory value, and a key only another type uses left as it was.
describe("fxTypeDefaults", () => {
  it("takes the incoming type's defaults and keeps a value only another type uses", () => {
    const hall = fxParams(0);
    const room = fxParams(1);
    const tuned = Object.fromEntries(hall.map((d) => [d.key, d.def + 1]));
    expect(
      room.some((d) => d.def !== tuned[d.key]),
      "the premise: the tuned values are not the defaults",
    ).toBe(true);
    const { params, keys } = fxTypeDefaults({ ...tuned, [MONO_DELAY_KEY]: 3000 }, 1);
    for (const d of room) expect(params[d.key], d.key).toBe(d.def);
    expect(params[MONO_DELAY_KEY], "a key Room does not use").toBe(3000);
    expect(keys).toEqual(room.map((d) => d.key));
  });
});

describe("fx-effect parameter keys", () => {
  it("never gives two families the same key at different slots", () => {
    // Walked out of the catalog rather than off a list of names — every EFFECT TYPE
    // either menu offers, grouped by family — so a descriptor added later cannot
    // re-open the hole by reusing a name.
    const slotsByKey = new Map<string, Map<FxFamily, number>>();
    for (const t of [...fxEffectTypes(0), ...fxEffectTypes(1)]) {
      for (const d of fxParams(t.value)) {
        const perFamily = slotsByKey.get(d.key) ?? new Map<FxFamily, number>();
        perFamily.set(fxFamilyOf(t.value), d.slot);
        slotsByKey.set(d.key, perFamily);
      }
    }
    const offenders = [...slotsByKey]
      .filter(([, per]) => new Set(per.values()).size > 1)
      .map(([key, per]) => `${key} @ ${[...per].map(([f, s]) => `${f} ${s}`).join(", ")}`);
    expect(offenders).toEqual([]);
    // The one key two families deliberately share, at the slot that makes it one
    // parameter: a Rev-X reverb time carried into Rev.R3 is the same device value.
    expect([...(slotsByKey.get("reverbTime") ?? [])]).toEqual([
      ["revx", 7],
      ["revr3", 7],
    ]);
  });

  // The family is not the finest grain that matters: Mono Delay and Ping Pong are both
  // family "delay" and both put the delay time on slot 6. A key shared by two types a
  // CHANNEL offers is one storage slot the operator can move between with the EFFECT
  // TYPE menu, so the two must agree on where it lives and what it accepts.
  //
  // The DISPLAY is in the probe, with the one key that legitimately differs declared as
  // data: REV-X scales its Reverb Time per type, so one storage slot reads as three
  // different times. A new type-dependent display is red until it is named here.
  // Sampled at fixed raws rather than at `def`, which is per type by design.
  const DISPLAY_EXCEPTIONS = new Set(["reverbTime"]);
  it("never gives two of one channel's types the same key a different slot, range or display", () => {
    const probe = (d: FxParamDesc): string => {
      const shape = [d.slot, d.rawMin, d.rawMax, d.rawStep].join("|");
      if (!d.format || DISPLAY_EXCEPTIONS.has(d.key)) return shape;
      const lo = d.rawMin ?? 0;
      const hi = d.rawMax ?? 0;
      return [shape, ...[lo, Math.round((lo + hi) / 2), hi].map((r) => d.format!(r, {}))].join("|");
    };
    const offenders: string[] = [];
    for (const fxIndex of [0, 1]) {
      const byKey = new Map<string, { type: number; probe: string }>();
      for (const t of fxEffectTypes(fxIndex)) {
        for (const d of fxParams(t.value)) {
          const seen = byKey.get(d.key);
          const mine = probe(d);
          if (seen && seen.probe !== mine) {
            offenders.push(`FX${fxIndex + 1} ${d.key}: type ${seen.type} ${seen.probe} vs type ${t.value} ${mine}`);
          }
          if (!seen) byKey.set(d.key, { type: t.value, probe: mine });
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // The table is keyed by SLOT, and a slot number means a different parameter in each
  // family — 16 is internal to REV-X and the LPF in Rev.R3 — so a row pasted under the
  // wrong type id lands on a real slot of another parameter and applies without complaint.
  // A row short of a slot is as quiet: fxParams falls back to the family array's own def,
  // which is one type's factory capture, and that is the defect the table exists to remove.
  it("every EFFECT TYPE names a default for exactly the slots its own descriptors address", () => {
    const offenders: string[] = [];
    for (const t of [...fxEffectTypes(0), ...fxEffectTypes(1)]) {
      const descs = fxParams(t.value);
      const row = FX_TYPE_DEFAULTS[t.value];
      if (!row) {
        offenders.push(`type ${t.value}: no row at all`);
        continue;
      }
      const addressed = new Set(descs.map((d) => d.slot));
      for (const d of descs) {
        if (row[d.slot] === undefined) offenders.push(`type ${t.value}: no default for ${d.key} @ slot ${d.slot}`);
      }
      for (const slot of Object.keys(row).map(Number)) {
        if (!addressed.has(slot))
          offenders.push(`type ${t.value}: default for slot ${slot}, which it does not address`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("REV-X shares one reverb-time slot across three types that display differently", () => {
    const seen = [0, 1, 2].map((t) => {
      const d = fxParams(t).find((x) => x.key === "reverbTime")!;
      return { slot: d.slot, range: [d.rawMin, d.rawMax].join("-"), shown: d.format!(69, { roomSize: 0 }) };
    });
    // One device parameter: same slot, same domain.
    expect(new Set(seen.map((x) => x.slot)).size).toBe(1);
    expect(new Set(seen.map((x) => x.range)).size).toBe(1);
    // Three readings, because the unit scales the seconds by type — and each type reads
    // its own, so swapping two rows of the scale table is red rather than still three.
    expect(seen.map((x) => x.shown)).toEqual(["10.3 s", "15.2 s", "17.6 s"]);
  });

  it("gives the two delay types their own delay-time key", () => {
    const mono = fxParams(1024).map((d) => d.key);
    const pingPong = fxParams(1025).map((d) => d.key);
    expect(mono).toContain(MONO_DELAY_KEY);
    expect(mono).not.toContain(PINGPONG_DELAY_KEY);
    expect(pingPong).toContain(PINGPONG_DELAY_KEY);
    expect(pingPong).not.toContain(MONO_DELAY_KEY);
  });

  it("re-keys a legacy plan's bare parameters onto the family that saved them", () => {
    const revx = { type: 0, params: { reverbTime: 24, hpf: 9, lpf: 55, hiRatio: 6 } };
    migrateFxEffectParams(revx, 0, 1);
    expect(revx.params).toEqual({ reverbTime: 24, revxHpf: 9, revxLpf: 55, revxHiRatio: 6 });

    const delay = { type: 1024, params: { delay: 7563, hpf: 9, lpf: 55, hiRatio: 6 } };
    migrateFxEffectParams(delay, 1, 1);
    expect(delay.params).toEqual({ delay: 7563, delayHpf: 9, delayLpf: 55, delayHiRatio: 6 });
  });

  // A plan saved by a pre-qualification build carries `params` with no `type` whenever
  // the operator changed a parameter without ever opening the EFFECT TYPE menu (the
  // inspector's parameter edit writes params alone). The channel's selector still has a
  // value then — the factory one — so the values are attributable, and skipping them
  // left the plan holding a key no build reads: the next flush wrote factory defaults
  // over the operator's settings, silently.
  it("attributes an untyped legacy fxEffect to its channel's factory type", () => {
    const fx1 = { params: { hpf: 9, lpf: 55 } };
    migrateFxEffectParams(fx1, 0, 1); // FX1 = Rev-X Hall
    expect(fx1.params).toEqual({ revxHpf: 9, revxLpf: 55 });

    const fx2 = { params: { hpf: 9, lpf: 55 } };
    migrateFxEffectParams(fx2, 1, 1); // FX2 = Mono Delay
    expect(fx2.params).toEqual({ delayHpf: 9, delayLpf: 55 });
  });

  it("keeps an untyped legacy document's values through a load", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { params: { hpf: 9 } } };
    plan.nodeParams["bus.fx2"] = { fxEffect: { params: { hiRatio: 4 } } };
    const legacy = JSON.stringify({ ...JSON.parse(serialize(plan)), version: 1 });
    const loaded = deserialize(legacy);
    expect(loaded.nodeParams["bus.fx1"]?.fxEffect?.params).toEqual({ revxHpf: 9 });
    expect(loaded.nodeParams["bus.fx2"]?.fxEffect?.params).toEqual({ delayHiRatio: 4 });
    // The re-keyed values are what the write path emits — not the factory defaults it
    // emitted while the key addressed nothing.
    const cmds = planToCommands(getModel("URX44V"), loaded);
    expect(cmds.find((c) => c.paramId === 681 && c.y === 10)?.vdValue).toBe(9); // Rev-X HPF
    expect(cmds.find((c) => c.paramId === 685 && c.y === 8)?.vdValue).toBe(4); // delay Hi Ratio
  });

  it("runs on every load path (the deserialize funnel), for a version-1 document only", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 0, params: { hpf: 9 } } };
    const legacy = JSON.stringify({ ...JSON.parse(serialize(plan)), version: 1 });
    expect(deserialize(legacy).nodeParams["bus.fx1"]?.fxEffect?.params).toEqual({ revxHpf: 9 });
    // From version 2 on, the qualified names are what a document carries; a bare key
    // in one is not a legacy value and re-keying it would move a parameter the
    // document meant to leave alone.
    expect(deserialize(serialize(plan)).nodeParams["bus.fx1"]?.fxEffect?.params).toEqual({ hpf: 9 });
  });

  it("re-keys a pre-split document's Ping Pong delay time, and only before version 2", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1025, params: { [MONO_DELAY_KEY]: 12000 } } };
    const legacy = JSON.stringify({ ...JSON.parse(serialize(plan)), version: 1 });
    expect(deserialize(legacy).nodeParams["bus.fx2"]?.fxEffect?.params).toEqual({ [PINGPONG_DELAY_KEY]: 12000 });
    // From version 2 on, a `delay` key beside a Ping Pong type is the MONO value parked
    // under its own key — re-keying it would be the re-interpretation the split prevents.
    expect(deserialize(serialize(plan)).nodeParams["bus.fx2"]?.fxEffect?.params).toEqual({
      [MONO_DELAY_KEY]: 12000,
    });
  });

  // A version-1 document whose parameter map is a number or `true` reaches the migration
  // before the load-time repair that drops a non-object map, so the migration has to leave
  // it for that repair rather than reading it as a map.
  it("leaves a version-1 parameter map that is not an object to the load repair", () => {
    for (const params of [5, true]) {
      const plan = emptyPlan("URX44V");
      const legacy = JSON.stringify({
        ...JSON.parse(serialize(plan)),
        version: 1,
        nodeParams: { "bus.fx1": { fxEffect: { type: 0, params } } },
      });
      const loaded = deserialize(legacy);
      expect(loaded.nodeParams["bus.fx1"]?.fxEffect?.params, String(params)).toBe(params);
      expect(
        paramRangeProblems(loaded).map((p) => [p.node, p.where, p.key, p.action]),
        String(params),
      ).toContainEqual(["bus.fx1", "field", "params", "drop"]);
    }
  });

  it("keeps an already-qualified value and a key the saved family does not have", () => {
    const fx = { type: 0, params: { hpf: 9, revxHpf: 4, feedback: 20 } };
    migrateFxEffectParams(fx, 0, 1);
    expect(fx.params.revxHpf).toBe(4); // Rev-X's own value wins over the bare one
    expect(fx.params.feedback).toBe(20); // Rev-X has no Feedback Gain — left alone
  });

  it("seeds every default plan's FX parameters under its own family's keys", () => {
    for (const modelId of MODEL_IDS) {
      const plan = defaultPlan(modelId);
      for (const [nodeId, np] of Object.entries(plan.nodeParams)) {
        const fx = np.fxEffect;
        if (!fx) continue;
        const owned = new Set(fxParams(fx.type ?? 0).map((d) => d.key));
        const stray = Object.keys(fx.params ?? {}).filter((k) => !owned.has(k));
        expect([modelId, nodeId, stray]).toEqual([modelId, nodeId, []]);
      }
    }
  });
});

describe("fx-effect readback round-trip", () => {
  it("reads the type then the family slots into the plan", async () => {
    vi.resetModules();
    const table = new Map<string, number>([
      ["683:0:0", 768], // FX2 = Rev.R3 Hall
      ["685:0:7", 15], // reverbTime
      ["685:0:14", 54], // erRevBalance
    ]);
    // Every other Rev.R3 slot at its factory value: the read takes each through the control package, which
    // reads a 0 at the LPF as no value of it.
    const { fxParams: params } = await import("./fx-effect");
    for (const d of params(768)) if (!table.has(`685:0:${d.slot}`)) table.set(`685:0:${d.slot}`, d.def);
    vi.doMock("../platform", () => ({
      vdGet: vi.fn((id: number, x: number, y: number) => Promise.resolve(table.get(`${id}:${x}:${y}`) ?? 0)),
      vdGetStr: vi.fn(() => Promise.resolve("")),
    }));
    vi.doMock("./device-read", async (importOriginal) =>
      (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
    );
    const { applyDeviceState } = await import("./readback");
    const { getModel: gm } = await import("../../models");
    const { emptyPlan: ep } = await import("../plan");
    const plan = ep("URX44V");
    await applyDeviceState(gm("URX44V"), plan);
    const fx = plan.nodeParams["bus.fx2"]?.fxEffect;
    expect(fx?.type).toBe(768);
    expect(fx?.params?.reverbTime).toBe(15);
    expect(fx?.params?.erRevBalance).toBe(54);
    vi.doUnmock("../platform");
  });
});

// The join between what the loader REPORTS about a plan (a node and a key) and the address the
// write path sends it to. A caller adopting a normalised value has to ask whether the device
// confirmed that address, and the two halves name the value differently; without this the
// question could only be answered by rebuilding the addressing a second time.
describe("paramRangeAddrs", () => {
  const model = getModel("URX44V");

  it("names the address each reported value is written to", () => {
    const plan = emptyPlan("URX44V");
    const lpf = fxParams(1024).find((d) => d.key === "delayLpf")!;
    const hpf = fxParams(1024).find((d) => d.key === "delayHpf")!;
    // Two values out of their windows, at opposite ends, so the mapping is asked for an order
    // as well as for a pair.
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delayHpf: 999, delayLpf: 0 } } };
    const problems = paramRangeProblems(plan);
    expect(problems.map((p) => p.key)).toEqual(["delayHpf", "delayLpf"]);

    const cmds = planToCommands(model, plan);
    const at = (slot: number): number =>
      cmdAddr(cmds.find((c) => c.node === "bus.fx2" && c.name === "FX_EFFECT_PARAM" && c.y === slot)!);
    expect(paramRangeAddrs(model, plan, problems)).toEqual([at(hpf.slot), at(lpf.slot)]);
  });

  // Slots 1 and 2 of the effect array are written NOWHERE. No control of the unit's own
  // reaches either — its effect screen does not show them and the effect guide lists them for
  // none of the five types — so this app leaves what the unit holds there. Asked on both
  // channels and on every type either one offers, as an EQUALITY with the selected type's
  // descriptor slots: a plan that emitted nothing at all fails it, and so does one extra slot.
  it("writes the selected type's descriptor slots and nothing else, on either channel", () => {
    for (const [node, arrId, fxIndex] of [
      ["bus.fx1", 681, 0],
      ["bus.fx2", 685, 1],
    ] as const) {
      for (const opt of fxEffectTypes(fxIndex)) {
        const plan = emptyPlan("URX44V");
        plan.nodeParams[node] = { fxEffect: { type: opt.value } };
        const sent = planToCommands(model, plan)
          .filter((c) => c.paramId === arrId)
          .map((c) => c.y)
          .sort((a, b) => a - b);
        const laidOut = fxParams(opt.value)
          .map((d) => d.slot)
          .sort((a, b) => a - b);
        expect(laidOut.length, `${node} ${opt.label}: the type lays out no slot`).toBeGreaterThan(0);
        expect(sent, `${node} ${opt.label}`).toEqual(laidOut);
      }
    }
  });

  it("resolves the slot under the type the write path will use, not the one stored", () => {
    // 768 is Rev.R3 Hall, which FX2 offers and FX1 does not, so on FX1 the emit falls back to
    // that channel's factory type — and the key's slot is the fallback's, not the stored type's.
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx1"] = { fxEffect: { type: 768, params: { revxLpf: 0 } } };
    const problems = paramRangeProblems(plan).filter((p) => p.key === "revxLpf");
    expect(problems).toHaveLength(1);
    const slot = fxParams(0).find((d) => d.key === "revxLpf")!.slot;
    const cmds = planToCommands(model, plan);
    expect(paramRangeAddrs(model, plan, problems)).toEqual([
      cmdAddr(cmds.find((c) => c.node === "bus.fx1" && c.name === "FX_EFFECT_PARAM" && c.y === slot)!),
    ]);
  });

  it("answers undefined where the plan carries no such command", () => {
    // A node the model does not have: URX22 has one FX channel's worth of nodes and the plan
    // below names the other, so nothing is emitted for it and there is no address to name.
    const plan = emptyPlan("URX44V");
    expect(
      paramRangeAddrs(model, plan, [
        { reason: "paramRange", node: "bus.nonesuch", where: "params", key: "delayLpf", stored: 0, action: "drop" },
        { reason: "paramRange", node: "bus.fx2", where: "params", key: "notAKey", stored: 0, action: "drop" },
      ]),
    ).toEqual([undefined, undefined]);
  });
});

// The third layer of the ownership list. The screen locks the row and the MIDI catalogue
// refuses it; the writer has to skip it too, and that is not redundancy: the unit ACCEPTS a
// write to the delay-time slot while Sync is on and holds it, so re-sending the plan's copy
// takes the delay time off the note value and leaves Sync on with nothing driving it.
describe("what the writer sends while tempo Sync is on", () => {
  const arrSlots = (plan: Plan): number[] =>
    planToCommands(getModel("URX44V"), plan)
      .filter((c) => c.paramId === 685)
      .map((c) => c.y);

  const held = (sync: number): Plan => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delay: 5000, sync, bpm: 120, note: 9 } } };
    return plan;
  };

  it("leaves the delay-time slot to the unit while Sync is on", () => {
    expect(arrSlots(held(1)), "slot 6 is the unit's").not.toContain(6);
    // The note value is NOT skipped: the unit stores it while it is not reading it, and the
    // app is still its author — a different half of the same list.
    expect(arrSlots(held(1)), "slot 11 is still the app's").toContain(11);
  });

  it("sends it again once Sync is off", () => {
    expect(arrSlots(held(0)), "the positive control").toContain(6);
  });

  // …and the slot it stops SENDING is the slot it starts LISTENING to. The live layer builds
  // its notify registration out of the emitted set, so suppressing the write is also what
  // unsubscribes the address — and the unit announces every value it computes there. In
  // neither list, the recompute is announced to nobody: the plan keeps the number it had, the
  // screen prints it under a tag saying the value is the unit's, and the writer sends it back
  // the moment Sync goes off.
  //
  // Asked of both channels and both delay types, since each pairs a different array id with a
  // plan key of its own, and asked in BOTH Sync states — the two lists have to be exact
  // complements, or the address is either written while the unit owns it or unheard while it
  // does not.
  it.each([
    ["bus.fx1", 1024, 681, "delay"],
    ["bus.fx1", 1025, 681, "pingPongDelay"],
    ["bus.fx2", 1024, 685, "delay"],
    ["bus.fx2", 1025, 685, "pingPongDelay"],
  ] as const)("follows the computed delay time on %s, type %i", (node, type, arr, key) => {
    const model = getModel("URX44V");
    const planFor = (sync: number): Plan => {
      const p = emptyPlan("URX44V");
      p.nodeParams[node] = { fxEffect: { type, params: { [key]: 5000, sync, bpm: 120, note: 9 } } };
      return p;
    };
    const emits = (sync: number): boolean =>
      planToCommands(model, planFor(sync)).some((c) => c.paramId === arr && c.y === 6);
    const follows = (sync: number): boolean =>
      planToFollowOnlyAddrs(model, planFor(sync)).some((f) => f.param === arr && f.x === 0 && f.y === 6);

    expect(emits(1), "Sync on: not written").toBe(false);
    expect(follows(1), "Sync on: registered as a read-only follow").toBe(true);
    // The complement, which is what makes the pair a handover rather than two independent
    // opinions: with Sync off the app is the author again and has nothing to listen for.
    expect(emits(0), "Sync off: written").toBe(true);
    expect(follows(0), "Sync off: not a follow-only address").toBe(false);
  });

  // The follow entry has to name the node whose scoped read repairs it, or the notify is
  // indexed to nothing and the value it announced is dropped.
  it("indexes the followed slot to the FX channel that owns it", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.fx2"] = { fxEffect: { type: 1024, params: { delay: 5000, sync: 1, bpm: 120, note: 9 } } };
    const hit = planToFollowOnlyAddrs(getModel("URX44V"), plan).find((f) => f.param === 685 && f.y === 6);
    expect(hit?.node).toBe("bus.fx2");
    expect(hit?.name).toBe("FX_EFFECT_PARAM");
  });
});
