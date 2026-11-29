// The control package's Insert-FX and FX-return settings (K35 "Shared Insert-FX and FX returns"): which package
// effect a selector raw is, which package parameter an engine or array slot is for that effect, and the package's
// codec for the three parameter settings. The package keeps that codec inside its handlers — a parameter is planned
// only after the unit's selector is read, so the handlers have no connection-free `locate` — and exports the rule
// data alone. The rules here are the package's; only reading them is the router's, and effect-setting.test.ts holds
// that reading to the package's own read of every slot. No platform or transport import, as package-setting.ts.

import {
  decodeInteger,
  FX_RETURN_RULES,
  INSERT_FX_PARAMETER_RULES,
  INSERT_FX_RULES,
  nearestStopIndex,
  planOnGrid,
} from "@urx/device-control/catalog";
import type { ContextStopsRule, ValueRule } from "@urx/device-control/catalog";

/** The package's Insert-FX selector and On settings, and the FX type. */
export type EffectHeadSettingId =
  "channel.insert-fx.type" | "channel.insert-fx.on" | "bus.insert-fx.type" | "bus.insert-fx.on" | "bus.fx.type";

/** The package's effect parameter settings: an Insert-FX engine slot and an FX return's array slot. */
export type EffectParameterSettingId = "channel.insert-fx.parameter" | "bus.insert-fx.parameter" | "bus.fx.parameter";

export type EffectSettingId = EffectHeadSettingId | EffectParameterSettingId;

/** Whether `id` is one of the effect parameter settings. */
export const isEffectParameterSetting = (id: string): id is EffectParameterSettingId =>
  id === "channel.insert-fx.parameter" || id === "bus.insert-fx.parameter" || id === "bus.fx.parameter";

/** Where an Insert-FX holder is: a mono input channel, or an output bus. */
export type InsertDomain = "input" | "output";

/** The FX returns the package names. */
export type FxBus = "fx-1" | "fx-2";

/** A parameter's place in its effect: the parameter's name, and its band for a band parameter. */
export interface EffectParameter {
  readonly parameter: string;
  readonly band?: string;
}

/** A value rule a parameter setting reads with: the package's, or REV-X Reverb Time's stops in a Room Size context. */
type ParameterRule = ValueRule | ContextStopsRule;

const SELECTOR_RULES = {
  input: INSERT_FX_RULES["channel.insert-fx.type"].value,
  output: INSERT_FX_RULES["bus.insert-fx.type"].value,
} as const;

const PARAMETER_RULES = {
  input: INSERT_FX_PARAMETER_RULES["channel.insert-fx.parameter"],
  output: INSERT_FX_PARAMETER_RULES["bus.insert-fx.parameter"],
} as const;

const FX_PARAMETERS = FX_RETURN_RULES["bus.fx.parameter"];

/** The package's effect token for an Insert-FX selector raw, "none" for No Effect; undefined for a raw off the
 *  domain's menu. The router keeps No Effect as -1 (params.ts `insertFx`), the unit as its unsigned raw. */
export function insertEffectOf(domain: InsertDomain, raw: number): string | undefined {
  const rule = SELECTOR_RULES[domain];
  const none = rule.none!;
  const text = raw === -1 ? none.raw : String(raw);
  if (text === none.raw) return none.value;
  return rule.choices.find((choice) => choice.raw === text)?.token;
}

/** The package's effect token for an FX type raw on `bus`; undefined for a type off that bus's menu. */
export function fxEffectOf(bus: FxBus, raw: number): string | undefined {
  const text = String(raw);
  return Object.entries(FX_PARAMETERS.effects).find(([, effect]) => effect?.selector[bus] === text)?.[0];
}

/** The parameter engine slot `slot` holds for `effect`, or undefined for a slot no parameter of it names. */
export function insertParameterAt(domain: InsertDomain, effect: string, slot: number): EffectParameter | undefined {
  const parameters = PARAMETER_RULES[domain].effects[effect as keyof (typeof PARAMETER_RULES)[typeof domain]["effects"]]
    ?.parameters as
    Record<string, { slot?: number; bands?: Record<string, number | undefined> } | undefined> | undefined;
  for (const [parameter, field] of Object.entries(parameters ?? {})) {
    if (field?.slot === slot) return { parameter };
    for (const [band, at] of Object.entries(field?.bands ?? {})) if (at === slot) return { parameter, band };
  }
  return undefined;
}

/** The parameter array slot `slot` holds for FX effect `effect`, or undefined for a slot no parameter of it names. */
export function fxParameterAt(effect: string, slot: number): EffectParameter | undefined {
  const parameters = FX_PARAMETERS.effects[effect as keyof typeof FX_PARAMETERS.effects]?.parameters as
    Record<string, { slot: number } | undefined> | undefined;
  for (const [parameter, field] of Object.entries(parameters ?? {})) if (field?.slot === slot) return { parameter };
  return undefined;
}

/** An effect parameter the package reads and writes: its setting, the effect it is expected under, the parameter
 *  and, for REV-X Reverb Time, the Room Size raw its stops are taken in. */
export interface EffectParameterTarget {
  readonly id: EffectParameterSettingId;
  readonly effect: string;
  readonly parameter: string;
  readonly band?: string;
  /** REV-X Reverb Time only: the Room Size raw (array slot 12) whose stops the raw indexes. */
  readonly roomSize?: number;
}

/** The value rule of `target`'s parameter, or undefined where the effect has no such parameter. */
export function ruleOf(target: EffectParameterTarget): ParameterRule | undefined {
  if (target.id === "bus.fx.parameter") {
    const effect = FX_PARAMETERS.effects[target.effect as keyof typeof FX_PARAMETERS.effects];
    const field = (effect?.parameters as Record<string, { value: ParameterRule } | undefined> | undefined)?.[
      target.parameter
    ];
    return field?.value;
  }
  const domain: InsertDomain = target.id === "channel.insert-fx.parameter" ? "input" : "output";
  const effect =
    PARAMETER_RULES[domain].effects[target.effect as keyof (typeof PARAMETER_RULES)[typeof domain]["effects"]];
  const field = (effect?.parameters as Record<string, { value: ParameterRule } | undefined> | undefined)?.[
    target.parameter
  ];
  return field?.value;
}

/** The stops a context-stops rule reads `target` with: the table its Room Size names. */
function contextStops(rule: ContextStopsRule, target: EffectParameterTarget): readonly number[] | undefined {
  const tables = rule.contexts[target.effect];
  if (tables === undefined || target.roomSize === undefined) return undefined;
  const index = decodeInteger(String(target.roomSize), 0, tables.length - 1);
  return index === undefined ? undefined : tables[index];
}

/** A value as the package takes and returns an effect parameter: a number, a switch or a token. */
export type ParameterValue = number | boolean | string;

/** The value raw `raw` of `target` decodes to by the package's codec, undefined for a raw the package reads as an
 *  invalid response. Mirrors the package's `codecOf` for every rule kind the effect parameters use. */
export function decodeParameter(target: EffectParameterTarget, raw: number): ParameterValue | undefined {
  const rule = ruleOf(target);
  if (rule === undefined || !Number.isSafeInteger(raw)) return undefined;
  const text = String(raw);
  switch (rule.kind) {
    case "switch":
      if (rule.on === "0") return raw === 0 ? true : raw === 1 ? false : undefined;
      return raw === 1 ? true : raw === 0 ? false : undefined;
    case "choice": {
      const index = decodeInteger(text, 0, rule.choices.length - 1);
      return index === undefined ? undefined : rule.choices[index];
    }
    case "selector":
      return raw === Number(rule.none?.raw) && rule.none
        ? rule.none.value
        : rule.choices.find((choice) => choice.raw === text)?.token;
    case "numeric-set":
      return raw >= 0 && rule.values.includes(raw) ? raw : undefined;
    case "grid": {
      if (rule.sentinel && (text === rule.sentinel.raw || rule.sentinel.reads?.includes(text)))
        return rule.sentinel.value;
      const offset = rule.offset ?? 0;
      const value = decodeInteger(
        text,
        Math.round(rule.min * rule.scale) + offset,
        Math.round(rule.max * rule.scale) + offset,
      );
      return value === undefined ? undefined : (value - offset) / rule.scale;
    }
    case "stops": {
      if (rule.sentinel && (text === rule.sentinel.raw || rule.sentinel.reads?.includes(text)))
        return rule.sentinel.value;
      if (rule.ordinal !== undefined) {
        const index = decodeInteger(text, rule.ordinal, rule.ordinal + rule.stops.length - 1);
        return index === undefined ? undefined : (rule.stops[index - rule.ordinal] as number) / rule.scale;
      }
      const first = rule.stops[0] as number;
      const last = rule.stops[rule.stops.length - 1] as number;
      const value = decodeInteger(text, rule.read?.min ?? first, rule.read?.max ?? last);
      return value === undefined ? undefined : value / rule.scale;
    }
    case "context-stops": {
      const stops = contextStops(rule, target);
      if (stops === undefined) return undefined;
      const index = decodeInteger(text, 0, stops.length - 1);
      return index === undefined ? undefined : (stops[index] as number) / rule.scale;
    }
    default:
      return undefined;
  }
}

/** The raw the package sends for `value` of `target`, before its own rounding: undefined where the rule has no raw
 *  for the value as it is (a value off the grid or between stops included). */
function rawOfExact(target: EffectParameterTarget, rule: ParameterRule, value: ParameterValue): number | undefined {
  switch (rule.kind) {
    case "switch":
      if (typeof value !== "boolean") return undefined;
      return value === (rule.on !== "0") ? 1 : 0;
    case "choice": {
      const index = rule.choices.indexOf(String(value));
      return index < 0 ? undefined : index;
    }
    case "selector":
      if (rule.none && value === rule.none.value) return Number(rule.none.raw);
      return ((raw) => (raw === undefined ? undefined : Number(raw)))(
        rule.choices.find((choice) => choice.token === value)?.raw,
      );
    case "numeric-set":
      return typeof value === "number" && rule.values.includes(value) ? value : undefined;
    case "grid":
      if (rule.sentinel && value === rule.sentinel.value) return Number(rule.sentinel.raw);
      return typeof value === "number" ? Math.round(value * rule.scale + (rule.offset ?? 0)) : undefined;
    case "stops": {
      if (rule.sentinel && value === rule.sentinel.value) return Number(rule.sentinel.raw);
      if (typeof value !== "number") return undefined;
      if (rule.ordinal === undefined) return Math.round(value * rule.scale);
      const index = rule.stops.findIndex((stop) => stop / rule.scale === value);
      return index < 0 ? undefined : index + rule.ordinal;
    }
    case "context-stops": {
      const stops = contextStops(rule, target);
      if (stops === undefined || typeof value !== "number") return undefined;
      const index = stops.findIndex((stop) => stop / rule.scale === value);
      return index < 0 ? undefined : index;
    }
    default:
      return undefined;
  }
}

/** The raw the package sends for `value` of `target`, checked against `decodeParameter` as package-setting.ts's
 *  `encodeSetting` checks a raw; throws for a value the parameter has no raw for. */
export function encodeParameter(target: EffectParameterTarget, value: ParameterValue): number {
  const rule = ruleOf(target);
  const raw = rule === undefined ? undefined : rawOfExact(target, rule, value);
  if (raw === undefined || decodeParameter(target, raw) !== value)
    throw new Error(`${target.id} ${target.effect} ${target.parameter} has no raw value for ${JSON.stringify(value)}`);
  return raw;
}

/** The value the package writes for `value` of `target`: on a grid's write step (a tie rounding down), the nearest
 *  stop of a stop table, a switch or a token as it is. Throws where the package refuses the value. */
export function plannedParameter(target: EffectParameterTarget, value: ParameterValue): ParameterValue {
  const rule = ruleOf(target);
  const refuse = (): never => {
    throw new Error(`${target.id} ${target.effect} ${target.parameter} refuses ${JSON.stringify(value)}`);
  };
  if (rule === undefined) return refuse();
  if (rule.kind === "grid") {
    if (rule.sentinel && value === rule.sentinel.value) return value;
    if (typeof value !== "number") return refuse();
    const perUnit = rule.step === undefined ? rule.scale : 1 / rule.step;
    return planOnGrid(value, rule.min, rule.max, perUnit) ?? refuse();
  }
  if (rule.kind === "stops" || rule.kind === "context-stops") {
    if (rule.kind === "stops" && rule.sentinel && value === rule.sentinel.value) return value;
    if (typeof value !== "number") return refuse();
    const stops = rule.kind === "stops" ? rule.stops : contextStops(rule, target);
    if (stops === undefined) return refuse();
    const min = rule.kind === "stops" && rule.write ? rule.write.min : (stops[0] as number) / rule.scale;
    const max = rule.kind === "stops" && rule.write ? rule.write.max : (stops[stops.length - 1] as number) / rule.scale;
    if (value < min || value > max) return refuse();
    return (stops[nearestStopIndex(stops, rule.scale, value)] as number) / rule.scale;
  }
  if (rawOfExact(target, rule, value) === undefined) return refuse();
  return value;
}

/** Whether the unit's raw `raw` of `target` is one the package writes back as it is, rather than the nearest value
 *  on its write step (an off-step Compander or Ping Pong value), or as another raw of the same value (a Rev.R3 or
 *  delay HPF raw 1…5, which reads as THRU and is written as raw 0). */
export function parameterWritesBackAsIs(target: EffectParameterTarget, raw: number): boolean {
  const value = decodeParameter(target, raw);
  if (value === undefined) return false;
  try {
    return encodeParameter(target, plannedParameter(target, value)) === raw;
  } catch {
    return false;
  }
}

/** The array slot whose raw the value of FX effect `effect`'s `parameter` is read in (REV-X Reverb Time: its Room
 *  Size), or undefined for a parameter read on its own. */
export function fxContextSlot(effect: string, parameter: string): number | undefined {
  const rule = ruleOf({ id: "bus.fx.parameter", effect, parameter });
  return rule?.kind === "context-stops" ? rule.contextSlot : undefined;
}

/** The engine an Insert-FX effect runs on and its layout there: two holders of one engine are compatible when their
 *  layouts are equal (the package's F06-P-A). Undefined for No Effect and a token the domain does not offer. */
export function insertEffectLayout(
  domain: InsertDomain,
  effect: string,
): { engine: number; layout: string } | undefined {
  const rule = PARAMETER_RULES[domain].effects[effect as keyof (typeof PARAMETER_RULES)[typeof domain]["effects"]] as
    { engine: number; layout: string } | undefined;
  return rule === undefined ? undefined : { engine: rule.engine, layout: rule.layout };
}
