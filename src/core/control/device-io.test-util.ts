// The device-I/O layers a control test mocks `../platform` under (`vi.mock("./device-write", …)`,
// `vi.mock("./device-read", …)`): every write — the control package's included — lands on the
// mocked `vdSet`, and every package read is the mocked `vdGet`'s raw decoded with the package's
// codec, so a pipeline under test reads the same whichever way a value goes. The package path
// itself is device-write.test.ts's.

import { PARAMS, PORT_REF_PARAM_IDS, REC_POINT_DEFAULT } from "./params";
import { factoryRawAt, PROCESSING_FACTORY_TEXT } from "./processing-factory.test-util";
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

/** `./device-read` with `deviceRead` reading the mocked `vdGet` — the mocked `vdGetStr` for a string
 *  setting, the SSMCS preset — and decoding it with the package's codec. A spy too, for the same
 *  reason as the write's. */
export async function readThroughVdGet(
  actual: typeof import("./device-read"),
): Promise<typeof import("./device-read")> {
  const platform = await import("../platform");
  const { decodeSetting, ruleFor, textOfSetting, valueOfText } = await import("./package-setting");
  const { vi } = await import("vitest");
  type Setting = Parameters<typeof actual.deviceRead>[0];
  const isText = (setting: Setting): boolean => ruleFor(setting).kind === "text-index";
  // As the package's read fails on an invalid response: a reading the setting refuses.
  const bad = (paramId: number, x: number, y: number): Error =>
    new actual.RefusedReadingError(undefined, `broker-bad-response: ${paramId}:${x}:${y}`);
  const { fxContextSlot, fxEffectOf, insertEffectOf, isEffectParameterSetting } = await import("./effect-setting");
  // The control package reads an effect parameter only under its holder's selector naming the effect: a read under
  // another effect is refused before the value is read (`EffectNotHeldError`), as the package's check refuses it.
  const effectHeld = async (setting: Setting): Promise<boolean> => {
    const target = setting.target as { channel?: number; bus?: string; effect: string };
    if (setting.id === "channel.insert-fx.parameter")
      return insertEffectOf("input", await platform.vdGet(135, 0, target.channel! - 1)) === target.effect;
    if (setting.id === "bus.insert-fx.parameter") {
      const at = target.bus === "stereo" ? [578, 0] : [671, target.bus === "mix-1" ? 0 : 2];
      return insertEffectOf("output", await platform.vdGet(at[0]!, 0, at[1]!)) === target.effect;
    }
    const bus = target.bus as "fx-1" | "fx-2";
    return fxEffectOf(bus, await platform.vdGet(bus === "fx-1" ? 679 : 683, 0, 0)) === target.effect;
  };
  // As the package reads a parameter laid out by another slot's value (REV-X Reverb Time, by its Room Size): in the
  // unit's value of that slot, whatever the setting carries from the plan.
  const asTheUnitHoldsIt = async (setting: Setting, paramId: number, x: number): Promise<Setting> => {
    if (setting.roomSize === undefined) return setting;
    const target = setting.target as { effect: string; parameter: string };
    const slot = fxContextSlot(target.effect, target.parameter);
    return slot === undefined ? setting : { ...setting, roomSize: await platform.vdGet(paramId, x, slot) };
  };
  // A numeric read, with the raw the mocked platform answered for it.
  const readRaw = async (setting: Setting, paramId: number, x: number, y: number) => {
    if (isEffectParameterSetting(setting.id) && !(await effectHeld(setting)))
      throw new actual.EffectNotHeldError(`effect-mismatch: ${paramId}:${x}:${y}`);
    const layout = await asTheUnitHoldsIt(setting, paramId, x);
    const raw = await platform.vdGet(paramId, x, y);
    const value = decodeSetting(layout, raw);
    if (value === undefined) throw bad(paramId, x, y);
    return { value, raw };
  };
  const read = async (setting: Setting, paramId: number, x: number, y: number) => {
    if (isText(setting)) {
      if (isEffectParameterSetting(setting.id) && !(await effectHeld(setting)))
        throw new actual.EffectNotHeldError(`effect-mismatch: ${paramId}:${x}:${y}`);
      try {
        return valueOfText(setting, await platform.vdGetStr(paramId, x, y));
      } catch {
        throw bad(paramId, x, y);
      }
    }
    return (await readRaw(setting, paramId, x, y)).value;
  };
  return {
    ...actual,
    deviceRead: vi.fn(read),
    deviceReadRaw: vi.fn(readRaw),
    deviceReadName: vi.fn((_setting: Parameters<typeof actual.deviceReadName>[0], paramId: number, y: number) =>
      platform.vdGetStr(paramId, 0, y),
    ),
    deviceReadText: vi.fn(async (setting: Setting, paramId: number, y: number) =>
      setting.id === "channel.name" || setting.id === "bus.name"
        ? platform.vdGetStr(paramId, 0, y)
        : textOfSetting(setting, await read(setting, paramId, 0, y)),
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

/** What a fake unit answers at a string address nothing wrote: the SSMCS preset its factory text
 *  (`PROCESSING_FACTORY_TEXT`; the package reads a blank preset as an invalid response), a name a
 *  blank. */
export function unwrittenText(paramId: number): string {
  return PROCESSING_FACTORY_TEXT[paramId] ?? "";
}

/** What a fake unit answers at an address nothing wrote, where 0 is not a value the unit holds:
 *  a port ref (the catalog's canonical set) answers the broker's "nothing selected" sentinel, which
 *  the readback decodes to no wire, where a raw 0 would decode to a real port and fabricate a
 *  routing wire (the stereo sources 209 / 210 and the SD recorder's 736 among them); a stereo
 *  channel's Rec Point answers PRE FADER, since a stereo channel has only PRE EQ and PRE FADER and
 *  the control package reads any other raw as an invalid response; a channel processing address
 *  whose raw 0 the package refuses answers its factory value (`PROCESSING_FACTORY_RAW`); 0 elsewhere. */
export function unwrittenRaw(paramId: number, x = 0, y = 0): number {
  if (PORT_REF_PARAM_IDS.has(paramId)) return PORT_REF_NONE;
  if (paramId === PARAMS.REC_POINT_STEREO.id) return REC_POINT_DEFAULT;
  return factoryRawAt(paramId, x, y) ?? 0;
}
