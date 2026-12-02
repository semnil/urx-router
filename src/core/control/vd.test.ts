import { describe, expect, it } from "vitest";
import { LEVEL_MAX_DB, LEVEL_MIN_DB, LEVEL_OFF_DB } from "../plan";
import { INSERT_FX_NONE, normalizeInsertFx } from "./params";
import {
  A_GAIN_MAX_DB,
  D_GAIN_MIN_DB,
  EQ_FREQ_MAX_HZ,
  EQ_FREQ_MIN_HZ,
  EQ_GAIN_MAX_DB,
  EQ_GAIN_MIN_DB,
  EQ_Q_MAX,
  EQ_Q_MIN,
  VD_LEVEL_MAX,
  VD_LEVEL_OFF,
  VD_PAN_MAX,
  boolToVd,
  eqFreqToVd,
  eqGainToVd,
  gainToVd,
  levelToVd,
  panToVd,
  qToVd,
  tagPortRef,
  vdToEqFreq,
  vdToEqGain,
  vdToGain,
  vdToLevel,
  vdToPan,
  vdToPortRef,
  vdToQ,
  DELAY_TIME_MIN_MS,
  DELAY_TIME_MAX_MS,
  delayTimeToVd,
  vdToDelayTime,
  PHONES_LEVEL_MIN,
  PHONES_LEVEL_MAX,
  phonesLevelToVd,
  vdToPhonesLevel,
  GATE_RANGE_OFF_DB,
  gateRangeToVd,
  vdToGateRange,
  freqToVd,
  vdToFreq,
  hpfFreqStop,
  hpfFreqLinkWritable,
  HPF_FREQ_STOPS_HZ,
} from "./vd";

describe("level encoding (shared by faders, sends and the monitor)", () => {
  it("treats below the -96 floor as the off sentinel", () => {
    expect(levelToVd(LEVEL_OFF_DB)).toBe(VD_LEVEL_OFF); // -96.5 (-∞ notch)
    expect(levelToVd(LEVEL_MIN_DB - 10)).toBe(VD_LEVEL_OFF);
    expect(levelToVd(LEVEL_MIN_DB)).toBe(LEVEL_MIN_DB * 100); // -96.0 is a real value (-9600)
  });

  it("maps dB to centi-dB", () => {
    expect(levelToVd(0)).toBe(0);
    expect(levelToVd(-6)).toBe(-600);
    expect(levelToVd(0.4)).toBe(40);
  });

  it("clamps to the device ceiling", () => {
    expect(levelToVd(LEVEL_MAX_DB)).toBe(VD_LEVEL_MAX);
    expect(levelToVd(999)).toBe(VD_LEVEL_MAX);
  });

  it("round-trips through vdToLevel", () => {
    expect(vdToLevel(levelToVd(LEVEL_MIN_DB))).toBe(LEVEL_MIN_DB);
    expect(vdToLevel(0)).toBe(0);
    expect(vdToLevel(VD_LEVEL_OFF)).toBe(LEVEL_OFF_DB); // off sentinel → -∞ notch
  });
});

// A value read from the unit is diffed against what the plan re-encodes it to, so a raw that does
// not come back as itself after a decode is a write the next flush sends over the unit's own value.
describe("every raw in a codec's range re-encodes to itself", () => {
  const sweep = (lo: number, hi: number, encode: (v: number) => number, decode: (r: number) => number): number[] => {
    const broken: number[] = [];
    for (let r = lo; r <= hi; r++) if (encode(decode(r)) !== r) broken.push(r);
    return broken;
  };

  it("level", () => {
    expect(sweep(LEVEL_MIN_DB * 100, VD_LEVEL_MAX, levelToVd, vdToLevel)).toEqual([]);
  });

  it("EQ band gain", () => {
    expect(sweep(EQ_GAIN_MIN_DB * 100, EQ_GAIN_MAX_DB * 100, eqGainToVd, vdToEqGain)).toEqual([]);
  });

  it("EQ band Q", () => {
    expect(sweep(EQ_Q_MIN * 100, EQ_Q_MAX * 100, qToVd, vdToQ)).toEqual([]);
  });
});

describe("GATE range encoding (param 30: -∞ notch below the -72 dB floor)", () => {
  it("maps the -∞ notch to the off sentinel and dB to centi-dB", () => {
    expect(gateRangeToVd(GATE_RANGE_OFF_DB)).toBe(VD_LEVEL_OFF); // -73 (-∞) → off
    expect(gateRangeToVd(GATE_RANGE_OFF_DB - 10)).toBe(VD_LEVEL_OFF);
    expect(gateRangeToVd(-72)).toBe(-7200); // the deepest finite step
    expect(gateRangeToVd(-56)).toBe(-5600);
    expect(gateRangeToVd(0)).toBe(0);
  });

  it("reads the off sentinel (and anything below -72 dB) back as the -∞ notch", () => {
    expect(vdToGateRange(VD_LEVEL_OFF)).toBe(GATE_RANGE_OFF_DB); // -32768 → -∞
    expect(vdToGateRange(-10000)).toBe(GATE_RANGE_OFF_DB); // below -72 dB → -∞
    expect(vdToGateRange(-7200)).toBe(-72);
    expect(vdToGateRange(0)).toBe(0);
  });

  it("round-trips both the -∞ notch and finite values", () => {
    expect(vdToGateRange(gateRangeToVd(GATE_RANGE_OFF_DB))).toBe(GATE_RANGE_OFF_DB);
    expect(vdToGateRange(gateRangeToVd(-72))).toBe(-72);
    expect(vdToGateRange(gateRangeToVd(-56))).toBe(-56);
  });
});

describe("pan encoding (device L63 – C – R63, 1:1)", () => {
  it("maps center and extremes", () => {
    expect(panToVd(0)).toBe(0);
    expect(panToVd(VD_PAN_MAX)).toBe(VD_PAN_MAX); // R63
    expect(panToVd(-VD_PAN_MAX)).toBe(-VD_PAN_MAX); // L63
  });

  it("clamps out-of-range input", () => {
    expect(panToVd(250)).toBe(VD_PAN_MAX);
    expect(panToVd(-250)).toBe(-VD_PAN_MAX);
  });

  it("round-trips", () => {
    expect(vdToPan(panToVd(0))).toBe(0);
    expect(vdToPan(VD_PAN_MAX)).toBe(VD_PAN_MAX);
  });
});

describe("HA gain encoding", () => {
  it("maps dB to centi-dB", () => {
    expect(gainToVd(0)).toBe(0);
    expect(gainToVd(-8)).toBe(-800);
    expect(gainToVd(70)).toBe(7000); // A.Gain max
    expect(gainToVd(-24)).toBe(-2400); // D.Gain min
  });

  it("clamps to the union of the analog/digital ranges", () => {
    expect(gainToVd(D_GAIN_MIN_DB - 10)).toBe(D_GAIN_MIN_DB * 100);
    expect(gainToVd(A_GAIN_MAX_DB + 10)).toBe(A_GAIN_MAX_DB * 100);
  });

  it("round-trips through vdToGain", () => {
    expect(vdToGain(gainToVd(-8))).toBe(-8);
    expect(vdToGain(2400)).toBe(24);
  });
});

describe("bool", () => {
  it("encodes on/off", () => {
    expect(boolToVd(true)).toBe(1);
    expect(boolToVd(false)).toBe(0);
  });
});

describe("EQ band encoding", () => {
  it("maps frequency to 0.1 Hz units and clamps the 20 Hz..20 kHz range", () => {
    expect(eqFreqToVd(1000)).toBe(10000);
    expect(eqFreqToVd(EQ_FREQ_MIN_HZ)).toBe(EQ_FREQ_MIN_HZ * 10); // 200
    expect(eqFreqToVd(EQ_FREQ_MAX_HZ)).toBe(EQ_FREQ_MAX_HZ * 10); // 200000
    expect(eqFreqToVd(5)).toBe(EQ_FREQ_MIN_HZ * 10); // below floor
    expect(eqFreqToVd(40000)).toBe(EQ_FREQ_MAX_HZ * 10); // above ceiling
  });

  // The sixty stops of the 1.5 knob, spelled out here rather than derived, so a table built
  // from the wrong grade of the series is a difference and not an agreement.
  const HPF_STOPS = [
    20, 21.2, 22.4, 23.6, 25, 26.5, 28, 30, 31.5, 33.5, 35.5, 37.5, 40, 42.5, 45, 47.5, 50, 53, 56, 60, 63, 67, 71, 75,
    80, 85, 90, 95, 100, 106, 112, 118, 125, 132, 140, 150, 160, 170, 180, 190, 200, 212, 224, 236, 250, 265, 280, 300,
    315, 335, 355, 375, 400, 425, 450, 475, 500, 530, 560, 600,
  ];

  it("holds the HPF frequency on the sixty stops of the unit's knob", () => {
    expect(HPF_FREQ_STOPS_HZ).toEqual(HPF_STOPS);
    // Every stop is a whole number of the broker's 0.1 Hz, and survives the round trip.
    for (const hz of HPF_STOPS) {
      expect(Number.isInteger(hz * 10), String(hz)).toBe(true);
      expect(freqToVd(hz), String(hz)).toBe(hz * 10);
      expect(vdToFreq(freqToVd(hz)), String(hz)).toBe(hz);
    }
  });

  it("reads an HPF frequency between two stops as the nearest stop", () => {
    // 120 Hz, a detent of the earlier firmware, is between 118 and 125.
    expect(vdToFreq(1200)).toBe(118);
    expect(vdToFreq(410)).toBe(40);
    expect(vdToFreq(430)).toBe(42.5);
    // Outside the knob's range, the end stop.
    expect(vdToFreq(0)).toBe(20);
    expect(vdToFreq(90000)).toBe(600);
    expect(hpfFreqStop(119)).toBe(118);
    expect(hpfFreqStop(122)).toBe(125);
    for (const value of [NaN, Infinity, -Infinity]) expect(hpfFreqStop(value)).toBe(20);
  });

  it("reads an HPF frequency outside the link's write window as it stands", () => {
    expect(vdToFreq(6000)).toBe(600);
    expect(vdToFreq(200)).toBe(20);
    expect(vdToFreq(2500)).toBe(250);
  });

  it("names the HPF frequencies the control link takes a write for: 40 to 120 Hz", () => {
    expect(HPF_STOPS.filter(hpfFreqLinkWritable)).toEqual([
      40, 42.5, 45, 47.5, 50, 53, 56, 60, 63, 67, 71, 75, 80, 85, 90, 95, 100, 106, 112, 118,
    ]);
    expect(hpfFreqLinkWritable(37.5)).toBe(false);
    expect(hpfFreqLinkWritable(125)).toBe(false);
  });

  it("round-trips frequency through vdToEqFreq", () => {
    expect(vdToEqFreq(eqFreqToVd(1000))).toBe(1000);
    expect(vdToEqFreq(eqFreqToVd(EQ_FREQ_MIN_HZ))).toBe(EQ_FREQ_MIN_HZ);
    expect(vdToEqFreq(eqFreqToVd(EQ_FREQ_MAX_HZ))).toBe(EQ_FREQ_MAX_HZ);
  });

  // The unit holds a frequency between whole Hz as written; read off it and sent back unedited, it is the same raw.
  it("keeps the 0.1 Hz a frequency is held at, and sends it back as it was", () => {
    for (const raw of [201, 10004, 10005, 10009, 199999]) expect(eqFreqToVd(vdToEqFreq(raw)), String(raw)).toBe(raw);
    expect([vdToEqFreq(199), vdToEqFreq(200001)]).toEqual([EQ_FREQ_MIN_HZ, EQ_FREQ_MAX_HZ]);
  });

  it("maps Q to ×100 and clamps the 0.50..16.00 range", () => {
    expect(qToVd(1)).toBe(100);
    expect(qToVd(EQ_Q_MIN)).toBe(EQ_Q_MIN * 100); // 50
    expect(qToVd(EQ_Q_MAX)).toBe(EQ_Q_MAX * 100); // 1600
    expect(qToVd(0.1)).toBe(EQ_Q_MIN * 100);
    expect(qToVd(99)).toBe(EQ_Q_MAX * 100);
  });

  it("round-trips Q through vdToQ", () => {
    expect(vdToQ(qToVd(1))).toBe(1);
    expect(vdToQ(qToVd(EQ_Q_MIN))).toBe(EQ_Q_MIN);
    expect(vdToQ(qToVd(EQ_Q_MAX))).toBe(EQ_Q_MAX);
  });

  it("maps gain to centi-dB and clamps the ±18 dB range", () => {
    expect(eqGainToVd(3)).toBe(300);
    expect(eqGainToVd(EQ_GAIN_MIN_DB)).toBe(EQ_GAIN_MIN_DB * 100); // -1800
    expect(eqGainToVd(EQ_GAIN_MAX_DB)).toBe(EQ_GAIN_MAX_DB * 100); // 1800
    expect(eqGainToVd(-50)).toBe(EQ_GAIN_MIN_DB * 100);
    expect(eqGainToVd(50)).toBe(EQ_GAIN_MAX_DB * 100);
  });

  it("round-trips gain through vdToEqGain", () => {
    expect(vdToEqGain(eqGainToVd(3))).toBe(3);
    expect(vdToEqGain(eqGainToVd(EQ_GAIN_MIN_DB))).toBe(EQ_GAIN_MIN_DB);
    expect(vdToEqGain(eqGainToVd(EQ_GAIN_MAX_DB))).toBe(EQ_GAIN_MAX_DB);
  });
});

describe("port-ref encoding", () => {
  it("tags a port with the high bit and strips it on decode", () => {
    // The streaming-source selector stores the port with bit 31 set.
    expect(tagPortRef(256)).toBe((0x80000000 | 256) >>> 0);
    expect(vdToPortRef(tagPortRef(256))).toBe(256);
    expect(vdToPortRef(tagPortRef(0))).toBe(0);
  });

  it("decodes an untagged (raw) port unchanged", () => {
    // USB-output / monitor / ducker selectors store the port raw, no tag bit.
    expect(vdToPortRef(3)).toBe(3);
    expect(vdToPortRef(256)).toBe(256);
  });

  it("decodes the none sentinel to null", () => {
    expect(vdToPortRef(0xffffffff)).toBeNull();
  });
});

describe("insert-FX normalization", () => {
  it("maps the uint32 none sentinel to the table's No Effect (-1)", () => {
    expect(normalizeInsertFx(0xffffffff)).toBe(INSERT_FX_NONE);
    expect(INSERT_FX_NONE).toBe(-1);
  });

  it("leaves a real effect value unchanged", () => {
    expect(normalizeInsertFx(257)).toBe(257); // Crunch
    expect(normalizeInsertFx(1792)).toBe(1792); // M.B.Comp
  });
});

describe("STREAMING DELAY time encoding (param 708, ms×100)", () => {
  it("encodes ms to broker centi-ms", () => {
    expect(delayTimeToVd(DELAY_TIME_MIN_MS)).toBe(100); // 1.00 ms = 100
    expect(delayTimeToVd(100)).toBe(10000); // 100.00 ms = 10000
    expect(delayTimeToVd(DELAY_TIME_MAX_MS)).toBe(100000); // 1000.00 ms = 100000
  });

  it("decodes broker centi-ms to ms", () => {
    expect(vdToDelayTime(100)).toBe(DELAY_TIME_MIN_MS);
    expect(vdToDelayTime(10000)).toBe(100);
    expect(vdToDelayTime(100000)).toBe(DELAY_TIME_MAX_MS);
  });

  it("clamps to the 1.00 … 1000.00 ms range", () => {
    expect(delayTimeToVd(0)).toBe(DELAY_TIME_MIN_MS * 100); // below floor
    expect(delayTimeToVd(5000)).toBe(DELAY_TIME_MAX_MS * 100); // above ceiling
    expect(vdToDelayTime(0)).toBe(DELAY_TIME_MIN_MS); // device default reads as 1.00 ms
  });
});

describe("PHONES level encoding (param 725, 0.0..10.0 scale ×10)", () => {
  it("encodes the 0.0..10.0 scale to broker raw (×10)", () => {
    expect(phonesLevelToVd(PHONES_LEVEL_MIN)).toBe(0); // 0.0 = 0
    expect(phonesLevelToVd(2)).toBe(20); // 2.0 = 20 (factory default)
    expect(phonesLevelToVd(PHONES_LEVEL_MAX)).toBe(100); // 10.0 = 100
  });

  it("decodes broker raw to the 0.0..10.0 scale", () => {
    expect(vdToPhonesLevel(0)).toBe(PHONES_LEVEL_MIN);
    expect(vdToPhonesLevel(20)).toBe(2);
    expect(vdToPhonesLevel(100)).toBe(PHONES_LEVEL_MAX);
  });

  it("clamps to the 0.0..10.0 range", () => {
    expect(phonesLevelToVd(-5)).toBe(PHONES_LEVEL_MIN * 10);
    expect(phonesLevelToVd(50)).toBe(PHONES_LEVEL_MAX * 10);
  });
});
