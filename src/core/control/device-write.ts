// The one funnel every parameter write goes through (`sendCommands`, Live sync's flush): a command
// the control package owns (`VdCommand.setting` under K35: the input stage, a channel's basic
// controls and its processing, the sends and the bus controls, the Insert FX and the FX returns, the
// outputs, the oscillator, the device controls) is
// written with the package's `writeSetting` over the shell's transport (`package-transport.ts`);
// every other goes out as `vdSet`. A User Defined Knob's three strings go out together, as the
// package's one knob assignment (`deviceWriteKnob`). A package write passes the page's holds first, as `vdSet` does, and its failure reaches
// the caller worded and marked as `vdSet`'s would be, so a refusal, an unsent write and the unit's
// own rejection read the same whichever way the write went.

import type { KnobAssignment, KnobTarget } from "@urx/device-control/catalog";
import { OperationContext, operationFailureOf, writeSetting } from "@urx/device-control/operations";
import type { Transport } from "@urx/device-control/operations";
import {
  isGeqSetting,
  readsUnitFirst,
  valueOfRaw,
  valueOfText,
  type PackageSetting,
  type PackageSettingId,
  type PackageValue,
} from "./package-setting";
import { PARAMS } from "./params";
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

/** The value a device setting's write read before it wrote, where the package's check stopped it: Follow USB, or the
 *  microSD recorder's state, at the address it was read at. */
export interface PrerequisiteRead {
  readonly paramId: number;
  readonly x: number;
  readonly y: number;
  /** Whether the read itself failed. */
  failed?: boolean;
}

/** A request of one operation the unit answered with a refusal, as the shell's record of it says (vd.rs): its address,
 *  the unit's response code where the shell gave one, and whether it was a read. */
export interface RefusedRequest {
  readonly where: string;
  readonly responseCode?: string;
  readonly read: boolean;
}

const READS = new Set<PropertyKey>(["getNumeric", "getText", "getName"]);
const WRITES = new Set<PropertyKey>(["setNumeric", "setText"]);

/** `transport`, keeping the last request the unit answered with a refusal (`refused`). The package's failure names
 *  the setting the operation was for and keeps no code for a failed read; the shell's record of the refused request
 *  carries both, whichever of the operation's requests it was: an effect's type ahead of its value, a selection ahead
 *  of an Insert FX parameter, the lock ahead of a run's writes. */
export function refusalNoted(transport: Transport): {
  transport: Transport;
  refused: () => RefusedRequest | undefined;
} {
  let refused: RefusedRequest | undefined;
  const noted = new Proxy(transport, {
    get(target, key) {
      if (READS.has(key) || WRITES.has(key))
        return async (...args: unknown[]) => {
          const read = READS.has(key);
          const record = await (target[key as keyof Transport] as (...a: unknown[]) => Promise<unknown>).apply(
            target,
            args,
          );
          const r = record as { kind?: unknown; evidence?: { state?: unknown; responseCode?: unknown } } | null;
          if (r?.kind === "failure" && r.evidence?.state === "rejected") {
            const address = args[0] as { paramId: number; x: unknown; y: unknown };
            const code = r.evidence.responseCode;
            refused = {
              where: at(address.paramId, Number(address.x), Number(address.y)),
              ...(typeof code === "string" ? { responseCode: code } : {}),
              read,
            };
          }
          return record;
        };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { transport: noted, refused: () => refused };
}

/** A write the unit refused, worded as the shell words one (`broker-rejected`, vd.rs `request_text`): at `where`, with
 *  the unit's code where the shell gave one. */
const refusedWriteText = (where: string, responseCode?: string): string =>
  responseCode === undefined ? `broker-rejected: ${where}` : `broker-rejected: ${where} response_code ${responseCode}`;

/** A read the unit refused, worded as the shell words one (`broker-rejected-read`, vd.rs): at `where`, with the unit's
 *  code where the shell gave one. */
export const refusedReadText = (where: string, responseCode?: string): string =>
  responseCode === undefined
    ? `broker-rejected-read: ${where}`
    : `broker-rejected-read: ${where} response_code ${responseCode}`;

/** `error` as the refusal of the read `refused`, where the unit refusing that read is what failed the operation: at the
 *  read's own address, with the unit's own code. Undefined for any other failure, and for the refusal of a write. */
export function refusedReadOf(error: unknown, refused: RefusedRequest | undefined): Error | undefined {
  if (operationFailureOf(error)?.code !== "device_rejected" || !refused?.read) return undefined;
  return new Error(refusedReadText(refused.where, refused.responseCode));
}

/** A package write's failure, worded and marked as the shell words and marks `vdSet`'s (vd.rs `request_text`).
 *  `id` is the setting the write was for, where its refusal is worded by the setting (a Flex12GEQ write's);
 *  `prerequisite` is the last value the write read before it wrote, for a write that reads the unit first;
 *  `refusedForLock` is whether Console Lock stopped the write, as its transport recorded it when it stopped. */
export function writeErrorOf(
  error: unknown,
  where: string,
  id?: PackageSettingId,
  prerequisite?: PrerequisiteRead,
  refusedForLock?: boolean,
): Error {
  const failure = operationFailureOf(error);
  if (!failure) return error instanceof Error ? error : new Error(String(error));
  const progress = (failure.progress ?? {}) as { outcome?: unknown; responseCode?: unknown };
  // A prerequisite check stops before any request of the write, and carries no progress (an effect parameter's
  // selector reads): nothing of it was sent.
  const unsent = progress.outcome === "not_sent" || failure.progress === null;
  // The read ahead of a device setting's write, which stopped it: Follow USB on, the recorder holding a file, or a
  // value there the package does not read. Worded by what was read, at the address the write was for.
  if (prerequisite && failure.progress === null) {
    const read = at(prerequisite.paramId, prerequisite.x, prerequisite.y);
    // The read itself failed: the failure is that read's, at its own address.
    if (prerequisite.failed) where = read;
    if (failure.code === "precondition_failed" && failure.phase === "preparation")
      return Object.assign(
        new Error(
          prerequisite.paramId === PARAMS.FOLLOW_USB.id ? `follow-usb-on: ${where}` : `recorder-busy: ${where}`,
        ),
        { notSent: true },
      );
    if (failure.code === "invalid_response")
      return Object.assign(new Error(`broker-bad-response: ${read}`), { notSent: true });
  }
  let text: string;
  switch (failure.code) {
    case "response_timeout":
      text = `broker-timeout: ${where}`;
      break;
    case "device_rejected":
      text = refusedWriteText(where, typeof progress.responseCode === "string" ? progress.responseCode : undefined);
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
      // another effect, or another holder of the engine holds another layout. Before a Flex12GEQ
      // write: the unit's bus is not on Flex12GEQ. Nothing was sent.
      if (failure.phase === "preparation") {
        text = id !== undefined && isGeqSetting(id) ? `geq-type-mismatch: ${where}` : `effect-mismatch: ${where}`;
        break;
      }
      // A write Console Lock stopped — the page's own hold, or the shell holding it — as its transport recorded
      // it then: an unlock that arrives before the refusal is worded leaves it the lock's (package-transport.ts).
      // Without that record, the page's hold as it stands.
      text =
        (refusedForLock ?? deviceWritesHeld())
          ? `${WRITES_HELD}: the unit is under Console Lock, so the app sends it nothing`
          : `broker-io: ${where} refused locally`;
      break;
    case "invalid_input":
      // A band gain outside the GEQ Limit the unit holds on that side, which the package reads before the write.
      text =
        id === "bus.geq.gain" ? `geq-limit-refused: ${where}` : `broker-bad-response: ${where} could not be framed`;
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

/** `transport`, noting the address of each numeric read made through it in `reads`, in order. */
function noting(transport: Transport, reads: PrerequisiteRead[]): Transport {
  return new Proxy(transport, {
    get(target, key) {
      if (key === "getNumeric")
        return (...args: Parameters<Transport["getNumeric"]>) => {
          const [address] = args;
          const read: PrerequisiteRead = { paramId: address.paramId, x: Number(address.x), y: Number(address.y) };
          reads.push(read);
          const answered = target.getNumeric(...args);
          void answered.then(
            (record) => {
              if ((record as { kind?: unknown } | null)?.kind === "failure") read.failed = true;
            },
            () => (read.failed = true),
          );
          return answered;
        };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/** Writes `setting` with the plan value `raw` stands for, through the control package. A write that reads the unit
 *  first (`readsUnitFirst`) is told apart by what it read when the package's check stops it. */
async function writePackage(setting: PackageSetting, raw: number, where: string): Promise<void> {
  const refused = pageWriteRefusal();
  if (refused) return refused;
  const reads: PrerequisiteRead[] = [];
  const shell = packageTransport();
  const noted = refusalNoted(shell);
  const transport = readsUnitFirst(setting) ? noting(noted.transport, reads) : noted.transport;
  const context = new OperationContext(transport, setting.model);
  try {
    await writeHeldSetting(context, setting.id, setting.target, valueOfRaw(setting, raw));
  } catch (error) {
    // A read the write made first, refused by the unit: that read's refusal, at its address with the unit's code. The
    // package sends a write's request after every read it makes for it, so nothing of the write was sent.
    const read = refusedReadOf(error, noted.refused());
    if (read) throw Object.assign(read, { notSent: true });
    throw writeErrorOf(error, where, setting.id, reads.at(-1), shell.refusedForLock);
  } finally {
    context.finish();
  }
}

/** `writeSetting` of a knob's assignment: its three strings, written in order. */
const writeHeldKnob = writeSetting as unknown as (
  context: OperationContext,
  id: "knob.assignment",
  target: KnobTarget,
  value: KnobAssignment,
) => Promise<unknown>;

/** The three addresses of a knob's assignment, in the order the package writes and reads them. */
export const KNOB_COMPONENTS = [
  { name: "function", paramId: PARAMS.UDK_FUNCTION.id },
  { name: "parameter1", paramId: PARAMS.UDK_PARAM1.id },
  { name: "parameter2", paramId: PARAMS.UDK_PARAM2.id },
] as const;

/** A knob as the package names it: the bank 1…4 and the knob A…D of the flat slot `y` (bank × 4 + knob). */
export const knobTargetOf = (y: number): KnobTarget => ({
  bank: Math.floor(y / 4) + 1,
  knob: (["a", "b", "c", "d"] as const)[y % 4]!,
});

/** One User Defined Knob's assignment, written through the control package at slot `y`: its Function, Parameter 1
 *  and Parameter 2 in that order, stopping at the first that fails, as one of the package's seven assignments. A
 *  failure names the address of the string that failed. */
export async function deviceWriteKnob(
  model: string,
  y: number,
  assignment: { readonly fn: string; readonly p1: string; readonly p2: string },
): Promise<void> {
  const refused = pageWriteRefusal();
  if (refused) return refused;
  const shell = packageTransport();
  const context = new OperationContext(shell, model);
  try {
    await writeHeldKnob(context, "knob.assignment", knobTargetOf(y), {
      function: assignment.fn,
      parameter1: assignment.p1,
      parameter2: assignment.p2,
    });
  } catch (error) {
    const steps = (
      operationFailureOf(error)?.progress as { steps?: readonly { outcome: string; responseCode?: unknown }[] } | null
    )?.steps;
    const failed = Math.max(0, steps?.findIndex((step) => step.outcome !== "accepted") ?? 0);
    const where = at(KNOB_COMPONENTS[failed]?.paramId ?? PARAMS.UDK_FUNCTION.id, 0, y);
    // The unit refusing one of the strings: the package keeps its code on that string's step, not on the whole.
    const code = steps?.[failed]?.responseCode;
    if (operationFailureOf(error)?.code === "device_rejected" && typeof code === "string")
      throw new Error(refusedWriteText(where, code));
    throw writeErrorOf(error, where, undefined, undefined, shell.refusedForLock);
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
  const shell = packageTransport();
  const context = new OperationContext(shell, setting.model);
  try {
    const value = setting.id === "channel.name" || setting.id === "bus.name" ? text : valueOfText(setting, text);
    await writeHeldSetting(context, setting.id, setting.target, value);
  } catch (error) {
    throw writeErrorOf(error, where, undefined, undefined, shell.refusedForLock);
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
