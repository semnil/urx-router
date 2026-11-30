import { beforeEach, describe, expect, it, vi } from "vitest";

// The read/send halves talk to the device through platform's four vd primitives;
// everything else in this file is pure, so mock only those.
// Every write and package read lands on the mocked platform (device-io.test-util.ts).
vi.mock("./device-write", async (importOriginal) =>
  (await import("./device-io.test-util")).writeThroughVdSet(await importOriginal()),
);
vi.mock("./device-read", async (importOriginal) =>
  (await import("./device-io.test-util")).readThroughVdGet(await importOriginal()),
);
vi.mock("../platform", () => ({ vdGet: vi.fn(), vdSet: vi.fn(), vdGetStr: vi.fn(), vdSetStr: vi.fn() }));

import { vdGet, vdGetStr, vdSet, vdSetStr } from "../platform";
import { deviceRead, deviceReadKnob } from "./device-read";
import { deviceWrite, deviceWriteKnob } from "./device-write";
import { unwrittenRaw } from "./device-io.test-util";
import {
  AUTO_POWER_OFF_MAX,
  AUTO_POWER_OFF_MIN,
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  UDK_FUNCTIONS,
  UDK_SLOTS,
  UDK_UNASSIGNED,
  coerceDeviceSetup,
  defaultDeviceSetup,
  diffDeviceSetup,
  normalizeUdk,
  readDeviceSetup,
  sendDeviceSetup,
  setupSupport,
  udkSlot,
  withSetupWrites,
} from "./device-setup";
import type { DeviceSetup, SetupWrite } from "./device-setup";
import { PARAMS } from "./params";
import type { ParamSpec } from "./params";
import { planToCommands } from "./translate";
import { TIME_ZONE_CITIES } from "./timezones";
import { getModel } from "../../models";
import { defaultPlan } from "../../models/initial-state";

const MODELS = ["URX22", "URX44", "URX44V"] as const;
const setup = (patch: Partial<DeviceSetup> = {}): DeviceSetup => ({ ...defaultDeviceSetup(V), ...patch });
const V = getModel("URX44V");

describe("device setup catalog", () => {
  // A URX44V and a URX22 leave the factory with the same six knobs assigned, and Auto Power Off
  // on the URX44V alone.
  it.each(MODELS)("starts a %s from the settings it leaves the factory with", (id) => {
    const factory = defaultDeviceSetup(getModel(id));
    expect(factory.autoPowerOff, "Auto Power Off").toBe(id === "URX44V");
    const assigned = factory.knobs.flatMap((k, y) => (k.fn === "No Assign" ? [] : [[y, `${k.fn}/${k.p1}/${k.p2}`]]));
    expect(assigned).toEqual([
      [0, "Phones/Phones 1/Level"],
      [1, "Phones/Phones 2/Level"],
      [4, "Brightness/Screen/"],
      [7, "Oscillator/Level/"],
      [8, "Monitor/Monitor 1/Level"],
      [9, "Monitor/Monitor 2/Level"],
    ]);
  });

  it("is outside the plan: no plan-external param is ever emitted", () => {
    // The whole reason these live in their own module. A plan travels between
    // units, so emitting brightness / language / knob assignments would push one
    // operator's preferences onto another operator's hardware. Derived from the
    // catalog flag rather than a hand-copied name list, so a SETUP param added
    // later is covered without editing this test.
    const external = new Set<number>(
      Object.values(PARAMS as Record<string, ParamSpec>)
        .filter((spec) => spec.planExternal === true)
        .map((spec) => spec.id),
    );
    expect(external.size).toBeGreaterThan(0);
    for (const id of MODELS) {
      const emitted = planToCommands(getModel(id), defaultPlan(id));
      expect(emitted.filter((c) => external.has(c.paramId))).toEqual([]);
    }
  });

  // A read-only address is one the app never writes, so it has no business anywhere a write
  // can come from: it is outside the plan, and the setup writer's name type leaves it out.
  it("keeps every read-only param outside the plan", () => {
    const readOnly = Object.entries(PARAMS as Record<string, ParamSpec>).filter(([, spec]) => spec.readOnly === true);
    expect(readOnly.map(([name]) => name)).toContain("UDK_BANK");
    for (const [name, spec] of readOnly) expect(spec.planExternal, name).toBe(true);
    // The type half, which `tsc` (pnpm build) asks: the directive is an error the day the
    // name stops being read-only.
    // @ts-expect-error UDK_BANK is read-only, so no setup write can name it.
    const write: SetupWrite = { kind: "num", name: "UDK_BANK", y: 0, value: 0 };
    expect(write.kind).toBe("num");
  });

  it("gates the pages from the hardware the model is fitted with", () => {
    // Derived from DeviceModel's capability flags, not a second list of model ids:
    // the HDMI page needs the HDMI input, and the Date/Time menu exists to stamp
    // microSD recordings.
    expect(setupSupport(getModel("URX44V"))).toEqual({ hdmi: true, dateTime: true });
    expect(setupSupport(getModel("URX44"))).toEqual({ hdmi: false, dateTime: true });
    expect(setupSupport(getModel("URX22"))).toEqual({ hdmi: false, dateTime: false });
  });
});

describe("coerceDeviceSetup", () => {
  it("clamps to the ranges the unit's own menus offer", () => {
    const wild = coerceDeviceSetup(
      setup({ brightness: 99, autoPowerOffTime: 0, timeZone: 65535, language: 7, dateFormat: -3 }),
    );
    expect(wild.brightness).toBe(BRIGHTNESS_MAX);
    expect(wild.autoPowerOffTime).toBe(AUTO_POWER_OFF_MIN);
    expect(wild.timeZone).toBe(TIME_ZONE_CITIES.length - 1);
    expect(wild.language).toBe(2);
    expect(wild.dateFormat).toBe(0);
    expect(coerceDeviceSetup(setup({ brightness: -3 })).brightness).toBe(BRIGHTNESS_MIN);
    expect(coerceDeviceSetup(setup({ autoPowerOffTime: 999 })).autoPowerOffTime).toBe(AUTO_POWER_OFF_MAX);
  });
});

describe("normalizeUdk", () => {
  it("reduces an unknown function to No Assign with both columns empty", () => {
    expect(normalizeUdk({ fn: "Nonsense", p1: "Monitor 1", p2: "Level" })).toEqual(UDK_UNASSIGNED);
  });

  it("re-seeds the parameter columns the chosen function allows", () => {
    // The device stores whatever it is given and reconciles nothing, so an
    // inconsistent triple would be displayed on the unit verbatim.
    expect(normalizeUdk({ fn: "Monitor", p1: "", p2: "" })).toEqual({ fn: "Monitor", p1: "Monitor 1", p2: "Level" });
    expect(normalizeUdk({ fn: "Oscillator", p1: "Monitor 2", p2: "Level" })).toEqual({
      fn: "Oscillator",
      p1: "Level",
      p2: "",
    });
  });

  it("keeps a legal choice", () => {
    expect(normalizeUdk({ fn: "Phones", p1: "Phones 2", p2: "Level" })).toEqual({
      fn: "Phones",
      p1: "Phones 2",
      p2: "Level",
    });
  });

  it("accepts every catalog entry unchanged", () => {
    for (const f of UDK_FUNCTIONS) {
      const a = { fn: f.fn, p1: f.p1[0] ?? "", p2: f.p2[0] ?? "" };
      expect(normalizeUdk(a)).toEqual(a);
    }
  });
});

describe("diffDeviceSetup", () => {
  it("sends nothing when nothing changed", () => {
    expect(diffDeviceSetup(V, setup(), setup())).toEqual([]);
  });

  it("sends only what differs", () => {
    const writes = diffDeviceSetup(V, setup(), setup({ brightness: 4 }));
    expect(writes).toEqual([{ kind: "num", name: "BRIGHTNESS", y: 0, value: 4 }]);
  });

  it("writes a knob's three columns together, even when one changed", () => {
    const knobs = defaultDeviceSetup(V).knobs.slice();
    knobs[udkSlot(1, 2)] = { fn: "Monitor", p1: "Monitor 2", p2: "Level" };
    const writes = diffDeviceSetup(V, setup(), setup({ knobs }));
    expect(writes).toEqual([
      { kind: "str", name: "UDK_FUNCTION", y: 6, value: "Monitor" },
      { kind: "str", name: "UDK_PARAM1", y: 6, value: "Monitor 2" },
      { kind: "str", name: "UDK_PARAM2", y: 6, value: "Level" },
    ]);
  });

  it("skips pages the model does not have", () => {
    const next = setup({ hdcp: false, hdmiChannels: 1, dateFormat: 2, timeFormat: 1, timeZone: 0, brightness: 3 });
    const names = (model: (typeof MODELS)[number]): string[] =>
      diffDeviceSetup(getModel(model), setup(), next).map((w) => w.name);
    expect(names("URX44V")).toEqual([
      "BRIGHTNESS",
      "HDMI_HDCP",
      "HDMI_INPUT_CHANNELS",
      "DATE_FORMAT",
      "TIME_FORMAT",
      "TIME_ZONE",
    ]);
    expect(names("URX44")).toEqual(["BRIGHTNESS", "DATE_FORMAT", "TIME_FORMAT", "TIME_ZONE"]);
    expect(names("URX22")).toEqual(["BRIGHTNESS"]);
  });

  it("coerces on the way out, so an out-of-range draft cannot reach hardware", () => {
    // The broker stores an out-of-range Time Zone index verbatim rather than
    // clamping, so nothing downstream would catch it.
    const writes = diffDeviceSetup(V, setup(), setup({ timeZone: 9999 }));
    expect(writes).toEqual([{ kind: "num", name: "TIME_ZONE", y: 0, value: TIME_ZONE_CITIES.length - 1 }]);
  });

  // The reading is the baseline as the unit reported it. Coerced as well, an index past the
  // catalog read as its nearest entry: nothing was pending for it, and choosing that entry
  // wrote nothing either, so the unit stayed where it was.
  it("compares against the reading itself, so a value off the catalog is written only once changed", () => {
    const read = setup({ timeZone: 200, autoPowerOffTime: 30 });
    expect(diffDeviceSetup(V, read, structuredClone(read)), "nothing edited").toEqual([]);
    expect(diffDeviceSetup(V, read, { ...read, timeZone: TIME_ZONE_CITIES.length - 1 })).toEqual([
      { kind: "num", name: "TIME_ZONE", y: 0, value: TIME_ZONE_CITIES.length - 1 },
    ]);
    expect(diffDeviceSetup(V, read, { ...read, brightness: 3 }), "another row").toEqual([
      { kind: "num", name: "BRIGHTNESS", y: 0, value: 3 },
    ]);
  });

  it("writes all three columns when an unknown function is cleared to No Assign", () => {
    const read = setup();
    read.knobs[0] = { fn: "Warp Drive", p1: "", p2: "" };
    const next = structuredClone(read);
    next.knobs[0] = { ...UDK_UNASSIGNED };
    expect(diffDeviceSetup(V, read, next)).toEqual([
      { kind: "str", name: "UDK_FUNCTION", y: 0, value: "No Assign" },
      { kind: "str", name: "UDK_PARAM1", y: 0, value: "" },
      { kind: "str", name: "UDK_PARAM2", y: 0, value: "" },
    ]);
  });

  it("normalizes an inconsistent triple before sending it", () => {
    const knobs = defaultDeviceSetup(V).knobs.slice();
    knobs[0] = { fn: "Oscillator", p1: "Phones 1", p2: "Level" };
    expect(diffDeviceSetup(V, setup(), setup({ knobs }))).toEqual([
      { kind: "str", name: "UDK_FUNCTION", y: 0, value: "Oscillator" },
      { kind: "str", name: "UDK_PARAM1", y: 0, value: "Level" },
      { kind: "str", name: "UDK_PARAM2", y: 0, value: "" },
    ]);
  });
});

describe("time zone table", () => {
  it("holds the anchors the unit reported at their measured indices", () => {
    // Index IS the value written to the device, so these two are the contract:
    // 139 is also the broker's default, and 140 is the city the unit itself shows for it.
    expect(TIME_ZONE_CITIES[139]).toBe("Tokyo");
    expect(TIME_ZONE_CITIES[140]).toBe("Ulaan Bataar");
    expect(TIME_ZONE_CITIES[0]).toBe("Abu Dhabi");
    expect(TIME_ZONE_CITIES.at(-1)).toBe("Zagreb");
    expect(TIME_ZONE_CITIES).toHaveLength(154);
  });

  it("keeps the one non-alphabetical pair the unit has", () => {
    // Sorting the array would shift every index from 76 onward.
    expect(TIME_ZONE_CITIES[75]).toBe("La Paz (Mexico)");
    expect(TIME_ZONE_CITIES[76]).toBe("La Paz (Bolivia)");
    expect([...TIME_ZONE_CITIES]).not.toEqual([...TIME_ZONE_CITIES].sort());
  });

  it("has no duplicates (a repeat would make one index unreachable in a picker)", () => {
    expect(new Set(TIME_ZONE_CITIES).size).toBe(TIME_ZONE_CITIES.length);
  });
});

describe("udkSlot", () => {
  it("lays banks out contiguously across the 16 slots", () => {
    expect(udkSlot(0, 0)).toBe(0);
    expect(udkSlot(0, 3)).toBe(3);
    expect(udkSlot(1, 0)).toBe(4);
    expect(udkSlot(3, 3)).toBe(UDK_SLOTS - 1);
  });
});

describe("readDeviceSetup", () => {
  const numFor = new Map<number, number>();
  const strFor = new Map<string, string>();

  beforeEach(() => {
    vi.mocked(vdGet).mockReset();
    vi.mocked(vdGetStr).mockReset();
    vi.mocked(vdSet).mockReset();
    vi.mocked(vdSetStr).mockReset();
    numFor.clear();
    strFor.clear();
    vi.mocked(deviceRead).mockClear();
    vi.mocked(deviceReadKnob).mockClear();
    // An address nothing set answers what a unit holds there (`unwrittenRaw`): 0 is no Auto Power Off time.
    vi.mocked(vdGet).mockImplementation((id) => Promise.resolve(numFor.get(id) ?? unwrittenRaw(id)));
    vi.mocked(vdGetStr).mockImplementation((id, _x, y) =>
      Promise.resolve(strFor.get(`${id}:${y}`) ?? UDK_UNASSIGNED.fn),
    );
  });

  it("reads every global the model has, one blocking round trip each, through the control package", async () => {
    numFor.set(PARAMS.BRIGHTNESS.id, 5);
    numFor.set(PARAMS.AUTO_POWER_OFF.id, 1);
    numFor.set(PARAMS.AUTO_POWER_OFF_TIME.id, 15);
    numFor.set(PARAMS.DEVICE_LANGUAGE.id, 1);
    numFor.set(PARAMS.USB_SUPPRESSION.id, 1);
    numFor.set(PARAMS.HDMI_HDCP.id, 1);
    numFor.set(PARAMS.HDMI_INPUT_CHANNELS.id, 1);
    numFor.set(PARAMS.DATE_FORMAT.id, 1);
    numFor.set(PARAMS.TIME_FORMAT.id, 1);
    numFor.set(PARAMS.TIME_ZONE.id, 30);
    numFor.set(PARAMS.UDK_BANK.id, 2);

    const setup = await readDeviceSetup(V);
    expect(setup).toMatchObject({
      brightness: 5,
      autoPowerOff: true,
      autoPowerOffTime: 15,
      language: 1,
      usbSuppression: 1,
      hdcp: true,
      hdmiChannels: 1,
      dateFormat: 1,
      timeFormat: 1,
      timeZone: 30,
      knobBank: 2,
    });
    expect(setup.knobs).toHaveLength(UDK_SLOTS);
    // Each global is the package's setting of its own, at its own address.
    const ids = vi.mocked(deviceRead).mock.calls.map(([setting, paramId]) => `${setting.id}@${paramId}`);
    expect(ids).toEqual([
      `device.brightness@${PARAMS.BRIGHTNESS.id}`,
      `device.auto-power-off@${PARAMS.AUTO_POWER_OFF.id}`,
      `device.auto-power-off-time@${PARAMS.AUTO_POWER_OFF_TIME.id}`,
      `device.language@${PARAMS.DEVICE_LANGUAGE.id}`,
      `device.usb-suppression@${PARAMS.USB_SUPPRESSION.id}`,
      `knob.bank@${PARAMS.UDK_BANK.id}`,
      `device.hdmi-hdcp@${PARAMS.HDMI_HDCP.id}`,
      `device.hdmi-input-channels@${PARAMS.HDMI_INPUT_CHANNELS.id}`,
      `device.date-format@${PARAMS.DATE_FORMAT.id}`,
      `device.time-format@${PARAMS.TIME_FORMAT.id}`,
      `device.time-zone-index@${PARAMS.TIME_ZONE.id}`,
    ]);
  });

  // A value the control package reads as an invalid response is no reading: the whole read fails, so the screen
  // does not open on it. The unit can hold the first two over the link (a time of 120 minutes, a time zone of
  // 200); the rest are values off each setting's menu.
  it.each([
    ["AUTO_POWER_OFF_TIME", 120],
    ["TIME_ZONE", 200],
    ["AUTO_POWER_OFF_TIME", 0],
    ["AUTO_POWER_OFF_TIME", 1],
    ["UDK_BANK", 4],
    ["HDMI_INPUT_CHANNELS", 2],
    ["DEVICE_LANGUAGE", 3],
    ["USB_SUPPRESSION", 2],
    ["DATE_FORMAT", 3],
    ["TIME_FORMAT", 2],
    ["BRIGHTNESS", 11],
    ["AUTO_POWER_OFF", 2],
    ["HDMI_HDCP", 2],
  ] as const)("fails the whole read on %s = %s, which the control package refuses", async (name, raw) => {
    numFor.set(PARAMS[name].id, raw);
    await expect(readDeviceSetup(V)).rejects.toThrow(`broker-bad-response: ${PARAMS[name].id}:0:0`);
    expect(vi.mocked(vdGetStr), "no knob is read after it").not.toHaveBeenCalled();
  });

  // The bank the unit is on is read on every model, like the knob assignments, and is never a
  // change: the screen opens on it and nothing writes it, however the bank tabs are moved.
  it("reads the knob bank the unit is on, and makes no change of it", async () => {
    for (const id of MODELS) {
      numFor.set(PARAMS.UDK_BANK.id, 3);
      expect((await readDeviceSetup(getModel(id))).knobBank, id).toBe(3);
    }
    expect(diffDeviceSetup(V, setup({ knobBank: 0 }), setup({ knobBank: 3 }))).toEqual([]);
    expect(diffDeviceSetup(V, setup({ knobBank: 0 }), setup({ knobBank: 3, brightness: 2 }))).toEqual([
      { kind: "num", name: "BRIGHTNESS", y: 0, value: 2 },
    ]);
  });

  // The bank read is part of the one read the screen opens on, so it fails the way every
  // other read does: the whole read rejects and nothing after it is asked.
  it("rejects the whole read when the knob bank cannot be read", async () => {
    vi.mocked(vdGet).mockImplementation((id) =>
      id === PARAMS.UDK_BANK.id ? Promise.reject(new Error("timeout")) : Promise.resolve(unwrittenRaw(id)),
    );
    await expect(readDeviceSetup(V)).rejects.toThrow("timeout");
    expect(vi.mocked(vdGetStr)).not.toHaveBeenCalled();
  });

  // Booleans come back as broker numbers; anything non-zero is on.
  it("reads a zero toggle as off", async () => {
    numFor.set(PARAMS.AUTO_POWER_OFF.id, 0);
    numFor.set(PARAMS.HDMI_HDCP.id, 0);
    const setup = await readDeviceSetup(V);
    expect(setup.autoPowerOff).toBe(false);
    expect(setup.hdcp).toBe(false);
  });

  // Every read is a blocking round trip, so it is worth not asking for values that
  // cannot be used: a model with no HDMI and no SD skips both pages.
  it("skips the pages the model is not fitted with", async () => {
    const model = getModel("URX22");
    expect(setupSupport(model)).toEqual({ hdmi: false, dateTime: false });
    await readDeviceSetup(model);
    const asked = vi.mocked(vdGet).mock.calls.map(([id]) => id);
    for (const name of ["HDMI_HDCP", "HDMI_INPUT_CHANNELS", "DATE_FORMAT", "TIME_FORMAT", "TIME_ZONE"] as const) {
      expect(asked).not.toContain(PARAMS[name].id);
    }
    expect(asked).toContain(PARAMS.BRIGHTNESS.id);
  });

  // The control package reads a knob's assignment whole: its Function, Parameter 1 and Parameter 2, three reads
  // per knob. Parameter 1 is kept only where the function offers a choice, and Parameter 2, which never offers more
  // than one value, is the catalog's.
  it("reads each knob's three strings as one assignment, and keeps Parameter 1 only where it is a choice", async () => {
    const fnId = PARAMS.UDK_FUNCTION.id;
    strFor.set(`${fnId}:0`, "Monitor");
    strFor.set(`${fnId}:1`, "Brightness");
    strFor.set(`${PARAMS.UDK_PARAM1.id}:0`, "Monitor 2");

    const setup = await readDeviceSetup(V);
    expect(setup.knobs[0]).toEqual({ fn: "Monitor", p1: "Monitor 2", p2: "Level" });
    expect(setup.knobs[1]).toEqual({ fn: "Brightness", p1: "Screen", p2: "" });

    expect(vi.mocked(deviceReadKnob).mock.calls.map(([model, y]) => `${model}:${y}`)).toEqual(
      Array.from({ length: UDK_SLOTS }, (_, y) => `URX44V:${y}`),
    );
    for (const name of ["UDK_FUNCTION", "UDK_PARAM1", "UDK_PARAM2"] as const)
      expect(
        vi
          .mocked(vdGetStr)
          .mock.calls.filter(([id]) => id === PARAMS[name].id)
          .map(([, , y]) => y),
      ).toEqual(Array.from({ length: UDK_SLOTS }, (_, y) => y));
  });

  // A knob's read fails whole on any of its three strings, and so does the screen's.
  it.each(["UDK_FUNCTION", "UDK_PARAM1", "UDK_PARAM2"] as const)(
    "fails the whole read when a knob's %s cannot be read",
    async (name) => {
      vi.mocked(vdGetStr).mockImplementation((id, _x, y) =>
        id === PARAMS[name].id && y === 5 ? Promise.reject(new Error("timeout")) : Promise.resolve(UDK_UNASSIGNED.fn),
      );
      await expect(readDeviceSetup(V)).rejects.toThrow("timeout");
      expect(
        vi
          .mocked(deviceReadKnob)
          .mock.calls.map(([, y]) => y)
          .at(-1),
        "no knob after it",
      ).toBe(5);
    },
  );

  // The device right-pads its stored strings; a leading space would be the device's
  // own spelling if it ever used one.
  it("trims the device's right padding but not a leading space", async () => {
    strFor.set(`${PARAMS.UDK_FUNCTION.id}:0`, "Oscillator   ");
    strFor.set(`${PARAMS.UDK_FUNCTION.id}:1`, "Phones");
    strFor.set(`${PARAMS.UDK_PARAM1.id}:1`, "Phones 2  ");
    strFor.set(`${PARAMS.UDK_FUNCTION.id}:2`, " Monitor");
    const setup = await readDeviceSetup(V);
    expect(setup.knobs[0].fn).toBe("Oscillator");
    expect(setup.knobs[1], "the package hands each string on padded; the screen trims it").toEqual({
      fn: "Phones",
      p1: "Phones 2",
      p2: "Level",
    });
    expect(setup.knobs[2].fn).toBe(" Monitor");
  });

  // The unit stores and shows an unknown Function verbatim, which is not the state No Assign
  // is, so the reading keeps it: reduced to No Assign here, the screen named an assignment
  // the unit was not on, and choosing No Assign to clear it sent nothing.
  it("keeps a function the catalog does not have as the unit holds it, and neither parameter", async () => {
    strFor.set(`${PARAMS.UDK_FUNCTION.id}:0`, "Warp Drive");
    strFor.set(`${PARAMS.UDK_PARAM1.id}:0`, "Engine");
    strFor.set(`${PARAMS.UDK_PARAM2.id}:0`, "Level");
    const setup = await readDeviceSetup(V);
    expect(setup.knobs[0]).toEqual({ fn: "Warp Drive", p1: "", p2: "" });
  });

  // The same for a Monitor / Phones knob's Parameter 1: reduced to Monitor 1, an off-catalog
  // "Monitor 3" read as the knob already being on Monitor 1, and choosing Monitor 1 sent nothing.
  it("keeps a Parameter 1 the catalog does not have as the unit holds it, and compares it raw", async () => {
    strFor.set(`${PARAMS.UDK_FUNCTION.id}:0`, "Monitor");
    strFor.set(`${PARAMS.UDK_PARAM1.id}:0`, "Monitor 3");
    const setup = await readDeviceSetup(V);
    expect(setup.knobs[0]).toEqual({ fn: "Monitor", p1: "Monitor 3", p2: "Level" });

    expect(diffDeviceSetup(V, setup, structuredClone(setup))).toEqual([]);
    const next = structuredClone(setup);
    next.knobs[0] = { fn: "Monitor", p1: "Monitor 1", p2: "Level" };
    expect(diffDeviceSetup(V, setup, next)).toEqual([
      { kind: "str", name: "UDK_FUNCTION", y: 0, value: "Monitor" },
      { kind: "str", name: "UDK_PARAM1", y: 0, value: "Monitor 1" },
      { kind: "str", name: "UDK_PARAM2", y: 0, value: "Level" },
    ]);
  });

  // A partial read cannot be diffed against without inviting a write of values that
  // were never established.
  it("rejects on the first failure rather than reporting a partial screen", async () => {
    vi.mocked(vdGet).mockImplementation((id) =>
      id === PARAMS.DEVICE_LANGUAGE.id ? Promise.reject(new Error("timeout")) : Promise.resolve(unwrittenRaw(id)),
    );
    await expect(readDeviceSetup(V)).rejects.toThrow("timeout");
    expect(vi.mocked(vdGetStr)).not.toHaveBeenCalled();
  });
});

describe("sendDeviceSetup", () => {
  beforeEach(() => {
    vi.mocked(vdSet).mockReset().mockResolvedValue(undefined);
    vi.mocked(vdSetStr).mockReset().mockResolvedValue(undefined);
    vi.mocked(deviceWrite).mockClear();
    vi.mocked(deviceWriteKnob).mockClear();
  });

  // Each value goes out through the control package as its own setting, and a knob's three strings as the
  // package's one knob assignment.
  it("writes each value as its package setting, and a knob's triple as one assignment, in order", async () => {
    await sendDeviceSetup(V, [
      { kind: "num", name: "BRIGHTNESS", y: 0, value: 3 },
      { kind: "str", name: "UDK_FUNCTION", y: 2, value: "Phones" },
      { kind: "str", name: "UDK_PARAM1", y: 2, value: "Phones 1" },
      { kind: "str", name: "UDK_PARAM2", y: 2, value: "Level" },
      { kind: "num", name: "TIME_ZONE", y: 0, value: 30 },
    ]);
    expect(vi.mocked(deviceWrite).mock.calls).toEqual([
      [
        {
          paramId: PARAMS.BRIGHTNESS.id,
          x: 0,
          y: 0,
          setting: { model: "URX44V", id: "device.brightness", target: {} },
        },
        3,
      ],
      [
        {
          paramId: PARAMS.TIME_ZONE.id,
          x: 0,
          y: 0,
          setting: { model: "URX44V", id: "device.time-zone-index", target: {} },
        },
        30,
      ],
    ]);
    expect(vi.mocked(deviceWriteKnob).mock.calls).toEqual([
      ["URX44V", 2, { fn: "Phones", p1: "Phones 1", p2: "Level" }],
    ]);
    expect(vi.mocked(vdSetStr).mock.calls).toEqual([
      [PARAMS.UDK_FUNCTION.id, 0, 2, "Phones"],
      [PARAMS.UDK_PARAM1.id, 0, 2, "Phones 1"],
      [PARAMS.UDK_PARAM2.id, 0, 2, "Level"],
    ]);
  });

  // The package writes a knob's assignment only whole: a write of part of one is no change the screen makes.
  it("refuses a knob's string that is not part of its whole triple, before sending anything of it", async () => {
    await expect(sendDeviceSetup(V, [{ kind: "str", name: "UDK_FUNCTION", y: 2, value: "Phones" }])).rejects.toThrow(
      "knob 2's assignment is written whole",
    );
    await expect(
      sendDeviceSetup(V, [
        { kind: "str", name: "UDK_FUNCTION", y: 2, value: "Phones" },
        { kind: "str", name: "UDK_PARAM1", y: 3, value: "Phones 1" },
        { kind: "str", name: "UDK_PARAM2", y: 2, value: "Level" },
      ]),
    ).rejects.toThrow("knob 2's assignment is written whole");
    expect(vi.mocked(deviceWriteKnob)).not.toHaveBeenCalled();
  });

  // Order matters within a knob's triple, and stopping keeps the unit in a state the
  // operator can re-apply from: the next read shows what landed.
  it("stops at the first failure instead of writing past it", async () => {
    vi.mocked(vdSet).mockRejectedValue(new Error("nak"));
    await expect(
      sendDeviceSetup(V, [
        { kind: "num", name: "BRIGHTNESS", y: 0, value: 3 },
        { kind: "num", name: "TIME_ZONE", y: 0, value: 1 },
      ]),
    ).rejects.toThrow("nak");
    expect(vi.mocked(vdSet)).toHaveBeenCalledTimes(1);
  });

  it("writes nothing for an empty change set", async () => {
    await sendDeviceSetup(V, []);
    expect(vi.mocked(vdSet)).not.toHaveBeenCalled();
    expect(vi.mocked(vdSetStr)).not.toHaveBeenCalled();
  });
});

describe("withSetupWrites", () => {
  it("is the setting a diff's writes leave, field by field", () => {
    const model = getModel("URX44V");
    const from = defaultDeviceSetup(V);
    const to: DeviceSetup = {
      ...from,
      brightness: 3,
      autoPowerOff: false,
      autoPowerOffTime: 7,
      hdcp: false,
      hdmiChannels: 1,
      dateFormat: 2,
      timeFormat: 1,
      timeZone: 140,
      language: 1,
      usbSuppression: 1,
      knobs: from.knobs.map((k, y) => (y === 5 ? { fn: "Phones", p1: "Phones 2", p2: "Level" } : k)),
    };
    const writes = diffDeviceSetup(model, from, to);
    expect(writes.length).toBeGreaterThan(10);
    expect(withSetupWrites(from, writes)).toEqual(to);
    expect(withSetupWrites(from, []), "nothing written leaves it as it was").toEqual(from);
  });
});
