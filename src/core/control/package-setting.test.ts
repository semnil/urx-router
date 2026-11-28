// The control package's codec for the input stage, as the router keeps the raw value beside a
// command: what a raw decodes to, what the package writes for a value, and whether a raw the unit
// holds is one the package writes back as it is.
import { describe, expect, it } from "vitest";
import { decodeInput, plannedOf, plannedValue, rawOf, writesBackAsIs } from "./package-setting";
import type { PackageSetting } from "./package-setting";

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
