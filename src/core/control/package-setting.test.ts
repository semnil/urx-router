// The control package's codec for the input stage and the basic channel controls, as the router
// keeps the raw value beside a command: what a raw decodes to, what the package writes for a value,
// and whether a raw the unit holds is one the package writes back as it is.
import { describe, expect, it } from "vitest";
import {
  decodeInput,
  decodeSetting,
  encodeSetting,
  plannedOf,
  plannedValue,
  rawOf,
  valueOfRaw,
  writesBackAsIs,
} from "./package-setting";
import type { PackageSetting } from "./package-setting";
import { mixerChannelOf } from "./input-targets";

const gain: PackageSetting = { model: "URX44V", id: "input.gain", target: { input: 3 } };
const source: PackageSetting = { model: "URX44V", id: "source.gain", target: { source: "aux" } };
const phantom: PackageSetting = { model: "URX44V", id: "input.phantom", target: { input: 3 } };

describe("decodeInput", () => {
  it("decodes a gain in centi-dB within its range, and refuses one outside it", () => {
    expect(decodeInput("input.gain", -800)).toBe(-8);
    expect(decodeInput("input.gain", 7000)).toBe(70);
    expect(decodeInput("input.gain", -750)).toBe(-7.5);
    expect(decodeInput("input.gain", 7100)).toBeUndefined();
    expect(decodeInput("source.gain", 2400)).toBe(24);
    expect(decodeInput("source.gain", 2500)).toBeUndefined();
    expect(decodeInput("input.gain", 0.5)).toBeUndefined();
  });

  it("decodes a switch as 1 / 0 exactly", () => {
    expect(decodeInput("input.phantom", 1)).toBe(true);
    expect(decodeInput("input.hi-z", 0)).toBe(false);
    expect(decodeInput("input.clip-safe", 2)).toBeUndefined();
  });
});

describe("plannedValue", () => {
  it("writes a gain in whole dB, a half-dB tie rounding down", () => {
    expect(plannedValue(gain, 12.5)).toBe(12);
    expect(plannedValue(gain, -0.5)).toBe(-1);
    expect(plannedValue(source, 2.6)).toBe(3);
    expect(plannedValue(phantom, true)).toBe(true);
  });

  it("refuses a gain outside its range", () => {
    expect(() => plannedValue(gain, 71)).toThrow();
  });
});

describe("writesBackAsIs", () => {
  it("says whether the package would write the unit's raw back as it is", () => {
    expect(writesBackAsIs(gain, 1200)).toBe(true);
    expect(writesBackAsIs(gain, 1250)).toBe(false);
    expect(writesBackAsIs(source, -250)).toBe(false);
    expect(writesBackAsIs(phantom, 1)).toBe(true);
  });

  it("answers no for a raw the package would refuse to write at all", () => {
    expect(writesBackAsIs(gain, 9000)).toBe(false);
  });

  it("round-trips a raw through the plan value it stands for", () => {
    expect(rawOf("input.gain", plannedOf("input.gain", -750))).toBe(-750);
    expect(rawOf("input.phantom", plannedOf("input.phantom", 1))).toBe(1);
  });
});

describe("the basic channel controls", () => {
  const at = (id: PackageSetting["id"], channel: number, side?: "left" | "right"): PackageSetting => ({
    model: "URX44V",
    id,
    target: side ? { channel, side } : { channel },
  });

  it("encode each value the way the package decodes it, and back", () => {
    for (const [setting, value] of [
      [at("channel.on", 1), true],
      [at("channel.on", 5), false],
      [at("channel.fader", 1), -12.5],
      [at("channel.fader", 1), "-inf"],
      [at("channel.fader", 7), 10],
      [at("channel.pan", 3), -63],
      [at("channel.polarity", 1), "inverted"],
      [at("channel.polarity", 5, "right"), "normal"],
      [at("channel.pan-mode", 3), "balance"],
      [at("channel.color", 2), "off"],
      [at("channel.rec-point", 1), "pre-gate"],
      [at("channel.rec-point", 9), "pre-eq"],
      [at("channel.stereo-assign", 11), true],
      [at("channel.stereo-link", 1), true],
    ] as const) {
      const raw = encodeSetting(setting, value);
      expect(decodeSetting(setting, raw), `${setting.id} ${String(value)}`).toBe(value);
      expect(valueOfRaw(setting, raw)).toBe(value);
    }
  });

  it("refuse a raw outside what the channel takes", () => {
    // A stereo channel has only PRE EQ and PRE FADER; a mono one all five stages.
    expect(decodeSetting(at("channel.rec-point", 5), 0)).toBeUndefined();
    expect(decodeSetting(at("channel.rec-point", 1), 0)).toBe("pre-gate");
    expect(decodeSetting(at("channel.on", 1), 2)).toBeUndefined();
    expect(decodeSetting(at("channel.pan", 1), 64)).toBeUndefined();
    expect(decodeSetting(at("channel.fader", 1), 1001)).toBeUndefined();
    expect(decodeSetting(at("channel.color", 1), 11)).toBeUndefined();
    expect(() => valueOfRaw(at("channel.rec-point", 5), 0)).toThrow(/no value for raw 0/);
  });

  it("refuse to encode a value the setting has no raw for", () => {
    expect(() => encodeSetting(at("channel.rec-point", 5), "pre-gate")).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.pan-mode", 1), "bal")).toThrow(/no raw value/);
    // A value of the wrong kind for its rule: a switch given a number, a level a word, a choice a
    // number, a name (a text rule, not a numeric one) anything.
    expect(() => encodeSetting(at("channel.on", 1), 1)).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.fader", 1), "loud")).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.color", 1), 3)).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.name", 1), "Vox")).toThrow(/no raw value/);
  });

  // A raw that is no integer is no raw value of any setting; a setting or a channel the package
  // has no rule for is a fault of the caller, not a value to guess at.
  it("refuse a raw that is no integer, and a setting or channel the package has nothing for", () => {
    expect(decodeSetting(at("channel.fader", 1), 0.5)).toBeUndefined();
    expect(decodeSetting(at("channel.fader", 1), Number.NaN)).toBeUndefined();
    const unknown = { ...at("channel.on", 1), id: "channel.unknown" } as unknown as PackageSetting;
    expect(() => decodeSetting(unknown, 0)).toThrow(/no package decoder/);
    expect(() => encodeSetting(at("channel.rec-point", 99), "pre-eq")).toThrow(/no channel\.rec-point rule/);
  });

  it("plan a fader on its 0.01 dB grid and a pan on whole steps, a tie rounding down", () => {
    expect(plannedValue(at("channel.fader", 1), 0.005)).toBe(0);
    expect(plannedValue(at("channel.fader", 1), -0.005)).toBe(-0.01);
    expect(plannedValue(at("channel.pan", 1), 0.5)).toBe(0);
    expect(plannedValue(at("channel.pan", 1), -0.5)).toBe(-1);
    expect(() => plannedValue(at("channel.fader", 1), 10.5)).toThrow();
  });
});

// A command for a mixer channel goes through the package with that channel's number; any other node
// is a caller's fault, named rather than written around the package.
describe("mixerChannelOf", () => {
  it("gives a mixer channel's number and refuses any other node", () => {
    expect(mixerChannelOf("ch3")).toBe(3);
    expect(mixerChannelOf("ch_5_6")).toBe(5);
    expect(() => mixerChannelOf("bus.mix1")).toThrow("bus.mix1 is no mixer channel");
  });
});
