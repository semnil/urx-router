// SETUP > GENERAL — the unit's device-wide utility settings, read and written
// directly rather than through the plan.
//
// These belong to the unit, not to a routing plan: a plan travels as a file, a
// recent-files entry and a share URL, and `planToCommands` writes absolute state,
// so carrying them would push one operator's screen brightness, menu language,
// power-off timer and knob assignments onto another operator's hardware. They are
// catalogued in params.ts (the one place an address may be written down) but no
// translate/readback group covers them; this module is their whole surface, in the
// shape Follow USB (848) already established: one read or write each, no diff engine,
// no snapshot. Each is read and written through the control package (K35 "Device
// controls, integration and panel selection", `device-settings.ts`): a value the
// package reads as an invalid response fails the whole read, and a knob's three
// strings are read and written as the package's one knob assignment.
//
// Reads and writes are sequential and abort on the first failure, per the standing
// device-link rule: a half-read screen would invite the operator to "apply" a diff
// against values that were never established.

import type { DeviceModel, ModelId } from "../../models/types";
import { deviceRead, deviceReadKnob } from "./device-read";
import { deviceSetting, type DeviceWideSettingId } from "./device-settings";
import { deviceWrite, deviceWriteKnob } from "./device-write";
import { encodeSetting } from "./package-setting";
import { PARAMS } from "./params";
import type { WritableParamName } from "./params";
import { clamp } from "./vd";
import { TIME_ZONE_CITIES } from "./timezones";

/** Screen brightness, as the unit's own menu offers it. 0 is a real setting, not a
 *  dump artefact: the unit holds it and its LCD stays readable there rather than
 *  going dark. */
export const BRIGHTNESS_MIN = 0;
export const BRIGHTNESS_MAX = 10;

/** Auto Power Off idle time, in minutes ("2–20 minutes in one-minute increments,
 *  the default setting is 20 minutes"). The dump's max of 255 is not a device range. */
export const AUTO_POWER_OFF_MIN = 2;
export const AUTO_POWER_OFF_MAX = 20;

/** User Defined Knobs: banks 1–4 × knobs A–D, addressed as one flat y = 0..15. */
export const UDK_BANKS = [1, 2, 3, 4] as const;
export const UDK_KNOBS = ["A", "B", "C", "D"] as const;
export const UDK_SLOTS = UDK_BANKS.length * UDK_KNOBS.length;

/** y for a bank/knob pair. Banks are contiguous: bank 1 holds y 0..3. */
export function udkSlot(bankIndex: number, knobIndex: number): number {
  return bankIndex * UDK_KNOBS.length + knobIndex;
}

/** One knob's assignment. The device stores the three columns as free-form strings
 *  and validates nothing, so the exact user-guide spelling is this app's job. */
export interface UdkAssignment {
  fn: string;
  p1: string;
  p2: string;
}

/** The assignable functions and the values each one allows in its two parameter
 *  columns, from the user guide's "Functions that can be assigned to the user
 *  defined knobs". An empty column means the function takes no such parameter. */
export const UDK_FUNCTIONS: readonly { fn: string; p1: readonly string[]; p2: readonly string[] }[] = [
  { fn: "No Assign", p1: [], p2: [] },
  { fn: "Brightness", p1: ["Screen"], p2: [] },
  { fn: "Monitor", p1: ["Monitor 1", "Monitor 2"], p2: ["Level"] },
  { fn: "Phones", p1: ["Phones 1", "Phones 2"], p2: ["Level"] },
  { fn: "Oscillator", p1: ["Level"], p2: [] },
];

export const UDK_UNASSIGNED: UdkAssignment = { fn: "No Assign", p1: "", p2: "" };

/** Force a triple onto the catalog: an unknown function becomes No Assign, and each
 *  parameter column is either the first legal value or empty. The device accepts an
 *  inconsistent triple verbatim and keeps showing it, so every write goes through here. */
export function normalizeUdk(a: UdkAssignment): UdkAssignment {
  const entry = UDK_FUNCTIONS.find((f) => f.fn === a.fn);
  if (!entry || entry.fn === UDK_UNASSIGNED.fn) return { ...UDK_UNASSIGNED };
  const p1 = entry.p1.includes(a.p1) ? a.p1 : (entry.p1[0] ?? "");
  const p2 = entry.p2.includes(a.p2) ? a.p2 : (entry.p2[0] ?? "");
  return { fn: entry.fn, p1, p2 };
}

// Enum choices, labelled with the strings the unit itself shows and kept here
// beside the addresses rather than in i18n — the same place fx-effect.ts and
// insert-fx-effect.ts keep their device enum labels. Each list is indexed BY the
// device value, so position is the encoding; nothing else pairs the two.
export const HDMI_CHANNEL_LABELS = ["2 Channels", "Multi Channels"];
export const USB_SUPPRESSION_LABELS = ["None", "2 Channels"];
export const DATE_FORMAT_LABELS = ["MM/DD/YYYY", "DD/MM/YYYY", "YYYY/MM/DD"];
export const TIME_FORMAT_LABELS = ["24h", "12h"];
export const DEVICE_LANGUAGE_LABELS = ["English", "日本語", "简体中文"];

/** Auto Power Off idle times the unit offers, in minutes. */
export const AUTO_POWER_OFF_TIMES = Array.from(
  { length: AUTO_POWER_OFF_MAX - AUTO_POWER_OFF_MIN + 1 },
  (_, i) => AUTO_POWER_OFF_MIN + i,
);

/** Every value the screen holds. Fields the model does not have are still present
 *  (the row renders locked, showing what the unit would report) but are neither read
 *  nor written — see `setupSupport`. */
export interface DeviceSetup {
  brightness: number;
  autoPowerOff: boolean;
  autoPowerOffTime: number;
  hdcp: boolean;
  hdmiChannels: number;
  dateFormat: number;
  timeFormat: number;
  timeZone: number;
  language: number;
  usbSuppression: number;
  knobs: UdkAssignment[];
  /** The User Defined Knobs bank the unit is on, 0..3 = banks 1..4: the bank the screen
   *  opens on. Read and never written, so no change is ever made of it. */
  knobBank: number;
}

/** Which SETUP pages the model actually has, derived from the hardware it is fitted
 *  with rather than from a second list of model ids: the HDMI page needs the HDMI
 *  input, and the Date/Time menu exists to date-stamp microSD recordings, so a model
 *  without the recorder has no such menu. */
export interface SetupSupport {
  hdmi: boolean;
  dateTime: boolean;
}

export function setupSupport(model: DeviceModel): SetupSupport {
  return { hdmi: model.hasHDMI, dateTime: model.hasSD };
}

/** The knob assignments a unit leaves the factory with, by slot (y = bank × 4 + knob). */
const UDK_FACTORY: Readonly<Record<number, UdkAssignment>> = {
  [udkSlot(0, 0)]: { fn: "Phones", p1: "Phones 1", p2: "Level" },
  [udkSlot(0, 1)]: { fn: "Phones", p1: "Phones 2", p2: "Level" },
  [udkSlot(1, 0)]: { fn: "Brightness", p1: "Screen", p2: "" },
  [udkSlot(1, 3)]: { fn: "Oscillator", p1: "Level", p2: "" },
  [udkSlot(2, 0)]: { fn: "Monitor", p1: "Monitor 1", p2: "Level" },
  [udkSlot(2, 1)]: { fn: "Monitor", p1: "Monitor 2", p2: "Level" },
};

/** Whether Auto Power Off is on as each model leaves the factory. */
const AUTO_POWER_OFF_SHIPPED: Readonly<Record<ModelId, boolean>> = { URX22: false, URX44: false, URX44V: true };

/** The value a screen starts from before a device is read: `model`'s factory settings, so
 *  a locked or unread row shows something defined rather than zero. */
export function defaultDeviceSetup(model: DeviceModel): DeviceSetup {
  return {
    brightness: BRIGHTNESS_MAX,
    autoPowerOff: AUTO_POWER_OFF_SHIPPED[model.id],
    autoPowerOffTime: AUTO_POWER_OFF_MAX,
    hdcp: true,
    hdmiChannels: 0,
    dateFormat: 0,
    timeFormat: 0,
    timeZone: 139,
    language: 0,
    usbSuppression: 0,
    knobs: Array.from({ length: UDK_SLOTS }, (_, y) => ({ ...(UDK_FACTORY[y] ?? UDK_UNASSIGNED) })),
    knobBank: 0,
  };
}

/** Bring a value into range on the way out to hardware. The last line before a
 *  write, matching translate.ts's coercion: the broker stores an out-of-range Time
 *  Zone index verbatim instead of clamping, so nothing downstream will catch it.
 *  A reading is never passed through here: the screen holds what the unit reported,
 *  and only what the operator edits is coerced (`coerceDeviceSetupFields`). */
export function coerceDeviceSetup(s: DeviceSetup): DeviceSetup {
  return {
    ...s,
    brightness: clamp(Math.round(s.brightness), BRIGHTNESS_MIN, BRIGHTNESS_MAX),
    autoPowerOffTime: clamp(Math.round(s.autoPowerOffTime), AUTO_POWER_OFF_MIN, AUTO_POWER_OFF_MAX),
    hdmiChannels: clamp(Math.round(s.hdmiChannels), 0, HDMI_CHANNEL_LABELS.length - 1),
    dateFormat: clamp(Math.round(s.dateFormat), 0, DATE_FORMAT_LABELS.length - 1),
    timeFormat: clamp(Math.round(s.timeFormat), 0, TIME_FORMAT_LABELS.length - 1),
    timeZone: clamp(Math.round(s.timeZone), 0, TIME_ZONE_CITIES.length - 1),
    language: clamp(Math.round(s.language), 0, DEVICE_LANGUAGE_LABELS.length - 1),
    usbSuppression: clamp(Math.round(s.usbSuppression), 0, USB_SUPPRESSION_LABELS.length - 1),
    knobs: s.knobs.map(normalizeUdk),
  };
}

/** The fields `patch` carries, each coerced the way `coerceDeviceSetup` coerces it, and
 *  nothing else. A field the patch sets back to `reading`'s value keeps that value as the
 *  unit holds it, catalog or not. Knobs are taken as given: the knob row normalizes the one
 *  assignment it edits, and normalizing the whole list would move the knobs nobody touched. */
export function coerceDeviceSetupFields(patch: Partial<DeviceSetup>, reading: DeviceSetup): Partial<DeviceSetup> {
  const coerced = coerceDeviceSetup({ ...reading, ...patch });
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(patch) as (keyof DeviceSetup)[]) {
    if (key === "knobs") out.knobs = patch.knobs;
    else out[key] = patch[key] === reading[key] ? reading[key] : coerced[key];
  }
  return out as Partial<DeviceSetup>;
}

/** One pending hardware write. `y` is the parameter instance (0 for every global,
 *  the knob slot for the User Defined Knobs strings). */
export type SetupWrite =
  | { kind: "num"; name: WritableParamName; y: number; value: number }
  | { kind: "str"; name: WritableParamName; y: number; value: string };

/** The SETUP > GENERAL values read and written one address each, and the knob bank, which is only read. */
type SetupParamName =
  | "BRIGHTNESS"
  | "AUTO_POWER_OFF"
  | "AUTO_POWER_OFF_TIME"
  | "DEVICE_LANGUAGE"
  | "USB_SUPPRESSION"
  | "HDMI_HDCP"
  | "HDMI_INPUT_CHANNELS"
  | "DATE_FORMAT"
  | "TIME_FORMAT"
  | "TIME_ZONE"
  | "UDK_BANK";

/** The control package's setting each of them is read and written as. */
const SETUP_SETTING: Readonly<Record<SetupParamName, DeviceWideSettingId>> = {
  BRIGHTNESS: "device.brightness",
  AUTO_POWER_OFF: "device.auto-power-off",
  AUTO_POWER_OFF_TIME: "device.auto-power-off-time",
  DEVICE_LANGUAGE: "device.language",
  USB_SUPPRESSION: "device.usb-suppression",
  HDMI_HDCP: "device.hdmi-hdcp",
  HDMI_INPUT_CHANNELS: "device.hdmi-input-channels",
  DATE_FORMAT: "device.date-format",
  TIME_FORMAT: "device.time-format",
  TIME_ZONE: "device.time-zone-index",
  UDK_BANK: "knob.bank",
};

/** Whether a write names one of the SETUP > GENERAL values (the knob bank is never written). */
const isSetupParam = (name: WritableParamName): name is Exclude<SetupParamName, "UDK_BANK"> =>
  Object.hasOwn(SETUP_SETTING, name);

/** Read the whole screen from the connected device. Rejects on the first failure:
 *  a partial read cannot be diffed against without inviting a write of values that
 *  were never established. A value the control package reads as an invalid response
 *  — a time or a time zone off the unit's list, a choice off its menu, a switch that is
 *  neither on nor off — is such a failure, so the screen does not open on it. */
export async function readDeviceSetup(model: DeviceModel): Promise<DeviceSetup> {
  const support = setupSupport(model);
  const setup = defaultDeviceSetup(model);
  // Every read is a blocking round trip: the vd protocol carries no request id, so
  // the worker completes one command before dequeuing the next and there is nothing
  // to parallelize. That makes it worth not asking for values that cannot be used.
  // Each is read through the package and handed on as the raw it sends for the value,
  // so the screen keeps its own form (an index, 1 / 0, the knob bank from 0).
  const num = async (name: SetupParamName): Promise<number> => {
    const setting = deviceSetting(model.id, SETUP_SETTING[name]);
    return encodeSetting(setting, await deviceRead(setting, PARAMS[name].id, 0, 0));
  };
  // trimEnd, not trim: the device right-pads its stored strings, and a leading space
  // would be the device's own spelling if it ever used one. The package hands on each
  // string as the unit holds it, padding included.
  const knob = async (y: number): Promise<UdkAssignment> => {
    const read = await deviceReadKnob(model.id, y);
    return { fn: read.fn.trimEnd(), p1: read.p1.trimEnd(), p2: read.p2.trimEnd() };
  };

  setup.brightness = await num("BRIGHTNESS");
  setup.autoPowerOff = (await num("AUTO_POWER_OFF")) !== 0;
  setup.autoPowerOffTime = await num("AUTO_POWER_OFF_TIME");
  setup.language = await num("DEVICE_LANGUAGE");
  setup.usbSuppression = await num("USB_SUPPRESSION");
  setup.knobBank = await num("UDK_BANK");
  if (support.hdmi) {
    setup.hdcp = (await num("HDMI_HDCP")) !== 0;
    setup.hdmiChannels = await num("HDMI_INPUT_CHANNELS");
  }
  if (support.dateTime) {
    setup.dateFormat = await num("DATE_FORMAT");
    setup.timeFormat = await num("TIME_FORMAT");
    setup.timeZone = await num("TIME_ZONE");
  }
  for (let y = 0; y < UDK_SLOTS; y++) {
    // The package reads a knob's three strings together, and a failure of any fails the knob.
    const { fn, p1 } = await knob(y);
    const entry = UDK_FUNCTIONS.find((f) => f.fn === fn);
    // Parameter 1 only carries information where the function offers a choice
    // (Monitor / Phones); elsewhere — and for Parameter 2, which never offers more
    // than one value — normalizeUdk puts the catalog's value in place of what came back.
    const chooses = entry !== undefined && entry.p1.length > 1;
    // A Function the catalog does not have is kept as the unit holds it, so the screen
    // can say the knob is on something it does not offer rather than name an assignment
    // the unit is not on; its two parameters are not shown. A Parameter 1 the function
    // offers a choice for is kept as read the same way, catalog or not.
    setup.knobs[y] = !entry
      ? { fn, p1: "", p2: "" }
      : chooses
        ? { ...normalizeUdk({ fn, p1, p2: "" }), p1 }
        : normalizeUdk({ fn, p1, p2: "" });
  }
  return setup;
}

/** Which row a change belongs to: a scalar field, or one User Defined Knobs slot. */
export type SetupField = Exclude<keyof DeviceSetup, "knobs" | "knobBank"> | `knob${number}`;

export const knobField = (slot: number): SetupField => `knob${slot}`;

/** One thing the operator changed, the row it belongs to, and the writes it takes.
 *  A knob is one change worth three writes — counting writes would report "3
 *  unapplied changes" for a single dropdown. The screen counts these, marks the
 *  named rows, and sends the flattened writes, so what is highlighted, what is
 *  counted and what is written cannot drift apart. */
export interface SetupChange {
  field: SetupField;
  writes: SetupWrite[];
}

/** What applying `next` would send, given what the device reported as `current`.
 *  The two are compared as they stand — `current` is the reading, uncoerced, so a field
 *  the operator left alone holds the same value in both whatever it is, and nothing is
 *  written for it. A field that differs is written at its coerced value. Fields the model
 *  does not have are skipped: their rows are locked, and writing a page the unit does not
 *  have is a guess about hardware. */
export function deviceSetupChanges(model: DeviceModel, current: DeviceSetup, next: DeviceSetup): SetupChange[] {
  const support = setupSupport(model);
  const to = coerceDeviceSetup(next);
  const changes: SetupChange[] = [];
  const num = (field: SetupField, name: WritableParamName, a: number, b: number, sent: number): void => {
    if (a !== b) changes.push({ field, writes: [{ kind: "num", name, y: 0, value: sent }] });
  };
  const bit = (v: boolean): number => (v ? 1 : 0);

  num("brightness", "BRIGHTNESS", current.brightness, next.brightness, to.brightness);
  num("autoPowerOff", "AUTO_POWER_OFF", bit(current.autoPowerOff), bit(next.autoPowerOff), bit(to.autoPowerOff));
  num("autoPowerOffTime", "AUTO_POWER_OFF_TIME", current.autoPowerOffTime, next.autoPowerOffTime, to.autoPowerOffTime);
  num("language", "DEVICE_LANGUAGE", current.language, next.language, to.language);
  num("usbSuppression", "USB_SUPPRESSION", current.usbSuppression, next.usbSuppression, to.usbSuppression);
  if (support.hdmi) {
    num("hdcp", "HDMI_HDCP", bit(current.hdcp), bit(next.hdcp), bit(to.hdcp));
    num("hdmiChannels", "HDMI_INPUT_CHANNELS", current.hdmiChannels, next.hdmiChannels, to.hdmiChannels);
  }
  if (support.dateTime) {
    num("dateFormat", "DATE_FORMAT", current.dateFormat, next.dateFormat, to.dateFormat);
    num("timeFormat", "TIME_FORMAT", current.timeFormat, next.timeFormat, to.timeFormat);
    num("timeZone", "TIME_ZONE", current.timeZone, next.timeZone, to.timeZone);
  }
  for (let y = 0; y < UDK_SLOTS; y++) {
    const a = current.knobs[y] ?? UDK_UNASSIGNED;
    const b = next.knobs[y] ?? UDK_UNASSIGNED;
    const sent = to.knobs[y] ?? UDK_UNASSIGNED;
    // All three columns go together or none do. The device does not reconcile a
    // partial write: writing only the function leaves the old parameters beside it,
    // and the unit then shows a triple no menu could have produced.
    if (a.fn !== b.fn || a.p1 !== b.p1 || a.p2 !== b.p2) {
      changes.push({
        field: knobField(y),
        writes: [
          { kind: "str", name: "UDK_FUNCTION", y, value: sent.fn },
          { kind: "str", name: "UDK_PARAM1", y, value: sent.p1 },
          { kind: "str", name: "UDK_PARAM2", y, value: sent.p2 },
        ],
      });
    }
  }
  return changes;
}

/** The writes those changes imply, in order. */
export function diffDeviceSetup(model: DeviceModel, current: DeviceSetup, next: DeviceSetup): SetupWrite[] {
  return deviceSetupChanges(model, current, next).flatMap((c) => c.writes);
}

/** Send the writes in order, stopping at the first failure, each through the control
 *  package. Order matters within a knob's triple, which goes out as the package's one
 *  knob assignment — its Function, Parameter 1 and Parameter 2, in that order — and
 *  stopping keeps the unit in a state the operator can re-apply from: the next read shows
 *  what landed, and the diff is computed again. */
export async function sendDeviceSetup(model: DeviceModel, writes: readonly SetupWrite[]): Promise<void> {
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i]!;
    if (w.kind === "num") {
      if (!isSetupParam(w.name)) throw new Error(`${w.name} is no SETUP > GENERAL value`);
      const setting = deviceSetting(model.id, SETUP_SETTING[w.name]);
      await deviceWrite({ paramId: PARAMS[w.name].id, x: 0, y: w.y, setting }, w.value);
      continue;
    }
    // A knob's three strings, which `deviceSetupChanges` always emits together and in order.
    const [p1, p2] = [writes[i + 1], writes[i + 2]];
    if (
      w.name !== "UDK_FUNCTION" ||
      p1?.kind !== "str" ||
      p1.name !== "UDK_PARAM1" ||
      p1.y !== w.y ||
      p2?.kind !== "str" ||
      p2.name !== "UDK_PARAM2" ||
      p2.y !== w.y
    )
      throw new Error(`knob ${w.y}'s assignment is written whole: Function, Parameter 1, Parameter 2`);
    await deviceWriteKnob(model.id, w.y, { fn: w.value, p1: p1.value, p2: p2.value });
    i += 2;
  }
}

/** `setup` as the unit holds it once `writes` have landed. */
export function withSetupWrites(setup: DeviceSetup, writes: readonly SetupWrite[]): DeviceSetup {
  const next: DeviceSetup = { ...setup, knobs: setup.knobs.map((k) => ({ ...k })) };
  for (const w of writes) {
    if (w.kind === "str") {
      const knob = next.knobs[w.y];
      if (!knob) continue;
      if (w.name === "UDK_FUNCTION") knob.fn = w.value;
      else if (w.name === "UDK_PARAM1") knob.p1 = w.value;
      else if (w.name === "UDK_PARAM2") knob.p2 = w.value;
      continue;
    }
    switch (w.name) {
      case "BRIGHTNESS":
        next.brightness = w.value;
        break;
      case "AUTO_POWER_OFF":
        next.autoPowerOff = w.value !== 0;
        break;
      case "AUTO_POWER_OFF_TIME":
        next.autoPowerOffTime = w.value;
        break;
      case "DEVICE_LANGUAGE":
        next.language = w.value;
        break;
      case "USB_SUPPRESSION":
        next.usbSuppression = w.value;
        break;
      case "HDMI_HDCP":
        next.hdcp = w.value !== 0;
        break;
      case "HDMI_INPUT_CHANNELS":
        next.hdmiChannels = w.value;
        break;
      case "DATE_FORMAT":
        next.dateFormat = w.value;
        break;
      case "TIME_FORMAT":
        next.timeFormat = w.value;
        break;
      case "TIME_ZONE":
        next.timeZone = w.value;
        break;
    }
  }
  return next;
}
