// The device controls, integration and panel selection as the control package reads and writes them
// (K35 "Device controls, integration and panel selection"): the setting each of the unit's addresses
// outside the plan's mixer stands for — SETUP > GENERAL and the User Defined Knobs, the sample rate and
// Follow USB, Console Lock, Software Integration, HOME's [Sends] destination and the LCD's stereo
// selection — and the package's strict reading of a value the unit announced at one of them. No platform
// or transport import, so a pure module (the plan's emit, a notify's decode) can name them.

import type { DeviceModel } from "../../models/types";
import { decodeSetting, type DeviceControlSettingId, type PackageSetting } from "./package-setting";
import { PARAMS } from "./params";

/** A setting of the family addressed by no target: every one but a knob's assignment and a Post Fader Send. */
export type DeviceWideSettingId = Exclude<DeviceControlSettingId, "knob.assignment" | "integration.post-fader-source">;

/** The device-wide setting `id` on a unit of `model`. */
export const deviceSetting = (model: string, id: DeviceWideSettingId): PackageSetting => ({ model, id, target: {} });

/** The setting each device-wide address of the family stands for (all at x 0, y 0), by parameter id. */
const DEVICE_WIDE: ReadonlyMap<number, DeviceWideSettingId> = new Map<number, DeviceWideSettingId>([
  [PARAMS.BRIGHTNESS.id, "device.brightness"],
  [PARAMS.AUTO_POWER_OFF.id, "device.auto-power-off"],
  [PARAMS.AUTO_POWER_OFF_TIME.id, "device.auto-power-off-time"],
  [PARAMS.DEVICE_LANGUAGE.id, "device.language"],
  [PARAMS.USB_SUPPRESSION.id, "device.usb-suppression"],
  [PARAMS.DATE_FORMAT.id, "device.date-format"],
  [PARAMS.TIME_FORMAT.id, "device.time-format"],
  [PARAMS.TIME_ZONE.id, "device.time-zone-index"],
  [PARAMS.HDMI_HDCP.id, "device.hdmi-hdcp"],
  [PARAMS.HDMI_INPUT_CHANNELS.id, "device.hdmi-input-channels"],
  [PARAMS.SAMPLE_RATE.id, "device.sample-rate"],
  [PARAMS.FOLLOW_USB.id, "device.follow-usb"],
  [PARAMS.CONSOLE_LOCK.id, "device.console-lock"],
  [PARAMS.UDK_BANK.id, "knob.bank"],
  [PARAMS.DAW_INTEGRATION.id, "integration.active"],
  [PARAMS.SENDS_TARGET.id, "panel.sends-target"],
  [PARAMS.LCD_SELECTION.id, "panel.stereo-selection"],
]);

/** The FX bus each Post Fader Send address belongs to, as the package names it. */
const POST_FADER_BUS: ReadonlyMap<number, "fx-1" | "fx-2"> = new Map([
  [PARAMS.POST_FADER_SEND_FX1.id, "fx-1"],
  [PARAMS.POST_FADER_SEND_FX2.id, "fx-2"],
]);

/** An FX bus's Post Fader Send source on a unit of `model`. */
export const postFaderSetting = (model: string, bus: "fx-1" | "fx-2"): PackageSetting => ({
  model,
  id: "integration.post-fader-source",
  target: { bus },
});

/** The setting of the family a numeric address of `model`'s unit stands for, or undefined for any other address, a
 *  knob's strings among them (text, which the package reads whole and refuses none of). */
export function deviceControlSettingAt(
  model: DeviceModel,
  paramId: number,
  x: number,
  y: number,
): PackageSetting | undefined {
  if (x !== 0 || y !== 0) return undefined;
  const id = DEVICE_WIDE.get(paramId);
  if (id !== undefined) return deviceSetting(model.id, id);
  const bus = POST_FADER_BUS.get(paramId);
  return bus === undefined ? undefined : postFaderSetting(model.id, bus);
}

/**
 * The reason a value the unit announced at one of the family's numeric addresses cannot be taken: the address and
 * the value, where the control package reads that value as an invalid response — a switch neither on nor off, a
 * choice off the menu, a rate outside its set, a knob bank outside 1 to 4, a Console Lock neither locked nor
 * unlocked — and a string, which the shell hands on with a 0 beside it and none of these addresses holds. Null for
 * a value it reads, and for any other address or one `model` does not have.
 */
export function refusedAnnouncement(
  model: DeviceModel,
  p: {
    readonly paramId: number;
    readonly x: number;
    readonly y: number;
    readonly value: number;
    readonly valueStr?: string;
  },
): string | null {
  const setting = deviceControlSettingAt(model, p.paramId, p.x, p.y);
  if (!setting) return null;
  let value;
  try {
    value = decodeSetting(setting, p.value);
  } catch {
    // A setting this model does not have (the date and time on a URX22, HDMI off a URX44V): not one of its own.
    return null;
  }
  const where = `${p.paramId}:${p.x}:${p.y}`;
  // Not the number beside it: a string is not a value of a numeric setting, so the 0 says nothing.
  if (p.valueStr !== undefined) return `${where} = ${JSON.stringify(p.valueStr)}`;
  return value === undefined ? `${where} = ${p.value}` : null;
}
