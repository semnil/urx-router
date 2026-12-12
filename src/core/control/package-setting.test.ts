// The control package's codec for the families the router takes from it (the input stage, the basic
// channel controls, a channel's processing, the sends and the bus controls, the outputs, the oscillator, the device
// controls;
// the Insert FX and the FX returns are effect-setting.test.ts's), as the router
// keeps the raw value beside a command: what a raw decodes to, what the package writes for a value,
// and whether a raw the unit holds is one the package writes back as it is.
import { describe, expect, it } from "vitest";
import {
  decodeInput,
  decodeSetting,
  encodeSetting,
  plannedOf,
  plannedValue,
  rawOf,
  readsUnitFirst,
  ruleFor,
  valueOfRaw,
  textOfSetting,
  valueOfText,
  writesBackAsIs,
} from "./package-setting";
import type { PackageSetting, PackageValue } from "./package-setting";
import { channelOf, mixerChannelOf } from "./input-targets";
import { PARAMS } from "./params";
import { MONO_CHANNELS, STEREO_CHANNELS, settingDefinitions } from "@urx/device-control/catalog";
import { settingHandlers } from "@urx/device-control/operations";
import {
  DEVICE_FACTORY_RAW,
  OSCILLATOR_FACTORY_RAW,
  OUTPUT_FACTORY_RAW,
  PROCESSING_FACTORY_RAW,
  PROCESSING_FACTORY_TEXT,
  RECORDER_FACTORY_RAW,
} from "./processing-factory.test-util";
import { getModel } from "../../models";
import { refusedAnnouncement } from "./device-settings";
import { decodeLcdElement, encodeLcdElement, type LcdElement } from "./lcd-selection";
import { stereoIndexMap } from "./translate";

const gain: PackageSetting = { model: "URX44V", id: "input.gain", target: { input: 3 } };
const source: PackageSetting = { model: "URX44V", id: "source.gain", target: { source: "aux" } };
const phantom: PackageSetting = { model: "URX44V", id: "input.phantom", target: { input: 3 } };

describe("decodeInput", () => {
  it("decodes a gain in centi-dB within its range, and refuses one outside it", () => {
    expect(decodeInput("input.gain", -800)).toBe(-8);
    expect(decodeInput("input.gain", 7000)).toBe(70);
    expect(decodeInput("input.gain", -750)).toBe(-7.5);
    expect(decodeInput("input.gain", 7100)).toBeUndefined();
    expect(decodeInput("source.gain", 2400)).toBe(24);
    expect(decodeInput("source.gain", 2500)).toBeUndefined();
    expect(decodeInput("input.gain", 0.5)).toBeUndefined();
  });

  it("decodes a switch as 1 / 0 exactly", () => {
    expect(decodeInput("input.phantom", 1)).toBe(true);
    expect(decodeInput("input.hi-z", 0)).toBe(false);
    expect(decodeInput("input.clip-safe", 2)).toBeUndefined();
  });
});

describe("plannedValue", () => {
  it("writes a gain in whole dB, a half-dB tie rounding down", () => {
    expect(plannedValue(gain, 12.5)).toBe(12);
    expect(plannedValue(gain, -0.5)).toBe(-1);
    expect(plannedValue(source, 2.6)).toBe(3);
    expect(plannedValue(phantom, true)).toBe(true);
  });

  it("refuses a gain outside its range", () => {
    expect(() => plannedValue(gain, 71)).toThrow();
  });
});

describe("writesBackAsIs", () => {
  it("says whether the package would write the unit's raw back as it is", () => {
    expect(writesBackAsIs(gain, 1200)).toBe(true);
    expect(writesBackAsIs(gain, 1250)).toBe(false);
    expect(writesBackAsIs(source, -250)).toBe(false);
    expect(writesBackAsIs(phantom, 1)).toBe(true);
  });

  it("answers no for a raw the package would refuse to write at all", () => {
    expect(writesBackAsIs(gain, 9000)).toBe(false);
  });

  it("round-trips a raw through the plan value it stands for", () => {
    expect(rawOf("input.gain", plannedOf("input.gain", -750))).toBe(-750);
    expect(rawOf("input.phantom", plannedOf("input.phantom", 1))).toBe(1);
  });
});

describe("the basic channel controls", () => {
  const at = (id: PackageSetting["id"], channel: number, side?: "left" | "right"): PackageSetting => ({
    model: "URX44V",
    id,
    target: side ? { channel, side } : { channel },
  });

  it("encode each value the way the package decodes it, and back", () => {
    for (const [setting, value] of [
      [at("channel.on", 1), true],
      [at("channel.on", 5), false],
      [at("channel.fader", 1), -12.5],
      [at("channel.fader", 1), "-inf"],
      [at("channel.fader", 7), 10],
      [at("channel.pan", 3), -63],
      [at("channel.polarity", 1), "inverted"],
      [at("channel.polarity", 5, "right"), "normal"],
      [at("channel.pan-mode", 3), "balance"],
      [at("channel.color", 2), "off"],
      [at("channel.rec-point", 1), "pre-gate"],
      [at("channel.rec-point", 9), "pre-eq"],
      [at("channel.stereo-assign", 11), true],
      [at("channel.stereo-link", 1), true],
    ] as const) {
      const raw = encodeSetting(setting, value);
      expect(decodeSetting(setting, raw), `${setting.id} ${String(value)}`).toBe(value);
      expect(valueOfRaw(setting, raw)).toBe(value);
    }
  });

  it("refuse a raw outside what the channel takes", () => {
    // A stereo channel has only PRE EQ and PRE FADER; a mono one all five stages.
    expect(decodeSetting(at("channel.rec-point", 5), 0)).toBeUndefined();
    expect(decodeSetting(at("channel.rec-point", 1), 0)).toBe("pre-gate");
    expect(decodeSetting(at("channel.on", 1), 2)).toBeUndefined();
    expect(decodeSetting(at("channel.pan", 1), 64)).toBeUndefined();
    expect(decodeSetting(at("channel.fader", 1), 1001)).toBeUndefined();
    expect(decodeSetting(at("channel.color", 1), 11)).toBeUndefined();
    expect(() => valueOfRaw(at("channel.rec-point", 5), 0)).toThrow(/no value for raw 0/);
  });

  it("refuse to encode a value the setting has no raw for", () => {
    expect(() => encodeSetting(at("channel.rec-point", 5), "pre-gate")).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.pan-mode", 1), "bal")).toThrow(/no raw value/);
    // A value of the wrong kind for its rule: a switch given a number, a level a word, a choice a
    // number, a name (a text rule, not a numeric one) anything.
    expect(() => encodeSetting(at("channel.on", 1), 1)).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.fader", 1), "loud")).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.color", 1), 3)).toThrow(/no raw value/);
    expect(() => encodeSetting(at("channel.name", 1), "Vox")).toThrow(/no raw value/);
  });

  // A raw that is no integer is no raw value of any setting; a setting or a channel the package
  // has no rule for is a fault of the caller, not a value to guess at.
  it("refuse a raw that is no integer, and a setting or channel the package has nothing for", () => {
    expect(decodeSetting(at("channel.fader", 1), 0.5)).toBeUndefined();
    expect(decodeSetting(at("channel.fader", 1), Number.NaN)).toBeUndefined();
    const unknown = { ...at("channel.on", 1), id: "channel.unknown" } as unknown as PackageSetting;
    expect(() => decodeSetting(unknown, 0)).toThrow(/no package decoder/);
    expect(() => encodeSetting(at("channel.rec-point", 99), "pre-eq")).toThrow(/no channel\.rec-point rule/);
  });

  it("plan a fader on its 0.01 dB grid and a pan on whole steps, a tie rounding down", () => {
    expect(plannedValue(at("channel.fader", 1), 0.005)).toBe(0);
    expect(plannedValue(at("channel.fader", 1), -0.005)).toBe(-0.01);
    expect(plannedValue(at("channel.pan", 1), 0.5)).toBe(0);
    expect(plannedValue(at("channel.pan", 1), -0.5)).toBe(-1);
    expect(() => plannedValue(at("channel.fader", 1), 10.5)).toThrow();
  });
});

// A command for a mixer channel goes through the package with that channel's number; any other node
// is a caller's fault, named rather than written around the package.
describe("mixerChannelOf", () => {
  it("gives a mixer channel's number and refuses any other node", () => {
    expect(mixerChannelOf("ch3")).toBe(3);
    expect(mixerChannelOf("ch_5_6")).toBe(5);
    expect(() => mixerChannelOf("bus.mix1")).toThrow("bus.mix1 is no mixer channel");
  });
});

type Rule = { kind: string } & Record<string, unknown>;
const definitions = settingDefinitions as unknown as Record<string, { rule: { value: Rule; bands?: string[] } }>;

/** A value of each kind the rule `rule` takes, at `model`: its ends, its sentinel, its every choice. */
const samples = (rule: Rule, model: string): PackageValue[] => {
  switch (rule.kind) {
    case "switch":
      return [true, false];
    case "choice":
      return [...(rule.choices as string[])];
    case "grid": {
      const out: PackageValue[] = [rule.min as number, rule.max as number];
      if (rule.sentinel) out.push((rule.sentinel as { value: string }).value);
      return out;
    }
    case "stops": {
      const stops = rule.stops as number[];
      const out: PackageValue[] = stops.map((s) => s / (rule.scale as number));
      if (rule.sentinel) out.push((rule.sentinel as { value: string }).value);
      return out;
    }
    case "numeric-set":
      return [...(rule.values as number[])];
    case "selector":
      return (rule.choices as { token: string }[]).map((c) => c.token);
    case "port-choice": {
      const tokens = ((rule.byModel as Record<string, { token: string }[]>)[model] ?? []).map((c) => c.token);
      const writes = rule.writes as string[] | undefined;
      return [...tokens, (rule.none as { value: string }).value].filter((t) => !writes || writes.includes(t));
    }
    case "flag":
      return [true, false];
    case "stereo-selection":
      return STEREO_CHANNELS[model as keyof typeof STEREO_CHANNELS].flatMap((n) => [
        `channel-${n}-left`,
        `channel-${n}-right`,
      ]);
    default:
      throw new Error(`no samples for a ${rule.kind} rule`);
  }
};

// The channel processing (K35 "Channel processing"): every value of every setting the family
// holds, on every channel of every model, encodes to a raw the package reads back as that value.
// The values are taken from the rules themselves, so a rule kind the encode does not know fails
// here rather than in an emit.
describe("the channel processing", () => {
  const ids = Object.keys(definitions).filter(
    (id) => /^channel\.(processing-mode|hpf|gate|comp|eq|ssmcs|ducker)/.test(id) && id !== "channel.ssmcs.preset",
  ) as PackageSetting["id"][];

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const) {
      for (const id of ids) {
        const def = definitions[id]!.rule;
        for (const channel of [...MONO_CHANNELS[model], ...STEREO_CHANNELS[model]]) {
          const bands = def.bands ?? [undefined];
          for (const band of bands) {
            const setting = {
              model,
              id,
              target: band === undefined ? { channel } : { channel, band },
            } as PackageSetting;
            let rule: Rule;
            try {
              rule = ruleFor(setting) as unknown as Rule;
            } catch {
              continue; // the channel kind or the band lacks the setting
            }
            for (const value of samples(rule, model)) {
              let planned: PackageValue;
              try {
                planned = plannedValue(setting, value);
              } catch {
                continue; // a value the package does not write there (a read-only stop, an unsupported port)
              }
              const raw = encodeSetting(setting, planned);
              expect(
                decodeSetting(setting, raw),
                `${model} ${id} ${JSON.stringify(setting.target)} ${String(planned)}`,
              ).toBe(planned);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  // The fakes answer the factory raw where the package refuses 0 (processing-factory.test-util.ts):
  // every such address is in the table, and each value there is one the package reads.
  it("have a factory raw for every address whose raw 0 the package refuses", () => {
    const refusing = new Set<number>();
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const id of ids)
        for (const channel of [...MONO_CHANNELS[model], ...STEREO_CHANNELS[model]])
          for (const band of definitions[id]!.rule.bands ?? [undefined]) {
            const setting = {
              model,
              id,
              target: band === undefined ? { channel } : { channel, band },
            } as PackageSetting;
            let paramId: number;
            try {
              ruleFor(setting);
              const handler = (
                settingHandlers as unknown as Record<
                  string,
                  { locate: (m: string, t: unknown) => { at: { paramId: number } } }
                >
              )[id]!;
              paramId = handler.locate(model, setting.target).at.paramId;
            } catch {
              continue;
            }
            const factory = PROCESSING_FACTORY_RAW[paramId];
            if (decodeSetting(setting, 0) === undefined) refusing.add(paramId);
            if (factory !== undefined)
              expect(
                decodeSetting(setting, factory),
                `${model} ${id} ${JSON.stringify(setting.target)} ${factory}`,
              ).toBeDefined();
          }
    expect([...refusing].sort((a, b) => a - b)).toEqual(Object.keys(PROCESSING_FACTORY_RAW).map(Number));
  });

  // And the factory text where the package refuses a blank: the SSMCS preset, on every channel
  // that has one.
  it("have a factory text for the SSMCS preset, which refuses a blank, on every channel", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const channel of MONO_CHANNELS[model]) {
        const setting: PackageSetting = { model, id: "channel.ssmcs.preset", target: { channel } };
        const handler = (
          settingHandlers as unknown as Record<
            string,
            { locate: (m: string, t: unknown) => { at: { paramId: number } } }
          >
        )["channel.ssmcs.preset"]!;
        const paramId = handler.locate(model, setting.target).at.paramId;
        expect(() => valueOfText(setting, ""), `${model} ${channel}`).toThrow();
        expect(valueOfText(setting, PROCESSING_FACTORY_TEXT[paramId]!), `${model} ${channel}`).toBe(1);
        checked++;
      }
    expect(checked).toBeGreaterThan(0);
    expect(Object.keys(PROCESSING_FACTORY_TEXT).map(Number)).toEqual([PARAMS.SWEET_SPOT_DATA.id]);
  });
});

// The sends and the bus controls (K35 "Sends and buses"): every value of every setting, at every
// send and every bus the package addresses on every model, encodes to a raw the package reads back
// as that value. A bus's name is text, which no raw carries.
describe("the sends and the bus controls", () => {
  const ids: PackageSetting["id"][] = [
    "send.on",
    "send.level",
    "send.pan",
    "send.tap",
    "bus.on",
    "bus.fader",
    "bus.balance",
    "bus.type",
    "bus.pan-link",
    "bus.stereo-assign",
    "bus.color",
  ];
  const buses = ["stereo", "mix-1", "mix-2", "fx-1", "fx-2", "stream", "monitor-1", "monitor-2"] as const;

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const) {
      const sources = [...MONO_CHANNELS[model], ...STEREO_CHANNELS[model]].map((c) => `channel-${c}`);
      sources.push("fx-1", "fx-2");
      const targets = ids.flatMap((id): Pick<PackageSetting, "id" | "target">[] =>
        id.startsWith("send.")
          ? sources.flatMap((source) => buses.map((destination) => ({ id, target: { source, destination } })))
          : buses.map((bus) => ({ id, target: { bus } })),
      );
      for (const { id, target } of targets) {
        const setting = { model, id, target } as PackageSetting;
        let rule: Rule;
        try {
          rule = ruleFor(setting) as unknown as Rule;
        } catch {
          continue; // the send or the bus lacks the setting
        }
        for (const value of samples(rule, model)) {
          let planned: PackageValue;
          try {
            planned = plannedValue(setting, value);
          } catch {
            continue; // a value the package does not write there
          }
          const raw = encodeSetting(setting, planned);
          expect(decodeSetting(setting, raw), `${model} ${id} ${JSON.stringify(target)} ${String(planned)}`).toBe(
            planned,
          );
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
  });
});

// The outputs (K35 "Outputs and monitoring") the router writes through the package: every value of
// every setting, at every bus, band and PHONES output the package addresses on every model, encodes to
// a raw the package reads back as that value; and the fakes answer the factory raw at each of their
// addresses whose raw 0 the package refuses.
describe("the outputs", () => {
  const busIds: PackageSetting["id"][] = [
    "bus.eq.type",
    "bus.eq.on",
    "bus.peq.one-knob.on",
    "bus.peq.one-knob.type",
    "bus.peq.one-knob.level",
    "bus.delay.on",
    "bus.delay.time",
    "bus.delay.frame-rate",
    "bus.mono",
    "bus.cue-interrupt",
  ];
  const bandIds: PackageSetting["id"][] = [
    "bus.peq.band.on",
    "bus.peq.band.type",
    "bus.peq.band.q",
    "bus.peq.band.frequency",
    "bus.peq.band.gain",
  ];
  const buses = ["stereo", "mix-1", "mix-2", "fx-1", "fx-2", "stream", "monitor-1", "monitor-2"] as const;
  const targets = (): Pick<PackageSetting, "id" | "target">[] =>
    [
      ...busIds.flatMap((id) => buses.map((bus) => ({ id, target: { bus } }))),
      ...bandIds.flatMap((id) =>
        buses.flatMap((bus) => ["low", "low-mid", "high-mid", "high"].map((band) => ({ id, target: { bus, band } }))),
      ),
      ...(["phones-1", "phones-2"] as const).map((output) => ({ id: "output.level" as const, target: { output } })),
    ] as Pick<PackageSetting, "id" | "target">[];
  const at = (setting: PackageSetting): { paramId: number } =>
    (settingHandlers as unknown as Record<string, { locate: (m: string, t: unknown) => { at: { paramId: number } } }>)[
      setting.id
    ]!.locate(setting.model, setting.target).at;

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const { id, target } of targets()) {
        const setting = { model, id, target } as PackageSetting;
        let rule: Rule;
        try {
          at(setting);
          rule = ruleFor(setting) as unknown as Rule;
        } catch {
          continue; // the bus or the band lacks the setting
        }
        for (const value of samples(rule, model)) {
          const planned = plannedValue(setting, value);
          const raw = encodeSetting(setting, planned);
          expect(decodeSetting(setting, raw), `${model} ${id} ${JSON.stringify(target)} ${String(planned)}`).toBe(
            planned,
          );
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(300);
  });

  it("have a factory raw for every address whose raw 0 the package refuses", () => {
    const refusing = new Set<number>();
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const { id, target } of targets()) {
        const setting = { model, id, target } as PackageSetting;
        let paramId: number;
        try {
          paramId = at(setting).paramId;
        } catch {
          continue;
        }
        if (decodeSetting(setting, 0) === undefined) refusing.add(paramId);
        const factory = OUTPUT_FACTORY_RAW[paramId];
        if (factory !== undefined)
          expect(decodeSetting(setting, factory), `${model} ${id} ${JSON.stringify(target)} ${factory}`).toBeDefined();
      }
    expect([...refusing].sort((a, b) => a - b)).toEqual(Object.keys(OUTPUT_FACTORY_RAW).map(Number));
  });
});

// The device controls, integration and panel selection (K35 "Device controls, integration and panel selection"):
// every value of every setting the router reads or writes through the package, on every model that has it, encodes
// to a raw the package reads back as that value; the writes the package plans only against the unit (the sample
// rate, and Follow USB where the recorder is read first) are planned here as the exact value; and the fakes answer
// the factory raw at each address whose raw 0 the package refuses.
describe("the device controls", () => {
  const MODELS = ["URX22", "URX44", "URX44V"] as const;
  const DEVICE_WIDE = [
    "device.brightness",
    "device.auto-power-off",
    "device.auto-power-off-time",
    "device.language",
    "device.usb-suppression",
    "device.date-format",
    "device.time-format",
    "device.time-zone-index",
    "device.hdmi-hdcp",
    "device.hdmi-input-channels",
    "device.sample-rate",
    "device.follow-usb",
    "device.console-lock",
    "knob.bank",
    "integration.active",
    "panel.sends-target",
    "panel.stereo-selection",
  ] as const;
  const READ_ONLY = new Set(["device.console-lock", "knob.bank", "integration.active"]);
  const settings = (model: string): PackageSetting[] => [
    ...DEVICE_WIDE.map((id): PackageSetting => ({ model, id, target: {} })),
    ...(["fx-1", "fx-2"] as const).map((bus): PackageSetting => ({
      model,
      id: "integration.post-fader-source",
      target: { bus },
    })),
  ];
  const at = (setting: PackageSetting): number =>
    (settingHandlers as unknown as Record<string, { locate: (m: string, t: unknown) => { at: { paramId: number } } }>)[
      setting.id
    ]!.locate(setting.model, setting.target).at.paramId;
  /** Whether `model` has `setting`: the date and time on a URX44 / URX44V, HDMI on a URX44V. */
  const has = (setting: PackageSetting): boolean => {
    try {
      at(setting);
      return true;
    } catch {
      return false;
    }
  };

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of MODELS)
      for (const setting of settings(model)) {
        if (!has(setting)) continue;
        for (const value of samples(ruleFor(setting) as unknown as Rule, model)) {
          const planned = READ_ONLY.has(setting.id) ? value : plannedValue(setting, value);
          const raw = encodeSetting(setting, planned);
          expect(decodeSetting(setting, raw), `${model} ${setting.id} ${String(planned)}`).toBe(planned);
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(400);
  });

  it("are on the models that have them, and nowhere else", () => {
    const where = (id: string) => MODELS.filter((model) => has({ model, id, target: {} } as PackageSetting));
    for (const id of ["device.date-format", "device.time-format", "device.time-zone-index"])
      expect(where(id), id).toEqual(["URX44", "URX44V"]);
    for (const id of ["device.hdmi-hdcp", "device.hdmi-input-channels"]) expect(where(id), id).toEqual(["URX44V"]);
    expect(where("device.brightness")).toEqual([...MODELS]);
  });

  // The rate's write reads Follow USB first on every model, and the recorder on a URX44 / URX44V; Follow USB's reads
  // nothing first. The package does not preview the rate: the plan is the exact value, checked without traffic.
  it("plan a write that reads the unit first as its exact value, refusing one off the setting", () => {
    for (const model of MODELS) {
      const rate: PackageSetting = { model, id: "device.sample-rate", target: {} };
      const follow: PackageSetting = { model, id: "device.follow-usb", target: {} };
      expect(readsUnitFirst(rate), model).toBe(true);
      expect(readsUnitFirst(follow), model).toBe(false);
      for (const hz of [44100, 48000, 88200, 96000, 176400, 192000]) expect(plannedValue(rate, hz)).toBe(hz);
      for (const hz of [0, 47999, 48000.5, 32000]) expect(() => plannedValue(rate, hz), `${hz}`).toThrow();
      expect(plannedValue(follow, true)).toBe(true);
      expect(plannedValue(follow, false)).toBe(false);
      expect(writesBackAsIs(rate, 96000), "a member is written back as it is").toBe(true);
      expect(readsUnitFirst({ model, id: "device.brightness", target: {} })).toBe(false);
    }
  });

  it("read nothing whole for a knob's assignment, whose three strings are one setting", () => {
    expect(() => ruleFor({ model: "URX44V", id: "knob.assignment", target: { bank: 1, knob: "a" } })).toThrow(
      "no knob.assignment rule",
    );
  });

  // The LCD selection, as the router encodes an element (`encodeLcdElement`) and decodes a selection
  // (`decodeLcdElement`): the same raw for every channel, side and bus the selection names on every model, and the same
  // reading of every raw, where the package reads "unmapped" for one the router names nothing at.
  it("agree with the router's own LCD selection, both ways", () => {
    // The package's token of each bus the selection names.
    const bus: Record<string, string> = {
      "bus.fx1": "fx-1",
      "bus.fx2": "fx-2",
      "bus.stereo": "stereo",
      "bus.stream": "stream",
      "bus.mix1": "mix-1",
      "bus.mix2": "mix-2",
    };
    const tokenOf = ({ node, side }: LcdElement) =>
      bus[node] ?? `channel-${channelOf(node)}${side === null ? "" : side === "L" ? "-left" : "-right"}`;
    for (const id of MODELS) {
      const model = getModel(id);
      const setting: PackageSetting = { model: id, id: "panel.stereo-selection", target: {} };
      let named = 0;
      for (let raw = 0; raw <= 0x7ff; raw++) {
        const value = decodeSetting(setting, raw);
        const element = decodeLcdElement(model, raw);
        expect(value === "unmapped" ? null : value, `${id} ${raw}`).toBe(element ? tokenOf(element) : null);
        if (!element) continue;
        named++;
        expect(encodeSetting(setting, tokenOf(element)), `${id} ${tokenOf(element)}`).toBe(raw);
        expect(encodeLcdElement(model, element.node, element.side ?? "L"), `${id} ${element.node}`).toBe(raw);
      }
      // Every mono channel, both sides of every fixed stereo channel, and the six buses.
      const channels = model.nodes.filter((n) => channelOf(n.id) !== undefined);
      expect(named, id).toBe(channels.length + stereoIndexMap(model).size + 6);
      expect(decodeSetting(setting, 65536), "outside the selection's domain").toBeUndefined();
      expect(() => encodeSetting(setting, "unmapped"), "no one raw").toThrow();
    }
  });

  it("have a factory raw for every address whose raw 0 the package refuses", () => {
    const refusing = new Set<number>();
    for (const model of MODELS)
      for (const setting of settings(model)) {
        if (!has(setting)) continue;
        const paramId = at(setting);
        if (decodeSetting(setting, 0) === undefined) refusing.add(paramId);
        const factory = DEVICE_FACTORY_RAW[paramId];
        if (factory !== undefined) expect(decodeSetting(setting, factory), `${model} ${setting.id}`).toBeDefined();
      }
    expect([...refusing].sort((a, b) => a - b)).toEqual(Object.keys(DEVICE_FACTORY_RAW).map(Number));
  });

  // A value the unit announces at one of these addresses is read with the same codec: one it reads as an invalid
  // response is named, with its address, and any other address, a string and a setting the model lacks are not.
  it("name an announced value the package does not read, and nothing else", () => {
    const v = getModel("URX44V");
    const u22 = getModel("URX22");
    const p = (paramId: number, value: number, valueStr?: string) => ({ paramId, x: 0, y: 0, value, valueStr });
    for (const [paramId, value] of [
      [PARAMS.FOLLOW_USB.id, 2],
      [PARAMS.CONSOLE_LOCK.id, 2],
      [PARAMS.SAMPLE_RATE.id, 47999],
      [PARAMS.SENDS_TARGET.id, 1],
      [PARAMS.LCD_SELECTION.id, 65536],
      [PARAMS.POST_FADER_SEND_FX1.id, 0],
      [PARAMS.POST_FADER_SEND_FX2.id, 289],
      [PARAMS.UDK_BANK.id, 4],
      [PARAMS.AUTO_POWER_OFF_TIME.id, 120],
      [PARAMS.TIME_ZONE.id, 200],
      [PARAMS.HDMI_INPUT_CHANNELS.id, 2],
      [PARAMS.DEVICE_LANGUAGE.id, 3],
    ] as const)
      expect(refusedAnnouncement(v, p(paramId, value)), `${paramId} = ${value}`).toBe(`${paramId}:0:0 = ${value}`);
    for (const [paramId, value] of [
      [PARAMS.FOLLOW_USB.id, 1],
      [PARAMS.CONSOLE_LOCK.id, 0],
      [PARAMS.SAMPLE_RATE.id, 96000],
      [PARAMS.SENDS_TARGET.id, 34],
      [PARAMS.LCD_SELECTION.id, 1],
      [PARAMS.DAW_INTEGRATION.id, 7],
      [PARAMS.POST_FADER_SEND_FX2.id, 290],
      [PARAMS.UDK_BANK.id, 3],
      [PARAMS.TIME_ZONE.id, 153],
    ] as const)
      expect(refusedAnnouncement(v, p(paramId, value)), `${paramId} = ${value}`).toBeNull();
    expect(refusedAnnouncement(v, p(PARAMS.UDK_FUNCTION.id, 0, "Warp Drive")), "a knob's string").toBeNull();
    for (const paramId of [PARAMS.CONSOLE_LOCK.id, PARAMS.FOLLOW_USB.id, PARAMS.SAMPLE_RATE.id])
      expect(refusedAnnouncement(v, p(paramId, 0, "bad")), `a string at ${paramId}`).toBe(`${paramId}:0:0 = "bad"`);
    expect(
      refusedAnnouncement(u22, p(PARAMS.TIME_ZONE.id, 0, "bad")),
      "a string at a setting the model lacks",
    ).toBeNull();
    expect(refusedAnnouncement(v, p(PARAMS.CH_ON.id, 7)), "an address of the plan's").toBeNull();
    expect(refusedAnnouncement(v, { ...p(PARAMS.FOLLOW_USB.id, 2), y: 1 }), "another instance").toBeNull();
    expect(refusedAnnouncement(u22, p(PARAMS.TIME_ZONE.id, 200)), "a setting the model lacks").toBeNull();
  });
});

// The Flex12GEQ bank (K35 "Outputs and monitoring"): the package plans none of it without reading the unit, so the
// router plans it — a Link, a [GEQ] button and a Limit as they are, a gain on the package's 0.5 dB step with a tie
// rounding down — and every planned value encodes to a raw the package reads back as that value.
describe("the Flex12GEQ bank", () => {
  const buses = ["stereo", "mix-1", "mix-2"] as const;
  const sides = ["left", "right"] as const;
  const bands = (settingDefinitions as unknown as Record<string, { rule: { bands: readonly string[] } }>)[
    "bus.geq.gain"
  ]!.rule.bands;
  const targets = (): Pick<PackageSetting, "id" | "target">[] =>
    [
      ...buses.map((bus) => ({ id: "bus.geq.link", target: { bus } })),
      ...(["bus.geq.on", "bus.geq.limit"] as const).flatMap((id) =>
        buses.flatMap((bus) => sides.map((side) => ({ id, target: { bus, side } }))),
      ),
      ...buses.flatMap((bus) =>
        sides.flatMap((side) => bands.map((band) => ({ id: "bus.geq.gain", target: { bus, side, band } }))),
      ),
    ] as Pick<PackageSetting, "id" | "target">[];

  it("encode every planned value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const { id, target } of targets()) {
        const setting = { model, id, target } as PackageSetting;
        for (const value of samples(ruleFor(setting) as unknown as Rule, model)) {
          const planned = plannedValue(setting, value);
          expect(planned, `${model} ${id} ${JSON.stringify(target)}`).toBe(value);
          expect(decodeSetting(setting, encodeSetting(setting, planned))).toBe(planned);
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(500);
  });

  it("plans a gain on the 0.5 dB step with a tie rounding down, within every Limit's range", () => {
    const gain = { model: "URX44V", id: "bus.geq.gain", target: { bus: "mix-1", side: "left", band: "1000" } } as const;
    expect(plannedValue(gain, 0.25)).toBe(0);
    expect(plannedValue(gain, -0.25)).toBe(-0.5);
    expect(plannedValue(gain, 0.26)).toBe(0.5);
    expect(plannedValue(gain, 15)).toBe(15);
    expect(plannedValue(gain, -24)).toBe(-24);
    expect(() => plannedValue(gain, 15.5)).toThrow("bus.geq.gain has no value for 15.5");
    expect(() => plannedValue(gain, -24.5)).toThrow();
    expect(() => plannedValue(gain, "flat")).toThrow();
    // A gain the unit holds off the step reads as it is, and is not one the package writes back as it is.
    expect(decodeSetting(gain, 25)).toBe(0.25);
    expect(writesBackAsIs(gain, 25)).toBe(false);
    expect(writesBackAsIs(gain, 50)).toBe(true);
    expect(decodeSetting(gain, 1501)).toBeUndefined();
    expect(decodeSetting(gain, -2401)).toBeUndefined();
  });

  it("refuses a Link, a [GEQ] button or a Limit the setting does not have", () => {
    const link = { model: "URX44V", id: "bus.geq.link", target: { bus: "stereo" } } as const;
    const limit = { model: "URX44V", id: "bus.geq.limit", target: { bus: "stereo", side: "right" } } as const;
    expect(() => plannedValue(link, "both")).toThrow();
    expect(() => plannedValue(limit, "plus-minus-3")).toThrow();
    expect(decodeSetting(link, 3)).toBeUndefined();
    expect(decodeSetting(limit, 4)).toBeUndefined();
    expect(
      decodeSetting({ model: "URX44V", id: "bus.geq.on", target: { bus: "mix-2", side: "left" } }, 2),
    ).toBeUndefined();
  });
});

// The oscillator (K35 "Oscillator and meters"): every value of each of its settings, and of its assign
// switch at every bus and side the package addresses, on every model, encodes to a raw the package reads
// back as that value; and the fakes answer the factory raw at each of its addresses whose raw 0 the
// package refuses.
describe("the oscillator", () => {
  const ids = [
    "oscillator.on",
    "oscillator.mode",
    "oscillator.frequency",
    "oscillator.level",
    "oscillator.burst-width",
    "oscillator.burst-interval",
  ] as const;
  const targets = (): Pick<PackageSetting, "id" | "target">[] => [
    ...ids.map((id) => ({ id, target: {} })),
    ...(["stereo", "mix-1", "mix-2"] as const).flatMap((bus) =>
      (["left", "right"] as const).map((side) => ({ id: "oscillator.assign" as const, target: { bus, side } })),
    ),
    ...(["fx-1", "fx-2"] as const).map((bus) => ({ id: "oscillator.assign" as const, target: { bus } })),
  ];
  const at = (setting: PackageSetting): { paramId: number } =>
    (settingHandlers as unknown as Record<string, { locate: (m: string, t: unknown) => { at: { paramId: number } } }>)[
      setting.id
    ]!.locate(setting.model, setting.target).at;

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const { id, target } of targets()) {
        const setting = { model, id, target } as PackageSetting;
        at(setting);
        for (const value of samples(ruleFor(setting) as unknown as Rule, model)) {
          const planned = plannedValue(setting, value);
          expect(
            decodeSetting(setting, encodeSetting(setting, planned)),
            `${model} ${id} ${JSON.stringify(target)}`,
          ).toBe(planned);
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(80);
  });

  it("have a factory raw for every address whose raw 0 the package refuses", () => {
    const refusing = new Set<number>();
    for (const model of ["URX22", "URX44", "URX44V"] as const)
      for (const { id, target } of targets()) {
        const setting = { model, id, target } as PackageSetting;
        const paramId = at(setting).paramId;
        if (decodeSetting(setting, 0) === undefined) refusing.add(paramId);
        const factory = OSCILLATOR_FACTORY_RAW[paramId];
        if (factory !== undefined) expect(decodeSetting(setting, factory), `${model} ${id}`).toBeDefined();
      }
    expect([...refusing].sort((a, b) => a - b)).toEqual(Object.keys(OSCILLATOR_FACTORY_RAW).map(Number));
  });
});

// The microSD recorder's observations the router reads through the package (K35 "Scene and recorder
// observations"): every value of each, on each model with a recorder, encodes to a raw the package reads
// back as that value; and the fakes answer the factory raw at each address whose raw 0 the package refuses.
describe("the recorder", () => {
  const ids = ["recorder.state", "recorder.track-count"] as const;
  const at = (setting: PackageSetting): { paramId: number } =>
    (settingHandlers as unknown as Record<string, { locate: (m: string, t: unknown) => { at: { paramId: number } } }>)[
      setting.id
    ]!.locate(setting.model, setting.target).at;

  it("encode every value of every setting the way the package decodes it", () => {
    let checked = 0;
    for (const model of ["URX44", "URX44V"] as const)
      for (const id of ids) {
        const setting: PackageSetting = { model, id, target: {} };
        at(setting);
        for (const value of samples(ruleFor(setting) as unknown as Rule, model)) {
          const raw = encodeSetting(setting, value);
          expect(decodeSetting(setting, raw), `${model} ${id} ${String(value)}`).toBe(value);
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(10);
  });

  it("have a factory raw for every address whose raw 0 the package refuses", () => {
    const refusing = new Set<number>();
    for (const model of ["URX44", "URX44V"] as const)
      for (const id of ids) {
        const setting: PackageSetting = { model, id, target: {} };
        const paramId = at(setting).paramId;
        if (decodeSetting(setting, 0) === undefined) refusing.add(paramId);
        const factory = RECORDER_FACTORY_RAW[paramId];
        if (factory !== undefined) expect(decodeSetting(setting, factory), `${model} ${id}`).toBeDefined();
      }
    expect([...refusing].sort((a, b) => a - b)).toEqual(Object.keys(RECORDER_FACTORY_RAW).map(Number));
  });
});

// The encode of the rule kinds the processing family brought in, at the values a rule has no raw for
// as well as the ones it has: each refuses what the package's own decoder would not read back.
describe("encodeSetting on the processing family's rule kinds", () => {
  const ch = (id: string, target: object = { channel: 1 }): PackageSetting =>
    ({ model: "URX44V", id, target }) as unknown as PackageSetting;

  it("sends a stop table's sentinel as its raw, indexed or not, and refuses another kind of value", () => {
    expect(encodeSetting(ch("channel.comp.ratio"), "inf")).toBe(65535);
    expect(encodeSetting(ch("channel.ssmcs.comp.ratio"), "inf")).toBe(120);
    expect(() => encodeSetting(ch("channel.comp.ratio"), true)).toThrow(/no raw value/);
    // An indexed stop table has no raw for a value between two of its stops.
    const attack = ch("channel.ssmcs.comp.attack");
    const { stops, scale } = ruleFor(attack) as unknown as { stops: number[]; scale: number };
    expect(() => encodeSetting(attack, (stops[0]! + stops[1]!) / 2 / scale)).toThrow(/no raw value/);
  });

  it("sends a numeric set's member as itself and refuses any other value", () => {
    const threshold = ch("channel.ssmcs.internal-threshold");
    expect(encodeSetting(threshold, 100)).toBe(100);
    expect(() => encodeSetting(threshold, 201)).toThrow(/no raw value/);
    expect(() => encodeSetting(threshold, "100")).toThrow(/no raw value/);
  });

  it("gives a text index's whole index as its digits and refuses any other value", () => {
    const preset = ch("channel.ssmcs.preset");
    expect(textOfSetting(preset, 7)).toBe("0007");
    expect(() => textOfSetting(preset, 1.5)).toThrow(/has no text/);
    expect(() => textOfSetting(preset, 35)).toThrow(/has no text/);
  });

  it("sends a port choice's none and the model's tokens, tagged where the rule tags them", () => {
    const key = ch("channel.ducker.key-source", { channel: 5 });
    expect(encodeSetting(key, "none")).toBe(4294967295);
    expect(encodeSetting(key, "mix-1")).toBe(288);
    expect(() => encodeSetting(key, "channel-12")).toThrow(/no raw value/);
    const source = ch("bus.source", { bus: "stream", side: "left" });
    const [choice] = (ruleFor(source) as unknown as { byModel: Record<string, { token: string; id: number }[]> })
      .byModel.URX44V!;
    expect(encodeSetting(source, choice!.token)).toBe(choice!.id + 0x80000000);
  });
});
