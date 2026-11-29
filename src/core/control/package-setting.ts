// The control package's settings a router command can carry (`VdCommand.setting`): what the
// command writes through the package, and the package's own codec for the raw value the command
// keeps beside it, so the snapshot, the diff and the readback compare what the package sends. No
// platform or transport import, so the emit (translate.ts) can carry it without the IPC layer.

import {
  channelIndex,
  decodeCentiDb,
  decodeSwitch,
  INPUT_GAIN_DB,
  settingDefinitions,
  SOURCE_GAIN_DB,
} from "@urx/device-control/catalog";
import type {
  ChannelSideTarget,
  ChannelTarget,
  InputTarget,
  Model,
  SourceTarget,
  ValueRule,
} from "@urx/device-control/catalog";
import { previewSetting, settingHandlers } from "@urx/device-control/operations";

/** The input stage's settings the package writes. */
export type InputSettingId = "input.phantom" | "input.hi-z" | "input.gain" | "input.clip-safe" | "source.gain";

/** The basic channel controls the package writes (K35 "Channel identity and basic controls"). */
export type ChannelSettingId =
  | "channel.on"
  | "channel.fader"
  | "channel.pan"
  | "channel.polarity"
  | "channel.pan-mode"
  | "channel.color"
  | "channel.rec-point"
  | "channel.stereo-assign"
  | "channel.stereo-link"
  | "channel.name";

export type PackageSettingId = InputSettingId | ChannelSettingId;

/** A value as the package takes and returns it: a number, a switch, or a token ("-inf" included). */
export type PackageValue = number | boolean | string;

/** A write the control package makes: the setting, its target, and the model it is planned for. */
export interface PackageSetting {
  readonly model: string;
  readonly id: PackageSettingId;
  readonly target: InputTarget | SourceTarget | ChannelTarget | ChannelSideTarget;
}

/** Whether `id` takes a number (a gain in dB) rather than a switch. */
const takesDb = (id: InputSettingId): boolean => id === "input.gain" || id === "source.gain";

/** The raw value the package sends for `planned` of an input-stage setting (centi-dB, or 1 / 0). */
export function rawOf(id: InputSettingId, planned: number | boolean): number {
  return takesDb(id) ? Math.round(Number(planned) * 100) : planned ? 1 : 0;
}

/** The plan value a raw value of an input-stage setting stands for, the inverse of `rawOf`. */
export function plannedOf(id: InputSettingId, raw: number): number | boolean {
  return takesDb(id) ? raw / 100 : raw !== 0;
}

/**
 * The plan value a raw value of an input-stage setting that the unit holds or announced decodes
 * to, by the package's codec: a gain in whole centi-dB within its range, a switch as 1 / 0
 * exactly; undefined for any other raw, which the package reads as an invalid response.
 */
export function decodeInput(id: InputSettingId, raw: number): number | boolean | undefined {
  if (!Number.isSafeInteger(raw)) return undefined;
  const text = String(raw);
  if (id === "input.gain") return decodeCentiDb(text, INPUT_GAIN_DB.min, INPUT_GAIN_DB.max);
  if (id === "source.gain") return decodeCentiDb(text, SOURCE_GAIN_DB.min, SOURCE_GAIN_DB.max);
  return decodeSwitch(text);
}

const isInputSetting = (id: PackageSettingId): id is InputSettingId => id.startsWith("input.") || id === "source.gain";

/** The package's decoder for `setting`'s raw value, as its own read and a settings file use it. */
const decoderOf = (setting: PackageSetting): ((raw: string) => PackageValue | undefined) => {
  const handler = (
    settingHandlers as unknown as Record<
      string,
      { locate?: (model: string, target: unknown) => { decode: (raw: string) => PackageValue | undefined } }
    >
  )[setting.id];
  if (!handler?.locate) throw new Error(`no package decoder for ${setting.id}`);
  return handler.locate(setting.model, setting.target).decode;
};

/**
 * The value a raw value of `setting` decodes to by the package's codec: undefined for a raw the
 * package reads as an invalid response (outside the setting's range, off its choices).
 */
export function decodeSetting(setting: PackageSetting, raw: number): PackageValue | undefined {
  if (!Number.isSafeInteger(raw)) return undefined;
  if (isInputSetting(setting.id)) return decodeInput(setting.id, raw);
  return decoderOf(setting)(String(raw));
}

/** The value rule `setting` encodes with, resolved for a setting whose rule differs by channel kind. */
function valueRuleOf(setting: PackageSetting): ValueRule {
  const rule = (
    settingDefinitions as unknown as Record<
      string,
      { rule: { value: ValueRule | { kind: "by-kind"; rules: Record<string, ValueRule> } } }
    >
  )[setting.id]!.rule.value;
  if (rule.kind !== "by-kind") return rule;
  const kind = channelIndex(setting.model as Model, (setting.target as ChannelTarget).channel)?.kind;
  const byKind = kind === undefined ? undefined : rule.rules[kind];
  if (!byKind) throw new Error(`no ${setting.id} rule for ${JSON.stringify(setting.target)}`);
  return byKind;
}

/** The raw value `value` of `rule` is sent as, or undefined where the rule has no such value. */
function encodeRule(rule: ValueRule, value: PackageValue): string | undefined {
  switch (rule.kind) {
    case "switch":
      if (typeof value !== "boolean") return undefined;
      return value === (rule.on !== "0") ? "1" : "0";
    case "choice": {
      const i = rule.choices.indexOf(String(value));
      return i < 0 ? undefined : String(i);
    }
    case "selector":
      return (rule as unknown as { choices: readonly { token: string; raw: string }[] }).choices.find(
        (c) => c.token === value,
      )?.raw;
    case "grid":
      if (rule.sentinel && value === rule.sentinel.value) return rule.sentinel.raw;
      return typeof value === "number" ? String(Math.round(value * rule.scale + (rule.offset ?? 0))) : undefined;
    default:
      return undefined;
  }
}

/**
 * The raw value the package sends for `value` of `setting`. Encoded from the setting's own rule and
 * checked against the package's decoder, so a raw this returns is one the package reads back as
 * `value`; throws for a value the setting has no raw for.
 */
export function encodeSetting(setting: PackageSetting, value: PackageValue): number {
  if (isInputSetting(setting.id) && typeof value !== "string") return rawOf(setting.id, value);
  const raw = encodeRule(valueRuleOf(setting), value);
  const back = raw === undefined ? undefined : decoderOf(setting)(raw);
  if (raw === undefined || back !== value)
    throw new Error(`${setting.id} has no raw value for ${JSON.stringify(value)}`);
  return Number(raw);
}

/** The value a raw value of `setting` the router holds stands for, to hand to the package. Throws
 *  for a raw the package would not read as a value of the setting. */
export function valueOfRaw(setting: PackageSetting, raw: number): PackageValue {
  if (isInputSetting(setting.id)) return plannedOf(setting.id, raw);
  const value = decodeSetting(setting, raw);
  if (value === undefined) throw new Error(`${setting.id} has no value for raw ${raw}`);
  return value;
}

/** `previewSetting` for a setting held as data rather than spelled at the call. */
const previewHeldSetting = previewSetting as unknown as (
  model: string,
  id: PackageSettingId,
  target: PackageSetting["target"],
  value: PackageValue,
) => { planned: PackageValue };

/** The value the control package writes for `value` of `setting`: a number on its grid (a tie
 *  rounding down), a switch or a token as it is. Throws where the package refuses the value. */
export function plannedValue(setting: PackageSetting, value: PackageValue): PackageValue {
  return previewHeldSetting(setting.model, setting.id, setting.target, value).planned;
}

/** Whether the unit's raw value of `setting` is one the control package writes back as it is,
 *  rather than the nearest value on its grid. */
export function writesBackAsIs(setting: PackageSetting, raw: number): boolean {
  try {
    return encodeSetting(setting, plannedValue(setting, valueOfRaw(setting, raw))) === raw;
  } catch {
    return false;
  }
}
