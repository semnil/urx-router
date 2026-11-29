// The device-I/O layers a control test mocks `../platform` under (`vi.mock("./device-write", …)`,
// `vi.mock("./device-read", …)`): every write — the control package's included — lands on the
// mocked `vdSet`, and every package read is the mocked `vdGet`'s raw decoded with the package's
// codec, so a pipeline under test reads the same whichever way a value goes. The package path
// itself is device-write.test.ts's.

import { PARAMS, PORT_REF_PARAM_IDS, REC_POINT_DEFAULT } from "./params";
import { PORT_REF_NONE } from "./vd";

/** `./device-write` with `deviceWrite` sending every write to the mocked `vdSet`. It is a spy, so a
 *  case can tell a write that went through the funnel from one sent around it. */
export async function writeThroughVdSet(
  actual: typeof import("./device-write"),
): Promise<typeof import("./device-write")> {
  const platform = await import("../platform");
  const { vi } = await import("vitest");
  return {
    ...actual,
    deviceWrite: vi.fn((c: Parameters<typeof actual.deviceWrite>[0], v: number) =>
      platform.vdSet(c.paramId, c.x, c.y, v),
    ),
    deviceWriteName: vi.fn((w: Parameters<typeof actual.deviceWriteName>[0], value: string) =>
      platform.vdSetStr(w.param, 0, w.y, value),
    ),
  };
}

/** `./device-read` with `deviceRead` reading the mocked `vdGet` and decoding it with the package's
 *  codec. A spy too, for the same reason as the write's. */
export async function readThroughVdGet(
  actual: typeof import("./device-read"),
): Promise<typeof import("./device-read")> {
  const platform = await import("../platform");
  const { decodeSetting } = await import("./package-setting");
  const { vi } = await import("vitest");
  return {
    ...actual,
    deviceRead: vi.fn(
      async (setting: Parameters<typeof actual.deviceRead>[0], paramId: number, x: number, y: number) => {
        const value = decodeSetting(setting, await platform.vdGet(paramId, x, y));
        if (value === undefined) throw new Error(`broker-bad-response: ${paramId}:${x}:${y}`);
        return value;
      },
    ),
    deviceReadName: vi.fn((_setting: Parameters<typeof actual.deviceReadName>[0], paramId: number, y: number) =>
      platform.vdGetStr(paramId, 0, y),
    ),
    // The mocked platform holds names as strings, so no channel reads as named by a preset.
    deviceReadHeldName: vi.fn(
      (
        _setting: Parameters<typeof actual.deviceReadHeldName>[0],
        paramId: number,
        y: number,
      ): ReturnType<typeof actual.deviceReadHeldName> => platform.vdGetStr(paramId, 0, y),
    ),
  };
}

/** What a fake unit answers at an address nothing wrote, where 0 is not a value the unit holds:
 *  a port ref (the catalog's canonical set) answers the broker's "nothing selected" sentinel, which
 *  the readback decodes to no wire, where a raw 0 would decode to a real port and fabricate a
 *  routing wire (the stereo sources 209 / 210 and the SD recorder's 736 among them); a stereo
 *  channel's Rec Point answers PRE FADER, since a stereo channel has only PRE EQ and PRE FADER and
 *  the control package reads any other raw as an invalid response; 0 elsewhere. */
export function unwrittenRaw(paramId: number): number {
  if (PORT_REF_PARAM_IDS.has(paramId)) return PORT_REF_NONE;
  return paramId === PARAMS.REC_POINT_STEREO.id ? REC_POINT_DEFAULT : 0;
}
