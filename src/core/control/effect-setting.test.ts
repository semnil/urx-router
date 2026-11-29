// The router's reading of the control package's Insert-FX and FX-return rules (effect-setting.ts), held to the
// package's own handlers: for every parameter of every effect, what a raw decodes to is what the package's
// `readSetting` answers for the unit holding that raw, and what a value is planned as is what its `dryRunSetting`
// plans, both through a unit whose selectors hold the effect.
import { describe, expect, it } from "vitest";
import { FX_RETURN_RULES, INSERT_FX_PARAMETER_RULES } from "@urx/device-control/catalog";
import type { ContextStopsRule, ValueRule } from "@urx/device-control/catalog";
import { dryRunSetting, OperationContext, readSetting } from "@urx/device-control/operations";
import {
  decodeParameter,
  encodeParameter,
  fxContextSlot,
  fxEffectOf,
  fxParameterAt,
  insertEffectLayout,
  insertEffectOf,
  insertParameterAt,
  parameterWritesBackAsIs,
  plannedParameter,
  ruleOf,
  type EffectParameterTarget,
  type InsertDomain,
} from "./effect-setting";

/** A unit holding `raws` by "paramId:x:y", every other address at 4294967295 (No Effect); reads only. */
function unitWith(raws: Record<string, string>) {
  let ticket = 0;
  const operation = { cancel() {}, finish() {} };
  const read = (address: { paramId: number; x: number; y: number }) => ({
    kind: "success",
    value: raws[`${address.paramId}:${address.x}:${address.y}`] ?? "4294967295",
    evidence: { state: "read" },
  });
  return {
    createOperation: () => operation,
    newRequestTicket: () => `t${++ticket}`,
    getNumeric: async (address: { paramId: number; x: number; y: number }) => read(address),
    getText: async () => ({ kind: "failure" }),
    getName: async () => ({ kind: "failure" }),
    setNumeric: async () => ({ kind: "failure" }),
    setText: async () => ({ kind: "failure" }),
    prepareSubscription: () => {
      throw new Error("no subscription here");
    },
    adoptResult: async () => undefined,
    failDelivery: async () => undefined,
  };
}

type Rule = ValueRule | ContextStopsRule;

/** Raws that sample `rule`: every raw of a small window, the ends and a spread of a large one, and the raw past
 *  each end — and a sentinel's raws and a selector's No Effect wherever a rule has them, which effect-setting.ts reads
 *  for no effect parameter, so a rule that gains one is told apart here. */
function rawsOf(rule: Rule, stops?: readonly number[]): number[] {
  const window = (low: number, high: number): number[] => {
    if (high - low <= 300) return Array.from({ length: high - low + 3 }, (_, i) => low - 1 + i);
    const spread = Array.from({ length: 41 }, (_, i) => Math.round(low + ((high - low) * i) / 40));
    return [low - 1, ...spread, low + 1, high - 1, high + 1];
  };
  switch (rule.kind) {
    case "switch":
      return [-1, 0, 1, 2];
    case "choice":
      return window(0, rule.choices.length - 1);
    case "selector":
      return [
        0,
        ...(rule.none ? [Number(rule.none.raw)] : []),
        ...rule.choices.map((c) => Number(c.raw)),
        Number(rule.choices[rule.choices.length - 1]!.raw) + 1,
      ];
    case "numeric-set":
      return window(0, 127);
    case "grid": {
      const offset = rule.offset ?? 0;
      const sentinel = rule.sentinel ? [Number(rule.sentinel.raw), ...(rule.sentinel.reads ?? []).map(Number)] : [];
      return [
        ...new Set([
          ...sentinel,
          ...window(Math.round(rule.min * rule.scale) + offset, Math.round(rule.max * rule.scale) + offset),
        ]),
      ];
    }
    case "stops": {
      const sentinel = rule.sentinel ? [Number(rule.sentinel.raw), ...(rule.sentinel.reads ?? []).map(Number)] : [];
      return [...new Set([...sentinel, ...window(rule.ordinal ?? 0, (rule.ordinal ?? 0) + rule.stops.length - 1)])];
    }
    case "context-stops":
      return window(0, (stops?.length ?? 1) - 1);
    default:
      return [];
  }
}

/** Every Insert-FX parameter target of `domain`, with its slot and rule. */
function insertTargets(domain: InsertDomain) {
  const id = domain === "input" ? "channel.insert-fx.parameter" : "bus.insert-fx.parameter";
  const rules = INSERT_FX_PARAMETER_RULES[id];
  const out: { target: EffectParameterTarget; slot: number; rule: Rule; engine: number }[] = [];
  for (const [effect, effectRule] of Object.entries(rules.effects)) {
    for (const [parameter, field] of Object.entries(effectRule!.parameters)) {
      const f = field as { slot?: number; bands?: Record<string, number>; value: Rule };
      if (f.slot !== undefined)
        out.push({ target: { id, effect, parameter }, slot: f.slot, rule: f.value, engine: effectRule!.engine });
      for (const [band, slot] of Object.entries(f.bands ?? {}))
        out.push({ target: { id, effect, parameter, band }, slot, rule: f.value, engine: effectRule!.engine });
    }
  }
  return out;
}

/** The package target `target` names on the holder each domain's case uses: CH1, and STEREO. */
const packageTarget = (target: EffectParameterTarget) =>
  target.id === "channel.insert-fx.parameter"
    ? { channel: 1, effect: target.effect, parameter: target.parameter }
    : target.id === "bus.insert-fx.parameter"
      ? {
          bus: "stereo",
          effect: target.effect,
          parameter: target.parameter,
          ...(target.band ? { band: target.band } : {}),
        }
      : { bus: "fx-1", effect: target.effect, parameter: target.parameter };

/** The selector raw the package expects for an Insert-FX effect. */
const insertRaw = (domain: InsertDomain, effect: string): string => {
  const rule =
    INSERT_FX_PARAMETER_RULES[domain === "input" ? "channel.insert-fx.parameter" : "bus.insert-fx.parameter"];
  return rule.selector.choices.find((c) => c.token === effect)!.raw;
};

async function packageRead(model: string, id: string, target: unknown, raws: Record<string, string>) {
  const context = new OperationContext(unitWith(raws) as never, model);
  try {
    return {
      value: (await (readSetting as unknown as (...a: unknown[]) => Promise<{ value: unknown }>)(context, id, target))
        .value,
    };
  } catch (error) {
    return { error: (error as { code?: string }).code ?? String(error) };
  } finally {
    context.finish();
  }
}

async function packagePlan(model: string, id: string, target: unknown, value: unknown, raws: Record<string, string>) {
  const context = new OperationContext(unitWith(raws) as never, model);
  try {
    return {
      planned: (
        await (dryRunSetting as unknown as (...a: unknown[]) => Promise<{ planned: unknown }>)(
          context,
          id,
          target,
          value,
        )
      ).planned,
    };
  } catch (error) {
    return { error: (error as { code?: string }).code ?? String(error) };
  } finally {
    context.finish();
  }
}

describe("effect tokens and slots", () => {
  it("names every Insert-FX selector raw as the package does, No Effect as -1 or its unsigned raw", () => {
    expect(insertEffectOf("input", -1)).toBe("none");
    expect(insertEffectOf("input", 4294967295)).toBe("none");
    expect(insertEffectOf("input", 256)).toBe("clean");
    expect(insertEffectOf("input", 512)).toBe("pitch-fix");
    expect(insertEffectOf("output", 1792)).toBe("multi-band-comp");
    expect(insertEffectOf("output", 256)).toBeUndefined();
    expect(insertEffectOf("input", 1792)).toBeUndefined();
  });

  it("names an FX type by the bus that offers it", () => {
    expect(fxEffectOf("fx-1", 0)).toBe("rev-x-hall");
    expect(fxEffectOf("fx-2", 768)).toBe("rev-r3-hall");
    expect(fxEffectOf("fx-2", 0)).toBeUndefined();
    expect(fxEffectOf("fx-1", 768)).toBeUndefined();
    expect(fxEffectOf("fx-2", 1025)).toBe("ping-pong");
  });

  it("finds every parameter of every effect at its own slot, a band parameter with its band", () => {
    for (const domain of ["input", "output"] as const)
      for (const { target, slot } of insertTargets(domain))
        expect(insertParameterAt(domain, target.effect, slot)).toEqual({
          parameter: target.parameter,
          ...(target.band ? { band: target.band } : {}),
        });
    for (const [effect, rule] of Object.entries(FX_RETURN_RULES["bus.fx.parameter"].effects))
      for (const [parameter, field] of Object.entries(rule!.parameters))
        expect(fxParameterAt(effect, (field as { slot: number }).slot)).toEqual({ parameter });
    expect(insertParameterAt("input", "pitch-fix", 9)).toBeUndefined();
    expect(insertParameterAt("output", "compander-s", 1)).toBeUndefined();
  });
});

describe("decodeParameter", () => {
  it("decodes every raw of every Insert-FX parameter as the package's read does", async () => {
    for (const domain of ["input", "output"] as const) {
      for (const { target, slot, rule, engine } of insertTargets(domain)) {
        const selector = domain === "input" ? "135:0:0" : "578:0:0";
        for (const raw of rawsOf(rule)) {
          const read = await packageRead("URX44V", target.id, packageTarget(target), {
            [selector]: insertRaw(domain, target.effect),
            [`${engine}:0:${slot}`]: String(raw),
          });
          const ours = decodeParameter(target, raw);
          if ("error" in read) expect([target, raw, ours]).toEqual([target, raw, undefined]);
          else expect([target, raw, ours]).toEqual([target, raw, read.value]);
        }
      }
    }
  });

  it("decodes every raw of every FX parameter as the package's read does, Reverb Time in each Room Size", async () => {
    const rules = FX_RETURN_RULES["bus.fx.parameter"];
    for (const [effect, effectRule] of Object.entries(rules.effects)) {
      const selector = effectRule!.selector["fx-1"] ?? effectRule!.selector["fx-2"]!;
      const bus = effectRule!.selector["fx-1"] !== undefined ? "fx-1" : "fx-2";
      const at = rules.buses[bus]!;
      for (const [parameter, field] of Object.entries(effectRule!.parameters)) {
        const f = field as { slot: number; value: Rule };
        const rooms = f.value.kind === "context-stops" ? [0, 7, 19, 31] : [undefined];
        for (const roomSize of rooms) {
          const stops = f.value.kind === "context-stops" ? f.value.contexts[effect]![roomSize!] : undefined;
          const target: EffectParameterTarget = {
            id: "bus.fx.parameter",
            effect,
            parameter,
            ...(roomSize === undefined ? {} : { roomSize }),
          };
          for (const raw of rawsOf(f.value, stops)) {
            const read = await packageRead(
              "URX44V",
              "bus.fx.parameter",
              { bus, effect, parameter },
              {
                [`${at.selector}:0:0`]: selector,
                [`${at.array}:0:${f.slot}`]: String(raw),
                ...(roomSize === undefined ? {} : { [`${at.array}:0:12`]: String(roomSize) }),
              },
            );
            const ours = decodeParameter(target, raw);
            if ("error" in read) expect([target, raw, ours]).toEqual([target, raw, undefined]);
            else expect([target, raw, ours]).toEqual([target, raw, read.value]);
          }
        }
      }
    }
  });
});

describe("encodeParameter and plannedParameter", () => {
  it("encodes every value a raw decodes to back to that raw, except a value with two raws", () => {
    for (const domain of ["input", "output"] as const)
      for (const { target, rule } of insertTargets(domain))
        for (const raw of rawsOf(rule)) {
          const value = decodeParameter(target, raw);
          if (value !== undefined) expect([target, raw, encodeParameter(target, value)]).toEqual([target, raw, raw]);
        }
  });

  it("plans each Insert-FX value as the package's dry run does, an off-step value on the write step", async () => {
    for (const domain of ["input", "output"] as const) {
      for (const { target, slot, rule, engine } of insertTargets(domain)) {
        const selector = domain === "input" ? "135:0:0" : "578:0:0";
        const values = rawsOf(rule)
          .map((raw) => decodeParameter(target, raw))
          .filter((v): v is number | boolean | string => v !== undefined);
        // An off-step request too, for a grid with a coarser write step than the wire's.
        if (rule.kind === "grid" && rule.step !== undefined)
          values.push(rule.min + rule.step / 3, rule.min + rule.step / 2);
        for (const value of values) {
          const plan = await packagePlan("URX44V", target.id, packageTarget(target), value, {
            [selector]: insertRaw(domain, target.effect),
            [`${engine}:0:${slot}`]: "0",
          });
          const ours = (() => {
            try {
              return { planned: plannedParameter(target, value) };
            } catch {
              return { error: "invalid_input" };
            }
          })();
          expect([target, value, ours]).toEqual([target, value, "error" in plan ? { error: "invalid_input" } : plan]);
        }
      }
    }
  });

  it("writes back as it is a raw on the write step, and not an off-step Compander value or a Rev.R3 HPF raw 1…5", () => {
    const threshold: EffectParameterTarget = {
      id: "channel.insert-fx.parameter",
      effect: "compander-h",
      parameter: "threshold",
    };
    expect(parameterWritesBackAsIs(threshold, -1000)).toBe(true);
    expect(parameterWritesBackAsIs(threshold, -1005)).toBe(false);
    const hpf: EffectParameterTarget = { id: "bus.fx.parameter", effect: "rev-r3-hall", parameter: "hpf" };
    expect(parameterWritesBackAsIs(hpf, 0)).toBe(true);
    expect(parameterWritesBackAsIs(hpf, 3)).toBe(false);
    expect(decodeParameter(hpf, 3)).toBe("thru");
    const time: EffectParameterTarget = { id: "bus.fx.parameter", effect: "ping-pong", parameter: "delay-time" };
    expect(parameterWritesBackAsIs(time, 120)).toBe(true);
    expect(parameterWritesBackAsIs(time, 125)).toBe(false);
  });
});

describe("the selectors and the FX type through the package adapter", () => {
  it("encodes an Insert-FX selector's No Effect as its raw, and decodes it back", async () => {
    const { decodeSetting, encodeSetting } = await import("./package-setting");
    const channel = { model: "URX44V", id: "channel.insert-fx.type", target: { channel: 2 } } as const;
    expect(encodeSetting(channel, "none")).toBe(4294967295);
    expect(encodeSetting(channel, "pitch-fix")).toBe(512);
    expect(decodeSetting(channel, 4294967295)).toBe("none");
    const mix = { model: "URX22", id: "bus.insert-fx.type", target: { bus: "mix-1" } } as const;
    expect(encodeSetting(mix, "multi-band-comp")).toBe(1792);
    expect(decodeSetting(mix, 256)).toBeUndefined();
  });

  it("takes the FX type's menu from the bus it is on", async () => {
    const { decodeSetting, encodeSetting } = await import("./package-setting");
    const fx2 = { model: "URX44V", id: "bus.fx.type", target: { bus: "fx-2" } } as const;
    expect(encodeSetting(fx2, "rev-r3-room")).toBe(769);
    expect(decodeSetting(fx2, 769)).toBe("rev-r3-room");
    expect(decodeSetting(fx2, 0)).toBeUndefined();
    const fx1 = { model: "URX44V", id: "bus.fx.type", target: { bus: "fx-1" } } as const;
    expect(encodeSetting(fx1, "rev-x-plate")).toBe(2);
    expect(() => encodeSetting(fx1, "rev-r3-room")).toThrow();
  });

  it("decodes a Reverb Time raw in the Room Size the setting carries", async () => {
    const { decodeSetting } = await import("./package-setting");
    const at = (roomSize: number) =>
      ({
        model: "URX44V",
        id: "bus.fx.parameter",
        target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" },
        roomSize,
      }) as const;
    expect(decodeSetting(at(0), 23)).not.toBe(decodeSetting(at(31), 23));
    expect(decodeSetting({ ...at(0), roomSize: undefined }, 23)).toBeUndefined();
  });
});

describe("the unwritten effect raws the fakes answer", () => {
  it("answers, at every FX array slot whose raw 0 the package refuses, a raw it reads, and No Effect at the selectors", async () => {
    const { EFFECT_FACTORY_RAW_AT, EFFECT_FACTORY_RAW_BY_PARAM } = await import("./processing-factory.test-util");
    const { FX_EFFECT_TYPE_DEFAULT, fxParams } = await import("./fx-effect");
    for (const id of [135, 578, 671]) expect(EFFECT_FACTORY_RAW_BY_PARAM[id], `${id}`).toBe(4294967295);
    for (const [fx, bus, array] of [
      [0, "fx-1", 681],
      [1, "fx-2", 685],
    ] as const) {
      const type = FX_EFFECT_TYPE_DEFAULT[fx];
      const effect = fxEffectOf(bus, type)!;
      const roomSize = EFFECT_FACTORY_RAW_AT[`${array}:0:12`];
      for (const d of fxParams(type)) {
        const at = fxParameterAt(effect, d.slot);
        if (!at) continue;
        const target: EffectParameterTarget = {
          id: "bus.fx.parameter",
          effect,
          parameter: at.parameter,
          ...(at.parameter === "reverb-time" ? { roomSize } : {}),
        };
        const held = EFFECT_FACTORY_RAW_AT[`${array}:0:${d.slot}`];
        expect([effect, d.slot, held !== undefined && decodeParameter(target, held) !== undefined]).toEqual([
          effect,
          d.slot,
          true,
        ]);
        // Both ways: a slot whose 0 the package refuses is in the table.
        if (decodeParameter(target, 0) === undefined) expect(held, `${array}:0:${d.slot}`).not.toBeUndefined();
      }
    }
  });
});

// What the codec refuses: an effect, parameter or slot no rule names, a raw that is no whole number or that a Reverb
// Time read in no Room Size has, and a value of another kind than the parameter's, off its grid or stops, or past its
// range. The package refuses each of these the same way; these are the router's own answers to them.
describe("what the codec refuses", () => {
  const input = (effect: string, parameter: string): EffectParameterTarget => ({
    id: "channel.insert-fx.parameter",
    effect,
    parameter,
  });
  const threshold = input("compander-h", "threshold");
  const output = input("clean", "output");
  const reverbTime = (roomSize?: number): EffectParameterTarget => ({
    id: "bus.fx.parameter",
    effect: "rev-x-hall",
    parameter: "reverb-time",
    ...(roomSize === undefined ? {} : { roomSize }),
  });

  it("names no parameter for an effect or a slot no rule has", () => {
    expect(insertParameterAt("input", "no-such-effect", 6)).toBeUndefined();
    expect(insertParameterAt("output", "compander-h", 999)).toBeUndefined();
    expect(fxParameterAt("no-such-effect", 7)).toBeUndefined();
    expect(fxParameterAt("rev-x-hall", 999)).toBeUndefined();
    expect(insertEffectLayout("input", "none")).toBeUndefined();
    expect(fxContextSlot("rev-x-hall", "room-size")).toBeUndefined();
  });

  it("decodes no raw of a parameter no rule has, no raw that is not a whole number, and no Reverb Time in no Room Size", () => {
    expect(decodeParameter(input("compander-h", "no-such-parameter"), 0)).toBeUndefined();
    expect(decodeParameter(threshold, -1000.5)).toBeUndefined();
    expect(decodeParameter(threshold, Number.NaN)).toBeUndefined();
    expect(decodeParameter(reverbTime(), 23)).toBeUndefined();
    expect(decodeParameter(reverbTime(999), 23)).toBeUndefined();
    expect(decodeParameter(reverbTime(31), 23)).not.toBeUndefined();
  });

  it("encodes no value of another kind, off the grid or the stops, or of a parameter no rule has", () => {
    const stop = decodeParameter(output, (ruleOf(output) as { ordinal: number }).ordinal) as number;
    const refused: [EffectParameterTarget, unknown][] = [
      [input("compander-h", "no-such-parameter"), 0],
      [input("clean", "gate"), "on"],
      [input("clean", "mic-position"), "nowhere"],
      [input("clean", "speaker-type"), "no-such-cabinet"],
      [input("pitch-fix", "limit-low"), 200],
      [input("pitch-fix", "limit-low"), "C4"],
      [threshold, "loud"],
      [threshold, -10.123],
      [output, "loud"],
      [output, stop + 0.001],
      [reverbTime(31), "long"],
      [reverbTime(31), 0.0001],
      [reverbTime(), 1],
    ];
    for (const [target, value] of refused)
      expect(() => encodeParameter(target, value as never), `${target.parameter} ${String(value)}`).toThrow(
        "has no raw value",
      );
    expect(encodeParameter(output, stop)).toBe((ruleOf(output) as { ordinal: number }).ordinal);
  });

  it("plans no value of another kind, past the range, or of a parameter no rule has", () => {
    const rule = ruleOf(output) as { stops: readonly number[]; scale: number };
    const first = (rule.stops[0] as number) / rule.scale;
    const last = (rule.stops[rule.stops.length - 1] as number) / rule.scale;
    const refused: [EffectParameterTarget, unknown][] = [
      [input("compander-h", "no-such-parameter"), 0],
      [threshold, "loud"],
      [threshold, -60],
      [threshold, 1],
      [output, "loud"],
      [output, first - 1],
      [output, last + 1],
      [reverbTime(), 1],
      [input("clean", "mic-position"), "nowhere"],
      [input("clean", "gate"), 1],
    ];
    for (const [target, value] of refused)
      expect(() => plannedParameter(target, value as never), `${target.parameter} ${String(value)}`).toThrow("refuses");
    expect(plannedParameter(output, first)).toBe(first);
    expect(plannedParameter(input("clean", "gate"), true)).toBe(true);
  });

  it("does not take a raw the parameter does not read as one it writes back as it is", () => {
    expect(parameterWritesBackAsIs(threshold, 5)).toBe(false);
    expect(parameterWritesBackAsIs(input("compander-h", "no-such-parameter"), 0)).toBe(false);
  });
});
