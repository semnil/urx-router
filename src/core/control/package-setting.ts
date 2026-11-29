// The control package's settings a router command can carry (`VdCommand.setting`): what the
// command writes through the package, and the package's own codec for the raw value the command
// keeps beside it, so the snapshot, the diff and the readback compare what the package sends. No
// platform or transport import, so the emit (translate.ts) can carry it without the IPC layer.

import { decodeCentiDb, decodeSwitch, INPUT_GAIN_DB, SOURCE_GAIN_DB } from "@urx/device-control/catalog";
import type { InputTarget, SourceTarget } from "@urx/device-control/catalog";
import { previewSetting } from "@urx/device-control/operations";

/** The input stage's settings the package writes. */
export type InputSettingId = "input.phantom" | "input.hi-z" | "input.gain" | "input.clip-safe" | "source.gain";

/** A write the control package makes: the setting, its target, and the model it is planned for. */
export interface PackageSetting {
  readonly model: string;
  readonly id: InputSettingId;
  readonly target: InputTarget | SourceTarget;
}

/** Whether `id` takes a number (a gain in dB) rather than a switch. */
const takesDb = (id: InputSettingId): boolean => id === "input.gain" || id === "source.gain";

/** The raw value the package sends for `planned` (its own codec: centi-dB, or 1 / 0). */
export function rawOf(id: InputSettingId, planned: number | boolean): number {
  return takesDb(id) ? Math.round(Number(planned) * 100) : planned ? 1 : 0;
}

/** The plan value a raw value of `id` stands for, the inverse of `rawOf`. */
export function plannedOf(id: InputSettingId, raw: number): number | boolean {
  return takesDb(id) ? raw / 100 : raw !== 0;
}

/**
 * The plan value a raw value of `id` that the unit holds or announced decodes to, by the package's
 * codec: a gain in whole centi-dB within its range, a switch as 1 / 0 exactly; undefined for any
 * other raw, which the package reads as an invalid response.
 */
export function decodeInput(id: InputSettingId, raw: number): number | boolean | undefined {
  if (!Number.isSafeInteger(raw)) return undefined;
  const text = String(raw);
  if (id === "input.gain") return decodeCentiDb(text, INPUT_GAIN_DB.min, INPUT_GAIN_DB.max);
  if (id === "source.gain") return decodeCentiDb(text, SOURCE_GAIN_DB.min, SOURCE_GAIN_DB.max);
  return decodeSwitch(text);
}

/** `previewSetting` for an input-stage setting held as data rather than spelled at the call. */
const previewInputSetting = previewSetting as unknown as (
  model: string,
  id: InputSettingId,
  target: PackageSetting["target"],
  value: number | boolean,
) => { planned: number | boolean };

/** The value the control package writes for `value` of `setting`: a gain on its whole-dB grid (a
 *  half-dB tie rounding down), a switch as it is. Throws where the package refuses the value. */
export function plannedValue(setting: PackageSetting, value: number | boolean): number | boolean {
  return previewInputSetting(setting.model, setting.id, setting.target, value).planned;
}

/** Whether the unit's raw value of `setting` is one the control package writes back as it is,
 *  rather than the nearest value on its grid. */
export function writesBackAsIs(setting: PackageSetting, raw: number): boolean {
  try {
    return rawOf(setting.id, plannedValue(setting, plannedOf(setting.id, raw))) === raw;
  } catch {
    return false;
  }
}
