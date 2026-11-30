import { describe, expect, it, vi } from "vitest";

// The read and the write land on the mocked platform through the control package's path (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn(), vdSet: vi.fn(), vdGetStr: vi.fn(), vdSetStr: vi.fn() }));

import { getModel } from "../../models";
import { vdGet, vdSet } from "../platform";
import { SAMPLE_RATES } from "../constraints";
import { deviceWrite } from "./device-write";
import { decodeSendsTarget, encodeSendsTarget, readSendsTarget, writeSendsTarget } from "./sends-target";

const MODELS = ["URX22", "URX44", "URX44V"] as const;
const UNIT: Record<string, number> = { ST: 0, FX1: 16, FX2: 17, MIX1: 32, MIX2: 34 };

// Read and written through the control package: a value off its five destinations fails the read, and a write goes
// out as the package's setting.
describe("HOME's [Sends] destination through the control package", () => {
  const model = getModel("URX44V");

  it("reads each destination the unit holds, and refuses any other value", async () => {
    for (const raw of Object.values(UNIT)) {
      vi.mocked(vdGet).mockResolvedValue(raw);
      expect(await readSendsTarget(model)).toBe(raw);
    }
    for (const raw of [1, 18, 33, 256]) {
      vi.mocked(vdGet).mockResolvedValue(raw);
      await expect(readSendsTarget(model), String(raw)).rejects.toThrow("broker-bad-response: 763:0:0");
    }
  });

  it("writes a destination as the package's setting", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    vi.mocked(deviceWrite).mockClear();
    await writeSendsTarget(model, UNIT.MIX2!);
    expect(vi.mocked(deviceWrite).mock.calls).toEqual([
      [{ paramId: 763, x: 0, y: 0, setting: { model: "URX44V", id: "panel.sends-target", target: {} } }, 34],
    ]);
  });
});

describe("HOME's [Sends] destination (763)", () => {
  it("decodes the value the unit holds for each destination, and encodes it back", () => {
    for (const id of MODELS) {
      const model = getModel(id);
      for (const [target, raw] of Object.entries(UNIT)) {
        expect(decodeSendsTarget(model, raw), `${id} ${raw}`).toBe(target);
        expect(encodeSendsTarget(model, target, 48000), `${id} ${target}`).toBe(raw);
      }
    }
  });

  it("names nothing for a value no destination packs to", () => {
    const model = getModel("URX44V");
    for (const raw of [1, 2, 18, 33, 35, 48, 255, -1]) expect(decodeSendsTarget(model, raw), String(raw)).toBeNull();
    expect(encodeSendsTarget(model, "MIX3", 48000)).toBeNull();
  });

  it("does not hand the unit FX 2 above 96 kHz, and hands it every other destination at every rate", () => {
    const model = getModel("URX44V");
    for (const rate of SAMPLE_RATES) {
      expect(encodeSendsTarget(model, "FX2", rate), String(rate)).toBe(rate > 96000 ? null : 17);
      for (const target of ["ST", "FX1", "MIX1", "MIX2"])
        expect(encodeSendsTarget(model, target, rate), `${target} ${rate}`).toBe(UNIT[target]);
    }
  });
});
