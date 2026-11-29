// The device-I/O layers a control test mocks `../platform` under (`vi.mock("./device-write", …)`,
// `vi.mock("./device-read", …)`): every write — the control package's included — lands on the
// mocked `vdSet`, and every package read is the mocked `vdGet`'s raw decoded with the package's
// codec, so a pipeline under test reads the same whichever way a value goes. The package path
// itself is device-write.test.ts's.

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
  };
}
