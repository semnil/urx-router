// The control package's settings a router command can carry (`VdCommand.setting`): what the
// command writes through the package, and the package's own codec for the raw value the command
// keeps beside it, so the snapshot, the diff and the readback compare what the package sends. No
// platform or transport import, so the emit (translate.ts) can carry it without the IPC layer.

import {
  channelIndex,
  decodeCentiDb,
  decodeSwitch,
  INPUT_GAIN_DB,
  isModel,
  MONO_CHANNELS,
  planOnGrid,
  settingDefinitions,
  SOURCE_GAIN_DB,
} from "@urx/device-control/catalog";
import type {
  BusBandTarget,
  BusInsertParameterTarget,
  BusSideBandTarget,
  BusSideTarget,
  BusTarget,
  ChannelBandTarget,
  ChannelInsertParameterTarget,
  ChannelSideTarget,
  ChannelSsmcsBandTarget,
  ChannelTarget,
  DeviceTarget,
  FxParameterTarget,
  InputTarget,
  KnobTarget,
  Model,
  OutputTarget,
  SendTarget,
  SourceTarget,
  ValueRule,
} from "@urx/device-control/catalog";
import { previewSetting, settingHandlers, validateSetting } from "@urx/device-control/operations";
import {
  decodeParameter,
  encodeParameter,
  isEffectParameterSetting,
  parameterWritesBackAsIs,
  plannedParameter,
  ruleOf as parameterRuleOf,
  type EffectParameterSettingId,
  type EffectParameterTarget,
  type EffectSettingId,
} from "./effect-setting";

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

/** A channel's processing the package writes (K35 "Channel processing"): the HPF, the GATE, the COMP,
 *  the input EQ and its 1-knob, the SSMCS strip and a stereo channel's ducker. */
export type ProcessingSettingId =
  | "channel.processing-mode"
  | "channel.hpf.on"
  | "channel.hpf.frequency"
  | "channel.gate.on"
  | "channel.gate.threshold"
  | "channel.gate.range"
  | "channel.gate.attack"
  | "channel.gate.hold"
  | "channel.gate.decay"
  | "channel.comp.on"
  | "channel.comp.threshold"
  | "channel.comp.ratio"
  | "channel.comp.attack"
  | "channel.comp.release"
  | "channel.comp.gain"
  | "channel.comp.knee"
  | "channel.comp.auto-makeup"
  | "channel.comp.one-knob.on"
  | "channel.comp.one-knob.level"
  | "channel.eq.on"
  | "channel.eq.band.on"
  | "channel.eq.band.type"
  | "channel.eq.band.q"
  | "channel.eq.band.frequency"
  | "channel.eq.band.gain"
  | "channel.eq.one-knob.on"
  | "channel.eq.one-knob.type"
  | "channel.eq.one-knob.level"
  | "channel.eq.one-knob.base-gain"
  | "channel.ssmcs.on"
  | "channel.ssmcs.preset"
  | "channel.ssmcs.comp-drive"
  | "channel.ssmcs.morphing"
  | "channel.ssmcs.output-gain"
  | "channel.ssmcs.comp.on"
  | "channel.ssmcs.comp.attack"
  | "channel.ssmcs.comp.release"
  | "channel.ssmcs.comp.ratio"
  | "channel.ssmcs.comp.knee"
  | "channel.ssmcs.internal-threshold"
  | "channel.ssmcs.internal-makeup"
  | "channel.ssmcs.sidechain.on"
  | "channel.ssmcs.sidechain.q"
  | "channel.ssmcs.sidechain.frequency"
  | "channel.ssmcs.sidechain.gain"
  | "channel.ssmcs.eq.on"
  | "channel.ssmcs.eq.band.on"
  | "channel.ssmcs.eq.band.q"
  | "channel.ssmcs.eq.band.frequency"
  | "channel.ssmcs.eq.band.gain"
  | "channel.ducker.on"
  | "channel.ducker.threshold"
  | "channel.ducker.range"
  | "channel.ducker.attack"
  | "channel.ducker.decay"
  | "channel.ducker.key-source";

/** A source's send to a bus the package writes (K35 "Sends and buses"). */
export type SendSettingId = "send.on" | "send.level" | "send.pan" | "send.tap";

/** A bus's own controls the package writes (K35 "Sends and buses"), and the outputs' (K35 "Outputs
 *  and monitoring"): an output bus's EQ Type, EQ ON and EQ 1-knob, the STREAMING delay, and a
 *  MONITOR's MONO and CUE interrupt. */
export type BusSettingId =
  | "bus.on"
  | "bus.fader"
  | "bus.balance"
  | "bus.type"
  | "bus.pan-link"
  | "bus.stereo-assign"
  | "bus.name"
  | "bus.color"
  | "bus.eq.type"
  | "bus.eq.on"
  | "bus.peq.one-knob.on"
  | "bus.peq.one-knob.type"
  | "bus.peq.one-knob.level"
  | "bus.delay.on"
  | "bus.delay.time"
  | "bus.delay.frame-rate"
  | "bus.mono"
  | "bus.cue-interrupt";

/** An output bus's 4-band PEQ band the package writes (K35 "Outputs and monitoring"). */
export type BusBandSettingId =
  | "bus.peq.band.on"
  | "bus.peq.band.type"
  | "bus.peq.band.q"
  | "bus.peq.band.frequency"
  | "bus.peq.band.gain"
  | "bus.peq.one-knob.base-gain";

/** A PHONES output's level the package writes (K35 "Outputs and monitoring"). */
export type OutputSettingId = "output.level";

/** An output bus's Flex12GEQ bank the package writes (K35 "Outputs and monitoring"): the Link, at the
 *  bus, and per side the [GEQ] button, the Limit and the band gains. Each write reads the unit first —
 *  the bus's EQ Type, and for a gain the side's Limit — so the package plans none of them without it. */
export type GeqSettingId = "bus.geq.link" | "bus.geq.on" | "bus.geq.limit" | "bus.geq.gain";

/** The [CUE] flags and the device-wide [CUE Mode] the package writes (K35 "Outputs and monitoring"): a mixer
 *  channel's flag, an FX channel's or an output bus's, at its representative only. */
export type CueSettingId = "channel.cue" | "bus.cue" | "cue.mode";
/** The oscillator's settings the package writes (K35 "Oscillator and meters"): the generator's own,
 *  device-wide, and its assign switch at each bus it feeds. */
export type OscillatorSettingId =
  | "oscillator.on"
  | "oscillator.mode"
  | "oscillator.frequency"
  | "oscillator.level"
  | "oscillator.burst-width"
  | "oscillator.burst-interval"
  | "oscillator.assign";

/** The device controls, integration and panel selection the package reads and writes (K35 "Device
 *  controls, integration and panel selection"): SETUP > GENERAL, the clock, Console Lock, the User
 *  Defined Knobs and their bank, Software Integration, HOME's [Sends] destination and the LCD's
 *  selection, and the input Guitar engine's On while no input holds the engine (URX44 / URX44V).
 *  Console Lock, the knob bank and whether a DAW holds the unit are read only. */
export type DeviceControlSettingId =
  | "device.brightness"
  | "device.auto-power-off"
  | "device.auto-power-off-time"
  | "device.language"
  | "device.usb-suppression"
  | "device.date-format"
  | "device.time-format"
  | "device.time-zone-index"
  | "device.hdmi-hdcp"
  | "device.hdmi-input-channels"
  | "device.sample-rate"
  | "device.follow-usb"
  | "device.console-lock"
  | "insert-fx.guitar-engine.on"
  | "knob.assignment"
  | "knob.bank"
  | "integration.active"
  | "integration.post-fader-source"
  | "panel.sends-target"
  | "panel.stereo-selection";

/** The microSD recorder's observations the package reads (K35 "Scene and recorder observations"): what
 *  the recorder is doing, its Track Count, and whether a card is in. Device-wide, so their target has no keys. */
export type RecorderSettingId = "recorder.state" | "recorder.track-count" | "recorder.card-present";

/** SCENE > Recall Safe (K35 "Recall Safe"): a row's whole selection of parameters, read and written as
 *  one integer, and its [Safe], read only. A row is a channel (`{ channel }`) or a bus (`{ bus }`). */
export type RecallSafeSettingId = "recall-safe.selection" | "recall-safe.safe";

export type PackageSettingId =
  | InputSettingId
  | ChannelSettingId
  | ProcessingSettingId
  | SendSettingId
  | BusSettingId
  | BusBandSettingId
  | OutputSettingId
  | GeqSettingId
  | CueSettingId
  | OscillatorSettingId
  | RecorderSettingId
  | RecallSafeSettingId
  | EffectSettingId
  | DeviceControlSettingId;

/** Whether `id` is one of the Flex12GEQ bank's settings. */
export const isGeqSetting = (id: PackageSettingId): id is GeqSettingId => id.startsWith("bus.geq.");

/** Whether `id` is one of a channel's processing settings (K35 "Channel processing"). */
export const isProcessingSetting = (id: PackageSettingId): id is ProcessingSettingId =>
  id === "channel.processing-mode" || /^channel\.(hpf|gate|comp|eq|ssmcs|ducker)\./.test(id);

/** A value as the package takes and returns it: a number, a switch, or a token ("-inf" included). */
export type PackageValue = number | boolean | string;

/** A write the control package makes: the setting, its target, and the model it is planned for. */
export interface PackageSetting {
  readonly model: string;
  readonly id: PackageSettingId;
  readonly target:
    | InputTarget
    | SourceTarget
    | ChannelTarget
    | ChannelSideTarget
    | ChannelBandTarget
    | ChannelSsmcsBandTarget
    | SendTarget
    | BusTarget
    | BusBandTarget
    | BusSideTarget
    | BusSideBandTarget
    | OutputTarget
    | DeviceTarget
    | ChannelInsertParameterTarget
    | BusInsertParameterTarget
    | FxParameterTarget
    | DeviceTarget
    | KnobTarget;
  /** REV-X Reverb Time only (`bus.fx.parameter`): the Room Size raw whose stops its raw indexes. */
  readonly roomSize?: number;
}

/** The effect parameter `setting` reads and writes, as effect-setting.ts reads the package's rules for it. */
function parameterOf(setting: PackageSetting & { id: EffectParameterSettingId }): EffectParameterTarget {
  const target = setting.target as { effect: string; parameter: string; band?: string };
  return {
    id: setting.id,
    effect: target.effect,
    parameter: target.parameter,
    ...(target.band === undefined ? {} : { band: target.band }),
    ...(setting.roomSize === undefined ? {} : { roomSize: setting.roomSize }),
  };
}

/** Whether `setting` is one of the effect parameter settings, which the package plans only against the unit. */
const isParameter = (setting: PackageSetting): setting is PackageSetting & { id: EffectParameterSettingId } =>
  isEffectParameterSetting(setting.id);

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
  if (isParameter(setting)) return decodeParameter(parameterOf(setting), raw);
  return decoderOf(setting)(String(raw));
}

/** A rule that differs by channel kind or by band, before it is resolved for a target. */
type HeldRule = ValueRule | { kind: "by-kind" | "by-band"; rules: Record<string, HeldRule | undefined> };

/** The value rule `setting` encodes with, resolved for a setting whose rule differs by channel kind
 *  or by band. */
function valueRuleOf(setting: PackageSetting): ValueRule {
  return ruleFor(setting);
}

/** The value rule `setting` encodes with on its target: for a test to draw the setting's values from. */
export function ruleFor(setting: PackageSetting): ValueRule {
  // A parameter setting's rule is its effect's parameter's (REV-X Reverb Time's a stop table in its Room Size).
  if (isParameter(setting)) {
    const rule = parameterRuleOf(parameterOf(setting));
    if (!rule) throw new Error(`no ${setting.id} rule for ${JSON.stringify(setting.target)}`);
    return rule as ValueRule;
  }
  if (setting.id === "bus.geq.gain") return GEQ_GAIN_RULE;
  const definition = (
    settingDefinitions as unknown as Record<
      string,
      { rule: { value?: HeldRule; address?: Record<string, { value?: HeldRule } | undefined> } }
    >
  )[setting.id]!.rule;
  // A knob's assignment is three strings with no value rule of their own (`deviceReadKnob`, `deviceWriteKnob`).
  if (definition.value === undefined) throw new Error(`no ${setting.id} rule: it is read and written whole`);
  // A rule whose value differs by bus (the FX type's menu) carries it at the bus's address.
  const bus = (setting.target as { bus?: string }).bus;
  let rule: HeldRule = (bus === undefined ? undefined : definition.address?.[bus]?.value) ?? definition.value;
  for (;;) {
    if (rule.kind !== "by-kind" && rule.kind !== "by-band") return rule as ValueRule;
    const key =
      rule.kind === "by-kind"
        ? channelIndex(setting.model as Model, (setting.target as ChannelTarget).channel)?.kind
        : (setting.target as ChannelBandTarget).band;
    const next = key === undefined ? undefined : rule.rules[key];
    if (!next) throw new Error(`no ${setting.id} rule for ${JSON.stringify(setting.target)}`);
    rule = next;
  }
}

/** The package's rule of a Flex12GEQ band gain: the range a read takes, the Limits a write is bounded by, and the
 *  step it is written on. */
const GEQ_GAIN = (
  settingDefinitions as unknown as Record<
    string,
    {
      rule: {
        limits: readonly { min: number; max: number }[];
        scale: number;
        step: number;
        read: { min: number; max: number };
      };
    }
  >
)["bus.geq.gain"]!.rule;

/** A band gain as a value rule: dB on the package's 0.01 dB raw, in the range its read takes, on its write step. The
 *  package keeps the gain's range in the unit's Limit, so its rule has no value rule of its own. */
const GEQ_GAIN_RULE: ValueRule = {
  kind: "grid",
  unit: "dB",
  min: GEQ_GAIN.read.min / GEQ_GAIN.scale,
  max: GEQ_GAIN.read.max / GEQ_GAIN.scale,
  scale: GEQ_GAIN.scale,
  step: GEQ_GAIN.step,
} as ValueRule;

/** The value the control package writes for `value` of a Flex12GEQ setting, planned without the unit: the package
 *  plans them only after reading the unit's EQ Type and Limit. A Link, a [GEQ] button and a Limit go as they are; a
 *  gain on the package's step (a tie rounding down), within every Limit's range — the unit's own Limit is the
 *  package's check when it writes. Throws for a value the setting does not have. */
function plannedGeq(setting: PackageSetting, value: PackageValue): PackageValue {
  if (setting.id !== "bus.geq.gain") {
    encodeSetting(setting, value);
    return value;
  }
  const min = Math.min(...GEQ_GAIN.limits.map((l) => l.min));
  const max = Math.max(...GEQ_GAIN.limits.map((l) => l.max));
  const planned = typeof value === "number" ? planOnGrid(value, min, max, 1 / GEQ_GAIN.step) : undefined;
  if (planned === undefined) throw new Error(`bus.geq.gain has no value for ${JSON.stringify(value)}`);
  return planned;
}

/** The index of the stop `value` names in public units, or -1. */
const stopIndexOf = (stops: readonly number[], scale: number, value: number): number =>
  stops.findIndex((stop) => Math.abs(stop / scale - value) <= Number.EPSILON * Math.max(1, Math.abs(value)));

/** The raw value `value` of `rule` is sent as on `model`, or undefined where the rule has no such
 *  value. */
function encodeRule(rule: ValueRule, value: PackageValue, model: string): string | undefined {
  switch (rule.kind) {
    case "switch":
      if (typeof value !== "boolean") return undefined;
      return value === (rule.on !== "0") ? "1" : "0";
    case "choice": {
      const i = rule.choices.indexOf(String(value));
      return i < 0 ? undefined : String(i);
    }
    case "selector": {
      const selector = rule as unknown as {
        none?: { value: string; raw: string };
        choices: readonly { token: string; raw: string }[];
      };
      if (selector.none && value === selector.none.value) return selector.none.raw;
      return selector.choices.find((c) => c.token === value)?.raw;
    }
    case "grid":
      if (rule.sentinel && value === rule.sentinel.value) return rule.sentinel.raw;
      return typeof value === "number" ? String(Math.round(value * rule.scale + (rule.offset ?? 0))) : undefined;
    case "stops": {
      if (rule.sentinel && value === rule.sentinel.value) return rule.sentinel.raw;
      if (typeof value !== "number") return undefined;
      if (rule.ordinal === undefined) return String(Math.round(value * rule.scale));
      const index = stopIndexOf(rule.stops, rule.scale, value);
      return index < 0 ? undefined : String(index + rule.ordinal);
    }
    case "numeric-set":
      return typeof value === "number" && rule.values.includes(value) ? String(value) : undefined;
    case "text-index":
      return typeof value === "number" && Number.isInteger(value)
        ? String(value).padStart(rule.digits, "0")
        : undefined;
    case "flag":
      // Any integer but 0 reads as set; a set flag is handed on as 1.
      return typeof value === "boolean" ? (value ? "1" : "0") : undefined;
    case "stereo-selection": {
      // An element of the LCD as the package names it: a bus by its token, a mono channel by its number, and a fixed
      // stereo channel by its first number and the side shown. "unmapped" stands for every other value, and so for no
      // one raw.
      const bus = rule.buses.find((each) => each.token === value);
      if (bus) return bus.raw;
      const match = typeof value === "string" ? /^channel-([1-9][0-9]*)(?:-(left|right))?$/.exec(value) : null;
      if (!match || !isModel(model)) return undefined;
      const channel = channelIndex(model, Number(match[1]));
      if (!channel || (channel.kind === "stereo") !== (match[2] !== undefined)) return undefined;
      if (channel.kind === "mono") return String(rule.monoBase + MONO_CHANNELS[model].indexOf(Number(match[1])));
      return String(rule.base + 2 * channel.index + (match[2] === "right" ? 1 : 0));
    }
    case "port-choice": {
      if (value === rule.none.value) return rule.none.raw;
      const choice = (rule.byModel[model] ?? []).find((c) => c.token === value);
      if (!choice) return undefined;
      return String(rule.tagged === true ? choice.id + 0x80000000 : choice.id);
    }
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
  if (isParameter(setting)) return encodeParameter(parameterOf(setting), value);
  const raw = encodeRule(valueRuleOf(setting), value, setting.model);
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

/** The value the text of a string setting — the SSMCS preset, its index as four digits — stands for
 *  by the package's codec. Throws for a text the package reads as an invalid response. */
export function valueOfText(setting: PackageSetting, text: string): PackageValue {
  const value = decoderOf(setting)(text);
  if (value === undefined) throw new Error(`${setting.id} has no value for ${JSON.stringify(text)}`);
  return value;
}

/** The text the package sends for `value` of a string setting, checked against its decoder as
 *  `encodeSetting` checks a raw; throws for a value the setting has no text for. */
export function textOfSetting(setting: PackageSetting, value: PackageValue): string {
  const text = encodeRule(valueRuleOf(setting), value, setting.model);
  if (text === undefined || decoderOf(setting)(text) !== value)
    throw new Error(`${setting.id} has no text for ${JSON.stringify(value)}`);
  return text;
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
  // The package plans a parameter only against the unit (its preview refuses it); the rule plans it the same way.
  if (isParameter(setting)) return plannedParameter(parameterOf(setting), value);
  // The package plans the Flex12GEQ bank only against the unit, too (its preview refuses it).
  if (isGeqSetting(setting.id)) return plannedGeq(setting, value);
  // A write that reads the unit first has no preview: its value is checked without traffic, and the exact member
  // or the switch it names is written as it is.
  if (readsUnitFirst(setting)) {
    validateHeldSetting(setting.model, setting.id, setting.target, value);
    return value;
  }
  return previewHeldSetting(setting.model, setting.id, setting.target, value).planned;
}

/** `validateSetting` for a setting held as data rather than spelled at the call. */
const validateHeldSetting = validateSetting as unknown as (
  model: string,
  id: PackageSettingId,
  target: PackageSetting["target"],
  value: PackageValue,
) => void;

/** Whether the package's write of `setting` reads the unit before it writes, on its model: the sample rate reads
 *  Follow USB, and the microSD recorder on a model with one; Follow USB reads the recorder there. The package
 *  previews no such write, since its plan needs the unit's state. */
export function readsUnitFirst(setting: PackageSetting): boolean {
  const rule = (
    settingDefinitions as unknown as Record<
      string,
      { rule: { writePrerequisites?: readonly { readonly models: readonly string[] }[] } }
    >
  )[setting.id]?.rule;
  return rule?.writePrerequisites?.some((check) => check.models.includes(setting.model)) === true;
}

/** Whether the unit's raw value of `setting` is one the control package writes back as it is,
 *  rather than the nearest value on its grid. */
export function writesBackAsIs(setting: PackageSetting, raw: number): boolean {
  if (isParameter(setting)) return parameterWritesBackAsIs(parameterOf(setting), raw);
  try {
    return encodeSetting(setting, plannedValue(setting, valueOfRaw(setting, raw))) === raw;
  } catch {
    return false;
  }
}
