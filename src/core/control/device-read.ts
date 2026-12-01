// The reads from the unit through the control package (K35) — the input stage, a channel's basic
// controls and its processing, the sends and the bus controls, the Insert FX and the FX returns, the
// outputs, the oscillator, the device controls, the microSD recorder's state and Track Count:
// `readSetting` over the shell's transport (`package-transport.ts`), its failure worded as `vdGet`'s
// would be. Only the unit is read this way; the readback's overlays and a settings file answer what
// they hold, decoded with the package's codec (`decodeSetting`).

import type { KnobTarget } from "@urx/device-control/catalog";
import { OperationContext, operationFailureOf, readSetting, validateNumericRead } from "@urx/device-control/operations";
import type { Transport } from "@urx/device-control/operations";
import { packageTransport } from "../package-transport";
import { KNOB_COMPONENTS, knobTargetOf, writeErrorOf } from "./device-write";
import {
  decodeSetting,
  textOfSetting,
  type PackageSetting,
  type PackageSettingId,
  type PackageValue,
} from "./package-setting";

/** A reading the setting at an address refuses: the read reached the unit, and the unit answered with
 *  a value that setting does not have — a raw the control package reads as an invalid response, or an
 *  SSMCS internal value outside its set (`ssmcsInternalReadRefusal` in translate.ts). The raw is kept
 *  where the reader has it. Its message is the reason alone; the command it was read for names the
 *  setting. */
export class RefusedReadingError extends RangeError {
  constructor(
    readonly value: number | undefined,
    reason: string,
  ) {
    super(reason);
    this.name = "RefusedReadingError";
  }
}

/** A read of an effect parameter the control package stopped before reading it: the unit's selector there names
 *  another effect, or another holder of its engine holds another layout. The unit holds no value of the
 *  parameter as the read asked for it — which a comparing read takes as a difference, and the readback as a node
 *  it could not read. Its message is the failure as the shell words it (`effect-mismatch: …`). */
export class EffectNotHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EffectNotHeldError";
  }
}

/** `readSetting` for a setting held as data rather than spelled at the call. */
const readHeldSetting = readSetting as unknown as (
  context: OperationContext,
  id: PackageSettingId,
  target: PackageSetting["target"],
) => Promise<{ value: PackageValue }>;

/** Reads `setting` from the unit through the control package; `paramId`/`x`/`y` name it in a failure. */
export function deviceRead(setting: PackageSetting, paramId: number, x: number, y: number): Promise<PackageValue> {
  return readThrough(packageTransport(), setting, paramId, x, y);
}

/**
 * `deviceRead`, and the raw the unit answered at `paramId`/`x`/`y` in that same read: for a value whose raw another
 * slot's value lays out (REV-X Reverb Time, by its Room Size), the stop as the unit gave it under the layout the
 * package read it in, which no later read can give back — the layout may have moved since.
 */
export async function deviceReadRaw(
  setting: PackageSetting,
  paramId: number,
  x: number,
  y: number,
): Promise<{ value: PackageValue; raw: number }> {
  let raw: number | undefined;
  const transport = packageTransport();
  const observed = new Proxy(transport, {
    get(target, key) {
      if (key === "getNumeric")
        return async (...args: Parameters<Transport["getNumeric"]>) => {
          const record = await target.getNumeric(...args);
          const [address] = args;
          const read = validateNumericRead(record);
          if (
            read?.kind === "success" &&
            address.paramId === paramId &&
            address.x === String(x) &&
            address.y === String(y)
          )
            raw = Number(read.value);
          return record;
        };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const value = await readThrough(observed, setting, paramId, x, y);
  if (raw === undefined) throw new Error(`no raw answered at ${paramId}:${x}:${y} for ${setting.id}`);
  return { value, raw };
}

/** `transport`, recording the unit's response code of the last read it answered with a refusal: the package keeps no
 *  code for a failed read, and the shell's record carries it in its evidence. */
function refusalNoted(transport: Transport): { transport: Transport; code: () => string | undefined } {
  let code: string | undefined;
  const noted = new Proxy(transport, {
    get(target, key) {
      if (key === "getNumeric" || key === "getText" || key === "getName")
        return async (...args: unknown[]) => {
          const record = await (target[key] as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          const r = record as { kind?: unknown; evidence?: { state?: unknown; responseCode?: unknown } } | null;
          if (r?.kind === "failure" && r.evidence?.state === "rejected" && typeof r.evidence.responseCode === "string")
            code = r.evidence.responseCode;
          return record;
        };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { transport: noted, code: () => code };
}

/** A package read's failure, worded as the shell words a read's (`broker-rejected-read`, vd.rs): a refusal by the unit
 *  as a refused read at `where`, with the unit's code where the shell gave one; any other failure as a write's is. */
export function readErrorOf(error: unknown, where: string, responseCode?: string): Error {
  if (operationFailureOf(error)?.code !== "device_rejected") return writeErrorOf(error, where);
  return new Error(
    responseCode === undefined
      ? `broker-rejected-read: ${where}`
      : `broker-rejected-read: ${where} response_code ${responseCode}`,
  );
}

async function readThrough(
  transport: Transport,
  setting: PackageSetting,
  paramId: number,
  x: number,
  y: number,
): Promise<PackageValue> {
  const noted = refusalNoted(transport);
  const context = new OperationContext(noted.transport, setting.model);
  try {
    return (await readHeldSetting(context, setting.id, setting.target)).value;
  } catch (error) {
    const failure = readErrorOf(error, `${paramId}:${x}:${y}`, noted.code());
    const code = operationFailureOf(error);
    // The unit's answer, which the setting does not have: a refusal of that reading, not a failed read.
    if (code?.code === "invalid_response") throw new RefusedReadingError(undefined, failure.message);
    // The package's own check before an effect parameter's read: another effect is held there.
    if (code?.code === "precondition_failed" && code.phase === "preparation")
      throw new EffectNotHeldError(failure.message);
    throw failure;
  } finally {
    context.finish();
  }
}

/** `raw` of `setting`, read at `paramId`/`x`/`y` without the package, decoded with the package's codec;
 *  a raw the codec refuses fails as the package reads one, an invalid response worded as the shell
 *  words it. */
export function decodedRaw(setting: PackageSetting, raw: number, paramId: number, x: number, y: number): PackageValue {
  const value = decodeSetting(setting, raw);
  if (value === undefined) throw new RefusedReadingError(raw, `broker-bad-response: ${paramId}:${x}:${y}`);
  return value;
}

/** `readSetting` of a channel's or a bus's name, whose value is its text or a preset's index. */
const readHeldName = readSetting as unknown as (
  context: OperationContext,
  id: PackageSettingId,
  target: PackageSetting["target"],
) => Promise<{ value: { kind: "text"; text: string } | { kind: "preset"; presetIndex: string } }>;

/** A name the unit gives as one of its presets: the preset's index as the package reads it. */
export interface PresetName {
  readonly preset: string;
}

/** A name as the unit holds it: its text exactly, or the preset it names the node with. */
export type HeldNameValue = string | PresetName;

/** Whether two names as the unit holds them are the same: the same text, or the same preset. */
export const sameHeldName = (a: HeldNameValue, b: HeldNameValue): boolean =>
  typeof a === "string" || typeof b === "string" ? a === b : a.preset === b.preset;

/** Reads a channel's or a bus's name from the unit through the control package as the unit holds it:
 *  its text, or the preset it names the node with; `param`/`y` name it in a failure. */
export async function deviceReadHeldName(setting: PackageSetting, param: number, y: number): Promise<HeldNameValue> {
  const noted = refusalNoted(packageTransport());
  const context = new OperationContext(noted.transport, setting.model);
  try {
    const { value } = await readHeldName(context, setting.id, setting.target);
    return value.kind === "text" ? value.text : { preset: value.presetIndex };
  } catch (error) {
    throw readErrorOf(error, `${param}:0:${y}`, noted.code());
  } finally {
    context.finish();
  }
}

/** Reads a channel's or a bus's name from the unit through the control package: its text, or "" where
 *  the unit names the node with a preset (no name of the plan's own); `param`/`y` name it in a failure. */
export async function deviceReadName(setting: PackageSetting, param: number, y: number): Promise<string> {
  const held = await deviceReadHeldName(setting, param, y);
  return typeof held === "string" ? held : "";
}

/** `readSetting` of a knob's assignment: each of its three strings as the unit holds it. */
const readHeldKnob = readSetting as unknown as (
  context: OperationContext,
  id: "knob.assignment",
  target: KnobTarget,
) => Promise<{ value: Record<(typeof KNOB_COMPONENTS)[number]["name"], { value: string }> }>;

/** Reads the User Defined Knob at slot `y` (bank × 4 + knob) through the control package: its Function, Parameter 1
 *  and Parameter 2, each exactly as the unit holds it, padding included. A read of any of the three that fails fails
 *  the knob's, named by the address of the string that failed. */
export async function deviceReadKnob(model: string, y: number): Promise<{ fn: string; p1: string; p2: string }> {
  const noted = refusalNoted(packageTransport());
  const context = new OperationContext(noted.transport, model);
  try {
    const { value } = await readHeldKnob(context, "knob.assignment", knobTargetOf(y));
    return { fn: value.function.value, p1: value.parameter1.value, p2: value.parameter2.value };
  } catch (error) {
    const component = (operationFailureOf(error)?.progress as { failedComponent?: string | null } | null)
      ?.failedComponent;
    const failed = KNOB_COMPONENTS.find((c) => c.name === component) ?? KNOB_COMPONENTS[0];
    throw readErrorOf(error, `${failed.paramId}:0:${y}`, noted.code());
  } finally {
    context.finish();
  }
}

/** Reads a string setting from the unit through the control package, as the text the router
 *  compares: a channel's or a bus's name (`deviceReadName`), or the SSMCS preset as its four digits. */
export async function deviceReadText(setting: PackageSetting, param: number, y: number): Promise<string> {
  if (setting.id === "channel.name" || setting.id === "bus.name") return deviceReadName(setting, param, y);
  return textOfSetting(setting, await deviceRead(setting, param, 0, y));
}
