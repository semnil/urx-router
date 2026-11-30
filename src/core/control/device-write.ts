// The one funnel every parameter write goes through (`sendCommands`, Live sync's flush): a command
// the control package owns (`VdCommand.setting` under K35: the input stage, a channel's basic
// controls and its processing, the sends and the bus controls, the Insert FX and the FX returns, the
// outputs) is
// written with the package's `writeSetting` over the shell's transport (`package-transport.ts`);
// every other goes out as `vdSet`. A package write passes the page's holds first, as `vdSet` does, and its failure reaches
// the caller worded and marked as `vdSet`'s would be, so a refusal, an unsent write and the unit's
// own rejection read the same whichever way the write went.

import { OperationContext, operationFailureOf, writeSetting } from "@urx/device-control/operations";
import {
  valueOfRaw,
  valueOfText,
  type PackageSetting,
  type PackageSettingId,
  type PackageValue,
} from "./package-setting";
import { packageTransport } from "../package-transport";
import { deviceWritesHeld, pageWriteRefusal, vdSet, vdSetStr, WRITES_HELD } from "../platform";

/** `writeSetting` for a setting held as data rather than spelled at the call. */
const writeHeldSetting = writeSetting as unknown as (
  context: OperationContext,
  id: PackageSettingId,
  target: PackageSetting["target"],
  value: PackageValue,
) => Promise<unknown>;

/** Where a write goes, as the shell names an address in its failures. */
const at = (paramId: number, x: number, y: number): string => `${paramId}:${x}:${y}`;

/** A package write's failure, worded and marked as the shell words and marks `vdSet`'s (vd.rs `request_text`). */
export function writeErrorOf(error: unknown, where: string): Error {
  const failure = operationFailureOf(error);
  if (!failure) return error instanceof Error ? error : new Error(String(error));
  const progress = (failure.progress ?? {}) as { outcome?: unknown; responseCode?: unknown };
  // A prerequisite check stops before any request of the write, and carries no progress (an effect parameter's
  // selector reads): nothing of it was sent.
  const unsent = progress.outcome === "not_sent" || failure.progress === null;
  let text: string;
  switch (failure.code) {
    case "response_timeout":
      text = `broker-timeout: ${where}`;
      break;
    case "device_rejected":
      text =
        typeof progress.responseCode === "string"
          ? `broker-rejected: ${where} response_code ${progress.responseCode}`
          : `broker-rejected: ${where}`;
      break;
    case "invalid_response":
      text = `broker-bad-response: ${where}`;
      break;
    case "not_connected":
      text = "not-connected";
      break;
    case "send_timeout":
      text = `broker-timeout: sending ${where}`;
      break;
    case "precondition_failed":
      // The package's own check before an effect parameter's write: the unit's selector names
      // another effect, or another holder of the engine holds another layout. Nothing was sent.
      if (failure.phase === "preparation") {
        text = `effect-mismatch: ${where}`;
        break;
      }
      // A write the shell held for the unit's Console Lock: the page has handed the announcement
      // on by now (package-transport.ts), so its own hold is set, and the refusal is that hold's.
      text = deviceWritesHeld()
        ? `${WRITES_HELD}: the unit is under Console Lock, so the app sends it nothing`
        : `broker-io: ${where} refused locally`;
      break;
    case "invalid_input":
      text = `broker-bad-response: ${where} could not be framed`;
      break;
    case "connection_lost":
      // The record does not say what ended the link — the unit going offline or Device Center
      // closing it — so the words say the link dropped and name both.
      text = "device-lost";
      break;
    default:
      text = `broker-io: ${failure.code}`;
  }
  return Object.assign(new Error(text), unsent ? { notSent: true } : {});
}

/** Writes `setting` with the plan value `raw` stands for, through the control package. */
async function writePackage(setting: PackageSetting, raw: number, where: string): Promise<void> {
  const refused = pageWriteRefusal();
  if (refused) return refused;
  const context = new OperationContext(packageTransport(), setting.model);
  try {
    await writeHeldSetting(context, setting.id, setting.target, valueOfRaw(setting, raw));
  } catch (error) {
    throw writeErrorOf(error, where);
  } finally {
    context.finish();
  }
}

/** A string write through the control package. A channel's or a bus's name: the router has already
 *  dropped what the package refuses, cut it to the unit's length and dropped its trailing spaces
 *  (`nameForUnit`), and the package sends it as it is. The SSMCS preset: its four digits, handed over as the index they stand for. */
async function writePackageName(setting: PackageSetting, text: string, where: string): Promise<void> {
  const refused = pageWriteRefusal();
  if (refused) return refused;
  const context = new OperationContext(packageTransport(), setting.model);
  try {
    const value = setting.id === "channel.name" || setting.id === "bus.name" ? text : valueOfText(setting, text);
    await writeHeldSetting(context, setting.id, setting.target, value);
  } catch (error) {
    throw writeErrorOf(error, where);
  } finally {
    context.finish();
  }
}

/** One string write: through the control package for a channel's name, a bus's the package writes and
 *  the SSMCS preset, `vdSetStr` otherwise (a MIX's name). */
export function deviceWriteName(
  write: { readonly param: number; readonly y: number; readonly setting?: PackageSetting },
  value: string,
): Promise<void> {
  return write.setting
    ? writePackageName(write.setting, value, at(write.param, 0, write.y))
    : vdSetStr(write.param, 0, write.y, value);
}

/** One parameter write: through the control package for a command it owns, `vdSet` otherwise. */
export function deviceWrite(
  command: { readonly paramId: number; readonly x: number; readonly y: number; readonly setting?: PackageSetting },
  value: number,
): Promise<void> {
  return command.setting
    ? writePackage(command.setting, value, at(command.paramId, command.x, command.y))
    : vdSet(command.paramId, command.x, command.y, value);
}
