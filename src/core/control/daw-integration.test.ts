import { describe, expect, it, vi } from "vitest";

// The read and the write land on the mocked platform through the control package's path (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn(), vdSet: vi.fn(), vdGetStr: vi.fn(), vdSetStr: vi.fn() }));

import { vdGet, vdSet } from "../platform";
import { deviceWrite } from "./device-write";
import {
  dawIntegrationNotifyAddrs,
  decodeIntegrationSend,
  encodeIntegrationSend,
  integrationGlassValues,
  integrationSlotAt,
  mergeIntegrationRead,
  readDawIntegration,
  withIntegrationNotify,
  writeIntegrationSend,
  type DawIntegration,
} from "./daw-integration";

// Read and written through the control package: a send that names neither MIX bus fails the read, and a send goes
// out as the package's setting of its FX bus.
describe("SETUP > Software Integration through the control package", () => {
  const unit = (at: Record<number, number>): void => {
    vi.mocked(vdGet).mockImplementation(async (id) => at[id] ?? 0);
  };

  it("reads whether a DAW holds the unit and each send", async () => {
    unit({ 816: 7, 879: 290, 880: 288 });
    expect(await readDawIntegration("URX44V")).toEqual({ active: true, fx1Send: "MIX 2", fx2Send: "MIX 1" });
    unit({ 816: 0, 879: 288, 880: 288 });
    expect((await readDawIntegration("URX22")).active).toBe(false);
  });

  it.each([
    [879, 289],
    [880, 0],
  ])("fails the read on a send at %i that names neither MIX bus (%i)", async (at, raw) => {
    unit({ 816: 1, 879: 288, 880: 290, [at]: raw });
    await expect(readDawIntegration("URX44V")).rejects.toThrow(`broker-bad-response: ${at}:0:0`);
  });

  it("writes a send as its FX bus's package setting", async () => {
    vi.mocked(vdSet).mockResolvedValue(undefined);
    vi.mocked(deviceWrite).mockClear();
    await writeIntegrationSend("URX44V", "fx2Send", 288);
    expect(vi.mocked(deviceWrite).mock.calls).toEqual([
      [
        {
          paramId: 880,
          x: 0,
          y: 0,
          setting: { model: "URX44V", id: "integration.post-fader-source", target: { bus: "fx-2" } },
        },
        288,
      ],
    ]);
    expect(vi.mocked(vdSet).mock.calls).toEqual([[880, 0, 0, 288]]);
  });
});

const OFF: DawIntegration = { active: false, fx1Send: "MIX 1", fx2Send: "MIX 1" };

describe("SETUP > Software Integration (816 / 879 / 880)", () => {
  it("decodes the value the unit holds for each bus, and encodes it back", () => {
    for (const [send, raw] of [
      ["MIX 1", 288],
      ["MIX 2", 290],
    ] as const) {
      expect(decodeIntegrationSend(raw)).toBe(send);
      expect(encodeIntegrationSend(send)).toBe(raw);
    }
    for (const raw of [0, 256, 289, 291, 4294967295]) expect(decodeIntegrationSend(raw), String(raw)).toBeNull();
    expect(encodeIntegrationSend("MIX 3")).toBeNull();
  });

  it("takes any value but 0 at 816 as a DAW holding the unit, and each send at its own address", () => {
    expect(withIntegrationNotify(OFF, 816, 2)?.active).toBe(true);
    expect(withIntegrationNotify(OFF, 816, 1)?.active).toBe(true);
    expect(withIntegrationNotify({ ...OFF, active: true }, 816, 0)?.active).toBe(false);
    expect(withIntegrationNotify(OFF, 879, 290)).toEqual({ ...OFF, fx1Send: "MIX 2" });
    expect(withIntegrationNotify(OFF, 880, 290)).toEqual({ ...OFF, fx2Send: "MIX 2" });
    expect(withIntegrationNotify(OFF, 817, 1), "the operation mode is another param").toBeNull();
    expect(dawIntegrationNotifyAddrs()).toEqual([
      [816, 0, 0],
      [879, 0, 0],
      [880, 0, 0],
    ]);
  });

  it("takes a read value by value, keeping each value that changed while the read was out", () => {
    const held: DawIntegration = { active: true, fx1Send: "MIX 1", fx2Send: "MIX 2" };
    const read: DawIntegration = { active: false, fx1Send: "MIX 2", fx2Send: "MIX 1" };
    expect(mergeIntegrationRead(held, read, new Set())).toEqual(read);
    expect(mergeIntegrationRead(held, read, new Set(["fx2Send"]))).toEqual({ ...read, fx2Send: "MIX 2" });
    expect(mergeIntegrationRead(held, read, new Set(["active"]))).toEqual({ ...read, active: true });
    expect(mergeIntegrationRead(null, read, new Set(["active"])), "nothing held to keep").toEqual(read);
  });

  it("names whether a DAW holds the unit and each send by the glass's path, and shows no send it could not decode", () => {
    expect([...integrationGlassValues({ active: true, fx1Send: "MIX 2", fx2Send: null })]).toEqual([
      ["setup.integration.daw", true],
      ["setup.integration.fx1Send", "MIX 2"],
    ]);
    expect(integrationGlassValues({ active: false, fx1Send: null, fx2Send: null }).get("setup.integration.daw")).toBe(
      false,
    );
    expect(integrationSlotAt("setup.integration.fx1Send")).toBe("fx1Send");
    expect(integrationSlotAt("setup.integration.fx2Send")).toBe("fx2Send");
    expect(integrationSlotAt("setup.integration")).toBeNull();
  });
});
