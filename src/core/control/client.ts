// Application-facing live control: turn a plan into hardware writes, with a
// dry-run that returns exactly what would be sent so the UI can preview and
// confirm before touching the device. Transport lives in core/platform.ts
// (Rust vd commands); this module sequences and reports the writes.

import type { DeviceModel } from "../../models/types";
import { nameForUnit, type Plan } from "../plan";
import { refusedBeforeSending, vdGet, vdGetStr } from "../platform";
import {
  decodedRaw,
  EffectNotHeldError,
  RefusedReadingError,
  deviceRead,
  deviceReadHeldName,
  deviceReadRaw,
  deviceReadText,
  sameHeldName,
  type HeldNameValue,
} from "./device-read";
import { deviceSetting } from "./device-settings";
import { deviceWrite, deviceWriteName } from "./device-write";
import { decodeSetting, encodeSetting, isGeqSetting, type PackageSetting } from "./package-setting";
import { OUTPUT_EQ_RULES } from "@urx/device-control/catalog";
import { fxContextSlot, isEffectParameterSetting } from "./effect-setting";
import { FX_EFFECT_ARRAY_PARAM, FX_EFFECT_TYPE_PARAM } from "./fx-effect";
import { PARAMS } from "./params";
import type { ParamSpec } from "./params";
import {
  addrKey,
  cmdAddr,
  nameControl,
  planToCommands,
  planToNameWrites,
  SSMCS_INTERNAL_SETTINGS,
  ssmcsInternalReadRefusal,
  unverifiedGuessNote,
  heldAsAsked,
  nameSettingAt,
  recorderSetting,
} from "./translate";
import type { EmitOptions, NameWrite, VdCommand, WriteScope } from "./translate";
import { SETTLE_TIMEOUT_MS, writeSettle } from "./settle";
import type { PendingWrites } from "./settle";
import { clipSafeOffAwaits, onExcludedBy } from "../input-lock";

/** The device's clock state: whether it slaves to the USB host, and the rate it
 *  is running at right now. Read together as the pre-check a write needs. */
export interface ClockState {
  followUsb: boolean;
  sampleRate: number;
}

/**
 * Read the device's clock state. The caller must have connected first.
 *
 * Rejects rather than reporting a partial answer: both halves are needed to decide
 * whether a rate write can stick, and guessing either one is the failure this check
 * exists to prevent. The write path treats a rejection as fail-closed and stops. Both are
 * read through the control package, so a rate outside the unit's set, or a Follow USB that
 * is neither on nor off, rejects as well.
 */
export async function readClockState(model: string): Promise<ClockState> {
  const followUsb = await readFollowUsb(model);
  const setting = deviceSetting(model, "device.sample-rate");
  const sampleRate = Number(await deviceRead(setting, PARAMS.SAMPLE_RATE.id, 0, 0));
  return { followUsb, sampleRate };
}

/**
 * The microSD recorder's Track Count, in TRACKS. The parameter counts stereo pairs, so the
 * doubling here is the same one `readback` applies and the two cannot disagree about the
 * unit.
 *
 * Read on its own rather than folded into `readClockState`: only a model with a recorder
 * has the count. Rejects when the read fails, and the write that asked for it then stops
 * before anything is sent, as it does when `readClockState` rejects.
 */
export async function readTrackCount(model: Pick<DeviceModel, "id">): Promise<number> {
  // Through the control package, which reads it in tracks and refuses a raw outside them.
  return Number(await deviceRead(recorderSetting(model, "recorder.track-count"), PARAMS.SD_REC_TRACK_COUNT.id, 0, 0));
}

/** What the microSD recorder is doing while the unit keeps its own rate control out of reach:
 *  a playback (playing or paused), a recording (in standby, recording or paused), or null when it
 *  is stopped. */
export type SdRecorderHold = "playback" | "recording" | null;

/** The hold the control package's recorder state reads as. */
export function sdRecorderHold(state: string): SdRecorderHold {
  if (state === "stopped") return null;
  return state === "recording" || state === "record-standby" || state === "recording-paused" ? "recording" : "playback";
}

/**
 * What the microSD recorder holds, which is when the unit keeps its own rate control out of
 * reach. Only a model with a recorder has the state. Read through the control package, which
 * refuses a state outside the six the unit reports. Rejects when the read fails, and the write
 * that asked for it then stops before anything is sent.
 */
export async function readSdRecorderHold(model: Pick<DeviceModel, "id">): Promise<SdRecorderHold> {
  return sdRecorderHold(
    String(await deviceRead(recorderSetting(model, "recorder.state"), PARAMS.SD_PLAYBACK.id, 0, 0)),
  );
}

/**
 * Whether a microSD card is in the unit, read through the control package, which refuses a value that is no switch's.
 * Only a model with a card slot has it. Rejects when the read fails or the package refuses the value.
 */
export async function readCardPresent(model: Pick<DeviceModel, "id">): Promise<boolean> {
  return (await deviceRead(recorderSetting(model, "recorder.card-present"), PARAMS.SD_CARD.id, 0, 0)) === true;
}

/** Whether an announced raw value of the card's presence is one the control package reads, and which: null for one it
 *  refuses. */
export function cardPresentOfNotify(model: Pick<DeviceModel, "id">, raw: number): boolean | null {
  const value = decodeSetting(recorderSetting(model, "recorder.card-present"), raw);
  return typeof value === "boolean" ? value : null;
}

/** Read just the Follow USB policy, through the control package: a value that is neither
 *  on nor off rejects. Separate from readClockState because the badge read accompanies a
 *  full readback, which brings the rate back itself — reading it there as well would be a
 *  round-trip for a value the readback obtains. */
export async function readFollowUsb(model: string): Promise<boolean> {
  return (await deviceRead(deviceSetting(model, "device.follow-usb"), ...FOLLOW_USB_ADDR)) === true;
}

/**
 * What a write should do about the plan's rate, given what the device reports.
 *
 * - `proceed` — the device already runs the plan's rate; nothing to settle.
 * - `confirmReclock` — the rates differ and the device holds its own clock, so the
 *   plan's rate will stick. Worth stating (re-clocking interrupts audio) but it is
 *   a plain yes/no.
 * - `askChoice` — the rates differ and the device is slaved to its USB host, so
 *   writing the plan's rate would be undone a moment later. Neither answer can be
 *   inferred, so the operator picks.
 *
 * Pure, so the matrix is testable without a device or a dialog; the caller owns the
 * IO and the prompts.
 */
export type RateAction = "proceed" | "confirmReclock" | "askChoice";

export function rateAction(planRate: number, clock: ClockState): RateAction {
  if (clock.sampleRate === planRate) return "proceed";
  return clock.followUsb ? "askChoice" : "confirmReclock";
}

/**
 * Turn the device's Follow USB policy on or off. A single write, outside the plan (see
 * params.ts FOLLOW_USB). The caller must have connected first.
 *
 * Through the control package on every model: its write reads nothing first, so a recorder that is playing or
 * recording does not stop it, as it does not stop the unit.
 *
 * Recorded in the Follow USB hold as it goes out (`followUsbHold`): the sample rate's
 * write reads Follow USB first, and a read straight after this write answers the value it
 * replaced until the unit announces it.
 */
export async function setFollowUsb(model: string, on: boolean): Promise<void> {
  const setting = deviceSetting(model, "device.follow-usb");
  const [paramId, x, y] = FOLLOW_USB_ADDR;
  const raw = on ? 1 : 0;
  followUsbHold.sending(paramId, x, y, writeSettle.mark(), raw);
  return deviceWrite({ paramId, x, y, setting }, raw);
}

/** Follow USB's notify address. Exported because it is outside the plan, so a
 *  caller that wants device-side changes to it must register the address itself
 *  rather than getting it from the plan's writable set. */
export const FOLLOW_USB_ADDR: [number, number, number] = [PARAMS.FOLLOW_USB.id, 0, 0];

/** The unit's LCD selection as the control package reads and writes it. */
const lcdSetting = (model: DeviceModel): PackageSetting => deviceSetting(model.id, "panel.stereo-selection");

/** Read the unit's LCD selection (params.ts LCD_SELECTION) through the control package: the
 *  value the unit answered, which the package read as an element the LCD selects or as one it
 *  does not name (`decodeLcdElement` tells them apart). A value outside the selection's domain
 *  rejects. */
export async function readLcdSelection(model: DeviceModel): Promise<number> {
  return (await deviceReadRaw(lcdSetting(model), ...LCD_SELECTION_ADDR)).raw;
}

/** Move the unit's LCD selection to the element `raw` names (`encodeLcdElement`):
 *  a single write, outside the plan, through the control package. The caller must have
 *  connected first. */
export function writeLcdSelection(model: DeviceModel, raw: number): Promise<void> {
  const [paramId, x, y] = LCD_SELECTION_ADDR;
  return deviceWrite({ paramId, x, y, setting: lcdSetting(model) }, raw);
}

/**
 * The Follow USB hold: ahead of a write whose control-package check reads a value this app
 * wrote just before — the sample rate's, which reads Follow USB first — `before` waits until
 * the unit has announced that value, for at most `timeoutMs` counted from its send; `sending`
 * records such a write by its value and the settle mark taken immediately before it goes out.
 * A read straight after a write answers the value it replaced until the write's announcement
 * (settle.ts), so without the wait the package would find Follow USB still on and refuse the
 * rate. Follow USB is written outside every batch (`setFollowUsb`), so one hold serves the app
 * (`followUsbHold`); with no notify source up the wait runs its whole bound, after which a
 * read answers what the unit took.
 */
export class FollowUsbHold {
  private readonly sent = new Map<number, { mark: number; value: number; at: number }>();
  constructor(private readonly timeoutMs: number = SETTLE_TIMEOUT_MS) {}

  /** `timeoutMs` bounds this one wait in place of the hold's own (0 skips it). */
  async before(
    c: { readonly setting?: PackageSetting },
    signal?: AbortSignal,
    timeoutMs: number = this.timeoutMs,
  ): Promise<void> {
    if (c.setting?.id !== "device.sample-rate") return;
    const key = addrKey(...FOLLOW_USB_ADDR);
    const head = this.sent.get(key);
    if (!head) return;
    const left = timeoutMs - (Date.now() - head.at);
    if (left > 0) await writeSettle.announcement(key, head.mark, head.value, { timeoutMs: left, signal });
    // Announced, or past the bound: either way a read now answers what the unit took.
    this.sent.delete(key);
  }

  sending(paramId: number, x: number, y: number, mark: number, value: number): void {
    this.sent.set(addrKey(paramId, x, y), { mark, value, at: Date.now() });
  }
}

/** The one Follow USB hold every rate write passes, `sendCommands`' and Live sync's flush alike. */
export const followUsbHold = new FollowUsbHold();

/** The LCD selection's notify address, registered by the caller for the reason
 *  FOLLOW_USB_ADDR is. */
export const LCD_SELECTION_ADDR: [number, number, number] = [PARAMS.LCD_SELECTION.id, 0, 0];

/** The vd commands a plan currently implies — the confirm-before-send preview. */
export function dryRun(model: DeviceModel, plan: Plan): VdCommand[] {
  return planToCommands(model, plan);
}

export interface CommandDiff {
  command: VdCommand;
  /** The device's current encoded value, or null when it could not be read. */
  current: number | null;
}

export interface DiffResult {
  /** Commands whose plan value differs from the device. */
  diffs: CommandDiff[];
  /** Per-command read failures (e.g. timeout). A non-empty list means the
   *  comparison is incomplete and the caller must not write on it. */
  errors: string[];
  /** The same failures' own messages, in the same order, without the command name `errors`
   *  prefixes them with — a shell code at the head of each, which is what a caller that
   *  puts one in a localized frame resolves (`errorText`). */
  causes: string[];
  /** The commands behind those failures. `errors` carries a name and a message, which
   *  is what a report prints; a caller that has to decide something PER ADDRESS — the
   *  self-test, deciding whether a guessed mapping round-tripped — cannot get there
   *  from a string. */
  unread: VdCommand[];
  /** The lines of `errors` whose reading the setting at the address refused
   *  (`RefusedReadingError`): the unit answered, with a value that setting does not have. A
   *  caller that goes on to read the address again keeps these, since the next answer can be an
   *  ordinary one and would otherwise be the only record. */
  refused: string[];
  /** The commands behind `refused`, in the same order. */
  refusedCommands: VdCommand[];
}

/**
 * Compare the plan's intended writes against the device's current values, so the
 * UI can write only what differs (and preview the count). Reads each planned
 * command's live value and includes it when it differs. A read failure leaves
 * the device's value unknown, so the command is reported in `errors` and left
 * out of `diffs` — the caller aborts rather than writing a parameter whose
 * current value it never confirmed. The caller must have connected first
 * (platform.vdConnect).
 *
 * `stopOnError` returns at the first failure. A caller that aborts on any read
 * failure has nothing to gain from the rest of the sweep, and a link that times
 * out rather than fails fast makes those hundreds of doomed round-trips minutes
 * of waiting for an answer already decided.
 */
export interface DiffOptions {
  signal?: AbortSignal;
  /** Return at the first read failure (a caller that aborts on any failure has
   *  nothing to gain from the rest of the sweep). */
  stopOnError?: boolean;
  /** Write scope (see translate.ts). Diagnostics leave it at "all". */
  scope?: WriteScope;
  /** Include the addresses the device drives (translate.ts, EmitOptions). The
   *  self-test's restore is the only caller that sets it; every other one compares
   *  exactly the set it would write. */
  emit?: EmitOptions;
  /** Address keys (translate.addrKey) to leave out of the comparison entirely — not read,
   *  and never reported as differing. For addresses the caller knows the DEVICE is right
   *  about; a live flush's `ParamSpec.drives` set is the only caller so far. Distinct from
   *  `emit`, which decides what the plan emits at all: this drops addresses the plan does
   *  emit and that this one pass must not push back on. */
  exclude?: ReadonlySet<number>;
  /** Where the plan's value has two forms (`VdCommand.exact`), the one the read found the unit
   *  holding, kept CURRENT as this pass runs: an address read at the plan's value goes in, one read
   *  at any other value comes out (`ConvergeResult.held`).
   *
   *  A read that FAILS leaves the address as it was. Its last successful read still says
   *  where the device is, and a link that cannot answer now is not a device that moved. */
  held?: Map<number, number>;
}

/** A reading the setting at an address refuses (device-read.ts). */
export { RefusedReadingError };

/**
 * One read of a command's address, for a pass that compares the unit with what a plan sends or
 * keeps the unit's value to put back. A reading the setting at that address refuses (a raw the
 * control package reads as an invalid response, an SSMCS internal value outside its set) fails the
 * read with a `RefusedReadingError`, as it does on the way into the plan, so no difference, re-send
 * or restore is built from it. A setting the control package owns is read through it and answered
 * as the raw value it stands for, and a value the router writes itself and the package reads
 * (`VdCommand.readAs`) is checked by the package's rule.
 */
export async function readAddressOf(command: VdCommand): Promise<number> {
  // An SSMCS internal value is read as the unit's raw, so that one outside its set is refused with
  // the value the unit answered, which a read through the package words as an invalid response
  // alone; inside its set the raw is the value, as the package's codec has it.
  if (command.setting && !isSsmcsInternal(command.name)) {
    // A value another slot's value lays out (REV-X Reverb Time, by its Room Size) is the unit's raw from the read the
    // package checked it in: encoded in the plan's layout it is another stop where the layouts differ, or none, and the
    // unit's layout read again afterwards may have moved in between.
    if (command.setting.roomSize !== undefined)
      return (await deviceReadRaw(command.setting, command.paramId, command.x, command.y)).raw;
    return encodeSetting(command.setting, await deviceRead(command.setting, command.paramId, command.x, command.y));
  }
  // A value the router writes itself and the package reads (a MIX's colour): checked by the package's
  // rule at every instance, so a raw it reads as an invalid response is neither a match nor a difference.
  if (command.readAs) {
    const { setting, readsThrough } = command.readAs;
    if (readsThrough) return encodeSetting(setting, await deviceRead(setting, command.paramId, command.x, command.y));
    const raw = await vdGet(command.paramId, command.x, command.y);
    decodedRaw(setting, raw, command.paramId, command.x, command.y);
    return raw;
  }
  const value = await vdGet(command.paramId, command.x, command.y);
  const refusal = ssmcsInternalReadRefusal(command.name, value);
  if (refusal !== null) throw new RefusedReadingError(value, refusal);
  return value;
}

/** Whether `name` is one of the SSMCS internal settings. */
const isSsmcsInternal = (name: string): boolean => SSMCS_INTERNAL_SETTINGS.some((s) => s.name === name);

export async function diffPlan(model: DeviceModel, plan: Plan, opts: DiffOptions = {}): Promise<DiffResult> {
  const { signal, stopOnError = false, scope = "all", emit = {}, exclude, held } = opts;
  const diffs: CommandDiff[] = [];
  const errors: string[] = [];
  const causes: string[] = [];
  const unread: VdCommand[] = [];
  const refused: string[] = [];
  const refusedCommands: VdCommand[] = [];
  for (const command of planToCommands(model, plan, scope, emit)) {
    if (exclude?.has(cmdAddr(command))) continue;
    signal?.throwIfAborted();
    try {
      const current = await readAddressOf(command);
      if (!heldAsAsked(command, current)) {
        diffs.push({ command, current });
        held?.delete(cmdAddr(command));
      } else {
        if (command.exact !== undefined) held?.set(cmdAddr(command), current);
      }
    } catch (e) {
      // An effect parameter where the unit holds another effect: the plan's value is not there, so the command
      // goes out — after the selector the same write sends first.
      if (e instanceof EffectNotHeldError) {
        diffs.push({ command, current: null });
        held?.delete(cmdAddr(command));
        continue;
      }
      const cause = e instanceof Error ? e.message : String(e);
      const line = `${command.name}${unverifiedGuessNote(model, command.paramId, command.y)}: ${cause}`;
      errors.push(line);
      causes.push(cause);
      unread.push(command);
      if (e instanceof RefusedReadingError) {
        refused.push(line);
        refusedCommands.push(command);
      }
      if (stopOnError) break;
    }
  }
  return { diffs, errors, causes, unread, refused, refusedCommands };
}

/**
 * What became of one command, as far as the link can say.
 *
 * The three-way matters because the shell SENDS before it waits (the transport `vd.rs` runs on): the
 * request is already on the wire by the time anything can go wrong with the answer.
 *
 *  - "accepted": the broker answered 200. The write landed.
 *  - "refused":  the broker answered with a code that is not 200. It reached the broker and
 *                was declined, so nothing moved — the one failure that says so.
 *  - "unknown":  no answer came, or the link failed while waiting for one (a timeout, a
 *                device-lost push mid-write, a closed link). The write may have landed and
 *                its side effects with it.
 *  - "skipped":  the loop stopped before this command was tried, so the device never saw it.
 */
export type SendResult = "accepted" | "refused" | "unknown" | "skipped";

/** The codes the shell raises for an answer that DECLINED the write: the unit refusing the write,
 *  or refusing a read the write made first (`broker-rejected-read`), which stops it before it goes
 *  out. Everything else it can raise — and anything it raises tomorrow — leaves the write's fate
 *  unknown, so the test is a single opt-out rather than a list of the failures that are not these. */
const REFUSED_PREFIXES = ["broker-rejected:", "broker-rejected-read:"] as const;
const refusedByUnit = (error: string): boolean => REFUSED_PREFIXES.some((prefix) => error.startsWith(prefix));

export interface SendOutcome {
  command: VdCommand;
  ok: boolean;
  error?: string;
  /** True when the loop stopped before this command was tried, so the device
   *  never saw it. Distinct from ok:false, which did reach the device and fail. */
  skipped?: boolean;
  /** What became of it (see SendResult). `ok` and `skipped` are this field's two boolean
   *  faces and are written from it here, so no reader can be told two different things. */
  result: SendResult;
  /** True when it failed without leaving: the page or the shell refused it, or the transport did
   *  not send it (`refusedBeforeSending`). It cannot have moved the unit. */
  unsent?: boolean;
}

const outcomeOf = (command: VdCommand, result: SendResult, error?: string, unsent = false): SendOutcome => ({
  command,
  result,
  ok: result === "accepted",
  // Present only where it is true, which is what `skipped?: boolean` says and what every
  // reader of a whole outcome compares against.
  ...(result === "skipped" ? { skipped: true } : {}),
  ...(error === undefined ? {} : { error }),
  ...(unsent ? { unsent: true } : {}),
});

/**
 * The Clip Safe OFF hold (`clipSafeOffAwaits`): `before` waits, ahead of a write, until the unit
 * has announced the last A.Gain value sent to the same jack through this hold, for at most
 * `timeoutMs` counted from that A.Gain's send; `sending` records an A.Gain write by its value and
 * the settle mark taken immediately before it goes out. A sender that writes in one batch holds
 * one per batch; live sync holds one for the session, so an OFF in a later flush waits for an
 * A.Gain an earlier flush sent.
 */
export class ClipSafeHold {
  private readonly gains = new Map<number, { mark: number; value: number; at: number }>();
  constructor(private readonly timeoutMs: number = SETTLE_TIMEOUT_MS) {}

  async before(c: Pick<VdCommand, "name" | "x" | "y">, value: number, signal?: AbortSignal): Promise<void> {
    const awaits = clipSafeOffAwaits(c, value);
    const gain = awaits === null ? undefined : this.gains.get(awaits);
    if (awaits === null || gain === undefined) return;
    const left = this.timeoutMs - (Date.now() - gain.at);
    if (left > 0) await writeSettle.announcement(awaits, gain.mark, gain.value, { timeoutMs: left, signal });
  }

  sending(c: Pick<VdCommand, "name" | "paramId" | "x" | "y">, value: number, mark: number): void {
    if (c.name === "HA_GAIN") this.gains.set(addrKey(c.paramId, c.x, c.y), { mark, value, at: Date.now() });
  }
}

/** The settings whose write another setting's package write reads first: the Insert-FX selectors, the FX type and an
 *  FX array value (REV-X's Room Size, whose stops Reverb Time is read in), which an effect parameter's write reads; an
 *  output bus's EQ Type, which each of its Flex12GEQ writes reads; and a side's GEQ Limit and the bus's GEQ Link, which
 *  a band gain's write reads (the Link copies one side's Limit to the other). */
const HEADS = new Set([
  "channel.insert-fx.type",
  "bus.insert-fx.type",
  "bus.fx.type",
  "bus.fx.parameter",
  "bus.eq.type",
  "bus.geq.limit",
  "bus.geq.link",
]);

/** Where the package reads each output bus's EQ Type and a side's GEQ Limit for a Flex12GEQ write, and where the Link
 *  is. */
const GEQ_READS = OUTPUT_EQ_RULES["bus.geq.gain"].address;
const GEQ_LINK = OUTPUT_EQ_RULES["bus.geq.link"].address;

/** Whether the control package's write of Flex12GEQ setting `c` reads address `paramId`/`y` before it plans the
 *  value: its bus's EQ Type for each of them, and for a band gain its side's Limit and its bus's Link. */
function geqReadsFirst(c: VdCommand, paramId: number, y: number): boolean {
  const s = c.setting!;
  const bus = (s.target as { bus: keyof typeof GEQ_READS }).bus;
  const at = GEQ_READS[bus];
  if (!at) return false;
  if (paramId === at.eqType.paramId && y === at.eqType.y) return true;
  if (s.id !== "bus.geq.gain") return false;
  const link = GEQ_LINK[bus];
  return (paramId === at.limit && y === c.y) || (link !== undefined && paramId === link.paramId && y === link.y);
}

/** Whether the control package's write of effect parameter `c` reads address `paramId`/`y` before it plans the
 *  value: every holder's selector of its domain for an Insert-FX parameter (the holder's own must name the effect,
 *  and no other holder of the engine may have another layout), its bus's type for an FX parameter, and the Room Size
 *  REV-X Reverb Time is read in. */
function readsFirst(c: VdCommand, paramId: number, y: number): boolean {
  const s = c.setting!;
  if (isGeqSetting(s.id)) return geqReadsFirst(c, paramId, y);
  if (s.id === "channel.insert-fx.parameter") return paramId === PARAMS.INSERT_FX.id;
  if (s.id === "bus.insert-fx.parameter")
    return paramId === PARAMS.OUTPUT_INSERT_FX_STEREO.id || paramId === PARAMS.OUTPUT_INSERT_FX_MIX.id;
  const target = s.target as { bus: string; effect: string; parameter: string };
  const fx = target.bus === "fx-1" ? 0 : 1;
  if (paramId === FX_EFFECT_TYPE_PARAM[fx]) return y === 0;
  return (
    s.roomSize !== undefined &&
    paramId === FX_EFFECT_ARRAY_PARAM[fx] &&
    y === fxContextSlot(target.effect, target.parameter)
  );
}

/** Whether address `paramId`/`y` is the Signal Type of the pair that Insert-FX selector `c` belongs to. The Signal
 *  Type goes to the pair's first channel and the second is the next one (`channel.stereo-link` in translate.ts). */
function pairLandsUnder(c: VdCommand, paramId: number, y: number): boolean {
  return paramId === PARAMS.SIGNAL_TYPE.id && (c.y === y || c.y === y + 1);
}

/**
 * The prerequisite hold: `before` waits, ahead of an effect parameter's or a Flex12GEQ setting's write, until the unit
 * has announced each value that write's package check reads first and this hold saw sent — a selector, the FX type,
 * REV-X's Room Size; an output bus's EQ Type, a side's GEQ Limit, the bus's GEQ Link — for at most `timeoutMs` counted
 * from that value's send; `sending` records each such write by its value and the settle mark taken immediately before
 * it goes out. A read straight after a write answers the value it replaced until the write's announcement (settle.ts),
 * every one of these among them, so without the wait the package would find the replaced effect, EQ Type or Limit and
 * refuse the write.
 *
 * A MONO IN channel's Insert-FX selector is held the same way behind a Signal Type sent to its pair. The unit links or
 * unlinks the pair a beat after the write is acked, and as it does it clears both channels' Insert FX: a selector
 * written in between is taken, announced, and then cleared, so the effect parameters after it find no effect and the
 * package refuses them. The Signal Type's own announcement arrives as the pair lands, so the selector waits for it.
 * A sender that writes in one batch holds one per batch; Live sync holds one for the session.
 */
export class PrerequisiteHold {
  private readonly sent = new Map<number, { paramId: number; y: number; mark: number; value: number; at: number }>();
  constructor(private readonly timeoutMs: number = SETTLE_TIMEOUT_MS) {}

  async before(c: VdCommand, signal?: AbortSignal): Promise<void> {
    if (!c.setting) return;
    const selector = c.setting.id === "channel.insert-fx.type";
    if (!selector && !(isEffectParameterSetting(c.setting.id) || isGeqSetting(c.setting.id))) return;
    for (const [key, head] of this.sent) {
      if (selector ? !pairLandsUnder(c, head.paramId, head.y) : !readsFirst(c, head.paramId, head.y)) continue;
      const left = this.timeoutMs - (Date.now() - head.at);
      if (left > 0) await writeSettle.announcement(key, head.mark, head.value, { timeoutMs: left, signal });
      // Announced, or past the bound: either way a read now answers what the unit took.
      this.sent.delete(key);
    }
  }

  sending(c: VdCommand, mark: number, value: number = c.vdValue): void {
    if (c.setting && (HEADS.has(c.setting.id) || c.setting.id === "channel.stereo-link"))
      this.sent.set(cmdAddr(c), { paramId: c.paramId, y: c.y, mark, value, at: Date.now() });
  }
}

/**
 * Send commands to the connected device, in order, stopping at the first
 * failure. Order matters — a type selector precedes the parameter array it
 * binds (FX type before its array, insert-FX selector before the engine
 * arrays), so continuing past a failed selector would write slot values that
 * the device interprets under the wrong type. The commands after the failure
 * are reported as `skipped` rather than dropped, so the caller can say what the
 * device did and did not see. The caller must have connected first
 * (platform.vdConnect).
 */
export async function sendCommands(
  commands: VdCommand[],
  signal?: AbortSignal,
  /** Told about each send that RESOLVED, accepted or not, before this call returns — the one
   *  a stop interrupted included, unless the page or the shell refused it before sending
   *  (`refusedBeforeSending`). The returned array is not a substitute: an abort THROWS, so
   *  every outcome collected so far is lost and a caller that only reads the return value
   *  cannot know which commands the unit actually took. A caller acting on one send in
   *  particular — the sample rate, whose arrival is what makes the recorder's Track Count
   *  worth re-reading — has to be told here, and so does one deciding what a write it cannot
   *  vouch for leaves standing. The commands after the stop are not reported here: nothing
   *  was sent for them. */
  onSent?: (outcome: SendOutcome) => void,
  /** Told about each command immediately before it goes on the wire — the moment its
   *  announcement can start to arrive, which can be ahead of its ack. */
  onSending?: (command: VdCommand) => void,
  /** The bound on the wait a Clip Safe OFF takes behind an A.Gain write sent earlier in
   *  this call (`ClipSafeHold`); 0 skips it. */
  settleMs: number = SETTLE_TIMEOUT_MS,
): Promise<SendOutcome[]> {
  const outcomes: SendOutcome[] = [];
  const hold = new ClipSafeHold(settleMs);
  const effects = new PrerequisiteHold(settleMs);
  // Per group, the names of its members sent so far, for a member's `resend`.
  const sentIn = new Map<string, Set<string>>();
  for (const command of commands) {
    signal?.throwIfAborted();
    await hold.before(command, command.vdValue, signal);
    await effects.before(command, signal);
    await followUsbHold.before(command, signal, settleMs);
    // Again after the wait, with nothing awaited between here and the send: a stop that came
    // during it (a Console Lock, which also holds every write) stops the loop rather than
    // failing the send it held.
    signal?.throwIfAborted();
    const mark = writeSettle.mark();
    hold.sending(command, command.vdValue, mark);
    effects.sending(command, mark);
    onSending?.(command);
    let outcome: SendOutcome;
    try {
      const lead = resendLead(command, sentIn);
      if (lead !== undefined) await deviceWrite(command, lead);
      await deviceWrite(command, command.vdValue);
      outcome = outcomeOf(command, "accepted");
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const unsent = refusedBeforeSending(e);
      outcome = outcomeOf(command, refusedByUnit(error) ? "refused" : "unknown", error, unsent);
      // A stop — a Console Lock, a loss of the connection's notifications, which abort the signal
      // before the refusal reaches here — ends the loop rather than failing the send. A send that
      // never left — the page or the shell refused it, or the transport did not send it — is not
      // told; any other is told first, since it may have reached the unit.
      if (signal?.aborted) {
        if (!unsent) onSent?.(outcome);
        signal.throwIfAborted();
      }
    }
    outcomes.push(outcome);
    onSent?.(outcome);
    if (!outcome.ok) break;
    noteGroupSent(sentIn, command);
  }
  // Everything past the stop was never attempted.
  for (const command of commands.slice(outcomes.length)) outcomes.push(outcomeOf(command, "skipped"));
  return outcomes;
}

/** Record that `c` went out, under its group, for the members after it whose `resend` names it. */
export function noteGroupSent(sentIn: Map<string, Set<string>>, c: VdCommand): void {
  if (c.group === undefined) return;
  let names = sentIn.get(c.group);
  if (!names) sentIn.set(c.group, (names = new Set()));
  names.add(c.name);
}

/** Whether a member of `c`'s group that its `resend` names went out ahead of it in this send. */
export function resendDue(c: VdCommand, sentIn: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  if (!c.resend || c.group === undefined) return false;
  const names = sentIn.get(c.group);
  return names !== undefined && c.resend.after.some((n) => names.has(n));
}

/** The raw written to `c`'s address just before its own value, where its `resend` is due and carries one. */
export function resendLead(c: VdCommand, sentIn: ReadonlyMap<string, ReadonlySet<string>>): number | undefined {
  return resendDue(c, sentIn) ? c.resend?.lead : undefined;
}

/** A command the device saw and did not accept, as opposed to one the loop never tried.
 *  Both are ok:false, so every reader of an outcome list needs the distinction. */
export const reachedAndFailed = (o: SendOutcome): boolean => !o.ok && !o.skipped;

// Params whose write makes the device move OTHER values (ParamSpec.sideEffect). Which ones is
// not enumerated for a converge head — settling them by re-reading is what this loop is for —
// so once one of these LANDS the loop can vouch for no address it is not about to re-read.
const SIDE_EFFECT_PARAMS = new Set<string>(
  Object.entries(PARAMS as Record<string, ParamSpec>)
    .filter(([, spec]) => spec.sideEffect !== undefined)
    .map(([name]) => name),
);

export interface NameOutcome {
  write: NameWrite;
  ok: boolean;
  error?: string;
  /** As on SendOutcome: it failed without leaving, so it cannot have moved the unit. */
  unsent?: boolean;
}

/**
 * The CH SETTING name writes whose value differs from the device — the string
 * analogue of diffPlan, so a name-only edit is counted and a matching name is
 * not re-sent. A read failure is reported and the write left out, matching
 * diffPlan: the caller aborts rather than writing over a name it could not read.
 */
export async function diffNames(
  model: DeviceModel,
  plan: Plan,
  /** Stops the reads between two names, as the numeric diff's does. */
  signal?: AbortSignal,
): Promise<{ writes: NameWrite[]; errors: string[] }> {
  const writes: NameWrite[] = [];
  const errors: string[] = [];
  for (const write of planToNameWrites(model, plan)) {
    signal?.throwIfAborted();
    try {
      const current = (await readName(model, write)).trimEnd();
      if (current !== write.value) writes.push(write);
    } catch (e) {
      errors.push(`name ${write.param}:${write.y}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // A stop that came during the last read stops here too, before the caller acts on the diff.
  signal?.throwIfAborted();
  return { writes, errors };
}

/** A name as the unit held it at one of its addresses: the string exactly, or the preset the unit
 *  names a channel with. */
export interface HeldName {
  readonly node: string;
  readonly y: number;
  readonly held: HeldNameValue;
}

/**
 * Every node name the unit holds, read at each of its own addresses — a bus's name has two, and a
 * plan's read takes only the first — as the unit holds it: what a restore compares with. A read that
 * fails is named in `errors` and its address left out.
 */
export async function readHeldNames(
  model: DeviceModel,
  signal?: AbortSignal,
): Promise<{ held: HeldName[]; errors: string[] }> {
  const held: HeldName[] = [];
  const errors: string[] = [];
  for (const node of model.nodes) {
    const nc = nameControl(model, node.id);
    if (!nc) continue;
    for (const y of nc.instances) {
      signal?.throwIfAborted();
      try {
        const at = nameSettingAt(model, node.id, y);
        const name = at ? await deviceReadHeldName(at.read, nc.param, y) : await vdGetStr(nc.param, 0, y);
        held.push({ node: node.id, y, held: name });
      } catch (e) {
        errors.push(`name ${nc.param}:${y}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  signal?.throwIfAborted();
  return { held, errors };
}

/** A name a restore cannot put back: the write that would come nearest, and the name the unit held. */
export interface UnwritableName {
  readonly write: NameWrite;
  /** The name as the unit held it: its text, or the preset it named a channel with. */
  readonly held: HeldNameValue;
}

/**
 * The node names a restore puts back: each name the unit held at an address (`held`, as
 * `readHeldNames` read them — blank ones and a channel named with a preset included), compared
 * exactly with what the unit holds there now: the same text, or the same preset. The unit keeps a name as it was written, trailing
 * blanks and all, so one that differs is written back where this app sends that same string, and
 * is `unwritable` otherwise: a preset, a control character the package refuses, a name longer than
 * the unit's eight characters or ending in a blank, none of which this app sends as it was.
 */
export async function diffHeldNames(
  model: DeviceModel,
  held: readonly HeldName[],
  /** Stops the reads between two names, as the numeric diff's does. */
  signal?: AbortSignal,
): Promise<{ writes: NameWrite[]; errors: string[]; unwritable: UnwritableName[] }> {
  const writes: NameWrite[] = [];
  const errors: string[] = [];
  const unwritable: UnwritableName[] = [];
  for (const { node, y, held: was } of held) {
    const nc = nameControl(model, node);
    if (!nc) continue;
    signal?.throwIfAborted();
    const at = nameSettingAt(model, node, y);
    const setting = at?.write;
    const text = typeof was === "string" ? was : "";
    // Every name is sent without the control characters the package refuses (`planToNameWrites`).
    const value = nameForUnit(text);
    const write: NameWrite = { param: nc.param, y, value, node, ...(setting ? { setting } : {}) };
    try {
      const current = at ? await deviceReadHeldName(at.read, nc.param, y) : await vdGetStr(nc.param, 0, y);
      if (sameHeldName(current, was)) continue;
      // A preset is no string this app writes, and another preset is not the one that was there.
      if (typeof was === "string" && value === was) writes.push(write);
      else unwritable.push({ write, held: was });
    } catch (e) {
      errors.push(`name ${nc.param}:${y}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  signal?.throwIfAborted();
  return { writes, errors, unwritable };
}

/** The name `write` is compared with: through the control package where the package reads that name
 *  address (`nameSettingAt`; a MIX's first address as well, whose write is the router's own), and the
 *  preset as the preset it names; any other as the string the unit holds. */
const readName = (model: DeviceModel, write: NameWrite): Promise<string> => {
  const setting = write.setting ?? (write.node ? nameSettingAt(model, write.node, write.y)?.read : undefined);
  return setting ? deviceReadText(setting, write.param, write.y) : vdGetStr(write.param, 0, write.y);
};

/**
 * Send CH SETTING name writes (string params, via the string IPC). Separate from
 * sendCommands because names are strings outside the numeric VdCommand path;
 * idempotent, so no converge loop is needed. The caller must have connected.
 * `signal` stops it between two names, and a write a stop held (a Console Lock, a loss of
 * the connection's notifications) throws the stop rather than failing; `onSent` is told
 * each name's outcome as it resolves, which a stop's throw would otherwise take with it — the
 * name a stop interrupted included, unless it was refused before sending (`refusedBeforeSending`).
 */
export async function sendNames(
  writes: NameWrite[],
  signal?: AbortSignal,
  onSent?: (outcome: NameOutcome) => void,
): Promise<NameOutcome[]> {
  const outcomes: NameOutcome[] = [];
  for (const write of writes) {
    signal?.throwIfAborted();
    let outcome: NameOutcome;
    try {
      await deviceWriteName(write, write.value);
      outcome = { write, ok: true };
    } catch (e) {
      const unsent = refusedBeforeSending(e);
      outcome = { write, ok: false, error: e instanceof Error ? e.message : String(e), ...(unsent ? { unsent } : {}) };
      // As in sendCommands: a name that never left is not told on a stop, and any other is.
      if (signal?.aborted) {
        if (!unsent) onSent?.(outcome);
        signal.throwIfAborted();
      }
    }
    outcomes.push(outcome);
    onSent?.(outcome);
  }
  return outcomes;
}

/**
 * Send the catalogued string writes — the SSMCS Sweet Spot preset — ahead of a converge, and
 * hand back what the converge's first read has to wait for. The unit rewrites the strip a
 * preset drives after the write returns, so a strip value written before the preset is
 * replaced by the preset's, and a read taken before that rewrite lands reports the strip as
 * already matching. `rest` is the node names, which drive nothing and go after the converge.
 * Stops at the first preset the unit refuses, as a numeric write does, and ahead of the next
 * preset once `signal` is aborted (`canceled`); `notSent` is the presets not sent.
 */
export async function sendPresetsFirst(
  writes: readonly NameWrite[],
  signal?: AbortSignal,
): Promise<{
  outcomes: NameOutcome[];
  notSent: NameWrite[];
  canceled: boolean;
  rest: NameWrite[];
  pending: PendingWrites;
}> {
  const boundaryMarks = new Map<number, number>();
  const outcomes: NameOutcome[] = [];
  const heads = writes.filter((w) => w.name !== undefined);
  let canceled = false;
  for (const write of heads) {
    if (outcomes.some((o) => !o.ok)) break;
    if (signal?.aborted) {
      canceled = true;
      break;
    }
    // Before the write: only a notify after it can be this write's announcement.
    const mark = writeSettle.mark();
    try {
      await deviceWriteName(write, write.value);
      outcomes.push({ write, ok: true });
      boundaryMarks.set(addrKey(write.param, 0, write.y), mark);
    } catch (e) {
      outcomes.push({ write, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    outcomes,
    notSent: heads.slice(outcomes.length),
    canceled,
    rest: writes.filter((w) => w.name === undefined),
    pending: { written: new Map(), mustSettle: new Set(boundaryMarks.keys()), boundaryMarks, mustAnnounce: new Set() },
  };
}

/**
 * Write the Sweet Spot presets that still differ, then converge again behind them. Run after a
 * converge rather than ahead of it: a Signal Type change inside that converge puts each member's
 * own values back when it lands, the preset among them, so a preset written ahead of it is lost.
 * The second converge is what puts back the strip the preset rebuilt; it reads the unit only once
 * that rebuild has landed. `result` is null when no preset differed, and when one was refused:
 * the write stops there, as on any refused write, leaving `notSent` unsent and naming in
 * `unconfirmed` the nodes whose preset was accepted and whose rebuilt strip was not read back. A
 * cancel once a preset has gone out — between two presets, or inside the converge behind them —
 * stops the same way (`canceled`) rather than throwing, so the caller still learns what went out.
 */
export async function sendPresetsAndReconverge(
  model: DeviceModel,
  plan: Plan,
  opts: ConvergeOptions = {},
): Promise<{
  presets: NameOutcome[];
  notSent: NameWrite[];
  unconfirmed: string[];
  canceled: boolean;
  readErrors: string[];
  result: ConvergeResult | null;
}> {
  const names = await diffNames(model, plan, opts.signal);
  if (names.errors.length)
    return { presets: [], notSent: [], unconfirmed: [], canceled: false, readErrors: names.errors, result: null };
  opts.signal?.throwIfAborted();
  const sent = await sendPresetsFirst(names.writes, opts.signal);
  const accepted = (): string[] => sent.outcomes.filter((o) => o.ok).map((o) => o.write.node);
  if (sent.canceled || sent.outcomes.some((o) => !o.ok)) {
    return {
      presets: sent.outcomes,
      notSent: sent.notSent,
      unconfirmed: accepted(),
      canceled: sent.canceled,
      readErrors: [],
      result: null,
    };
  }
  if (!sent.pending.mustSettle.size)
    return { presets: sent.outcomes, notSent: [], unconfirmed: [], canceled: false, readErrors: [], result: null };
  try {
    const result = await sendConverging(model, plan, { ...opts, initialDiffs: undefined, pending: sent.pending });
    return { presets: sent.outcomes, notSent: [], unconfirmed: [], canceled: false, readErrors: [], result };
  } catch (e) {
    // A cancel inside the converge behind the presets: every accepted preset rebuilt a strip
    // that the converge did not finish reading back.
    if (!opts.signal?.aborted) throw e;
    return {
      presets: sent.outcomes,
      notSent: [],
      unconfirmed: accepted(),
      canceled: true,
      readErrors: [],
      result: null,
    };
  }
}

/**
 * One converge round, for a caller that has to explain a residual afterwards.
 * The residual alone cannot: it says a parameter differs at the end, not whether
 * it was ever in the diff, whether the later rounds re-sent it, or what the device
 * answered each time. Kept only when `trace` is set (the diagnostics), since a
 * live write would otherwise retain every command it ever sent.
 */
export interface ConvergeRound {
  /** Commands sent this round, in the order they went out. */
  sent: VdCommand[];
  /** Milliseconds from this round's first send to the end of its re-read. */
  elapsedMs: number;
  /** What the re-read found still differing, or null when the round stopped on a
   *  send failure and no re-read was made. */
  reread: CommandDiff[] | null;
}

export interface ConvergeResult {
  /** Every command sent across all rounds. */
  outcomes: SendOutcome[];
  /** Send rounds performed (1 = converged on the first write). */
  rounds: number;
  /** Per-round record, one entry per round — empty unless `trace` was requested. */
  trace: ConvergeRound[];
  /** Diffs still remaining after the last round — empty means the device matches. */
  residual: CommandDiff[];
  /** Read failures from a re-diff between rounds. Non-empty means the loop
   *  stopped early because the device's state could no longer be confirmed, so
   *  `residual` is what was known at that point rather than a settled answer. */
  readErrors: string[];
  /** Their own messages, in the same order (see DiffResult.causes). */
  readCauses: string[];
  /** The commands behind them (see DiffResult.unread), so a caller can decide per
   *  address rather than per message. */
  unread: VdCommand[];
  /** Where the plan's value has two forms (`VdCommand.exact`), the one this loop's most recent
   *  successful read of each address found the unit holding, minus every address a write has
   *  LANDED on since (`DiffOptions.held`). */
  held: Map<number, number>;
}

/**
 * What a converge round must actually send: everything that differs, plus every
 * member of a `group` any of them belongs to, in emit order.
 *
 * A round that re-sends only what differs is right for independent parameters and
 * wrong for a reset chain. The EQ 1-knob is one: writing ON discards
 * the type, writing the type discards the level. Re-sending ON alone therefore
 * un-sets the type that already matched, the next round re-sends the type and
 * un-sets the level, and the loop alternates until it runs out of rounds — leaving
 * the parameter it never got to as a residual the device did accept every time it
 * was written. Sending the group whole lands all three in one round.
 *
 * The plan is re-translated only when a group is actually involved, which no write
 * without an EQ 1-knob difference ever is.
 */
function roundCommands(
  model: DeviceModel,
  plan: Plan,
  scope: WriteScope,
  emit: EmitOptions,
  diffs: CommandDiff[],
  exclude?: ReadonlySet<number>,
): VdCommand[] {
  const groups = new Set<string>();
  for (const d of diffs) if (d.command.group) groups.add(d.command.group);
  if (!groups.size) return diffs.map((d) => d.command).filter((c) => !exclude?.has(cmdAddr(c)));
  const addrs = new Set(diffs.map((d) => cmdAddr(d.command)));
  // The exclusion has to be applied here too, not only to the read: group expansion pulls
  // in every member of a group any differing command belongs to, and a member the caller
  // excluded would ride back in on a sibling's difference without ever having been diffed.
  return planToCommands(model, plan, scope, emit).filter(
    (c) => !exclude?.has(cmdAddr(c)) && (addrs.has(cmdAddr(c)) || (c.group !== undefined && groups.has(c.group))),
  );
}

/**
 * `sending` without a +48V / HI-Z ON the unit would receive while holding the other switch on
 * (input-lock.ts `onExcludedBy`), judged in send order. What the unit holds is what this
 * round's read found — the diff where the unit differed from the plan, the plan's own value
 * where it did not — moved by every command this round sends ahead of the one asked about, so
 * a round that turns the other switch off first still sends the ON behind it. A command left
 * out is still a difference, so the round's re-read reports it in the residual.
 */
function withoutExcludedOns(
  model: DeviceModel,
  plan: Plan,
  scope: WriteScope,
  emit: EmitOptions,
  sending: VdCommand[],
  diffs: CommandDiff[],
): VdCommand[] {
  if (!sending.some((c) => onExcludedBy(c, c.vdValue) !== null)) return sending;
  const unit = new Map(planToCommands(model, plan, scope, emit).map((c) => [cmdAddr(c), c.vdValue] as const));
  for (const d of diffs) if (d.current !== null) unit.set(cmdAddr(d.command), d.current);
  return sending.filter((c) => {
    const other = onExcludedBy(c, c.vdValue);
    if (other !== null && unit.get(other)) return false;
    unit.set(cmdAddr(c), c.vdValue);
    return true;
  });
}

export interface ConvergeOptions {
  /** A diff already in hand (the write path's confirmed set); absent = seed one. Still
   *  the Write button's route in — it diffs the device to build its confirm prompt and
   *  hands the confirmed set straight over (main.ts), which is what makes round 1 send
   *  exactly what the operator agreed to. Live sync is the caller that does NOT: its
   *  flush has already sent the diff itself, so a seeded round would send it twice. */
  initialDiffs?: CommandDiff[];
  /** Told about each send as it lands, ahead of this call returning. See sendCommands:
   *  an abort throws out of the loop and takes the collected outcomes with it, so a
   *  caller that must act on one command having reached the unit cannot wait for them. */
  onSent?: (outcome: SendOutcome) => void;
  /** Told about each send immediately before it goes on the wire (see sendCommands). */
  onSending?: (command: VdCommand) => void;
  /** What the caller wrote immediately before calling, when it is leaving the
   *  diff to be seeded. The seed read is otherwise issued inside those writes'
   *  own staleness window (see architecture.md, "A write is not readable when it
   *  is acked") and reports differences that are not there while missing the
   *  resets this loop exists to settle. Held only until the unit has spoken for
   *  them — not the bounded fallback — so this costs a converging flush the
   *  window it was already inside, not a flat 300 ms.
   *  Callers that hand over `initialDiffs` never seed and never need it. */
  pending?: PendingWrites;
  /** Rounds the loop takes while nothing it sends rewrites other values. A round that sent a
   *  sideEffect head is followed by another round past this budget, up to twice it: the head's
   *  rewrite lands after the writes that followed it in the same round, and whatever it moved
   *  is only put back by a round of its own. */
  maxRounds?: number;
  settleMs?: number;
  signal?: AbortSignal;
  /** Write scope (see translate.ts). Diagnostics leave it at "all". */
  scope?: WriteScope;
  /** Include the addresses the device drives (translate.ts, EmitOptions). Applies to
   *  the round sends AND the re-reads, so the residual speaks for the set being
   *  written — the self-test restore is the only caller that sets it. */
  emit?: EmitOptions;
  /** Addresses this convergence must leave to the device (see DiffOptions.exclude). Applies
   *  to the seed read, every re-read and every round send, so an excluded address is never
   *  read, never counted as residual, and never pulled in by a group it belongs to. A caller
   *  may add to it while the loop runs, and each read and each round's send asks it again. */
  exclude?: ReadonlySet<number>;
  /** Keep a per-round record (see ConvergeRound). Diagnostics only. */
  trace?: boolean;
  /**
   * Abandon a sweep at its first read failure instead of finishing it.
   *
   * Defaults to ON, because this loop's own exit condition is abort-on-first-read-
   * error: once one read has failed the collected errors end the loop and tear the
   * session down, so the several hundred remaining round trips are issued to be
   * thrown away. On a degraded link short of the Rust stall limit, that is exactly
   * the slow path — which is the case `DiffOptions.stopOnError` was added for, in
   * those words.
   *
   * The self-test turns it OFF deliberately: its verdict is per-address, so a sweep
   * that stopped early would report every address after the failure as untested
   * rather than as tested and passing (`SelfTestMismatch` states that contract).
   */
  stopOnError?: boolean;
}

/**
 * Write the plan to the device until it converges: send the diff, re-read, and
 * re-send whatever still differs, up to maxRounds — more after a round that sent a
 * sideEffect head, since that head's rewrite is what the next round exists to settle and a
 * chain of them can outrun a fixed budget. A single write is not always
 * enough — setting some params makes the device reset dependents as a side
 * effect (e.g., changing COMP/EQ type resets the channel-strip section toggles),
 * so a value written in the same batch is clobbered and only sticks once the
 * reset has settled and it is re-sent. What a round sends is `roundCommands`, not
 * the diff itself. The caller must have connected first; it may pass the diff it
 * already computed (for the confirm prompt) to skip the first re-read. Stops early
 * when nothing differs.
 *
 * Retrying is only sound while the link is healthy. A round that failed to send,
 * or a re-diff that could not read the device, ends the loop instead of starting
 * another round — re-sending the whole plan over a link that just failed would
 * re-trigger the side-effect resets this loop exists to settle.
 */
export async function sendConverging(
  model: DeviceModel,
  plan: Plan,
  opts: ConvergeOptions = {},
): Promise<ConvergeResult> {
  const {
    initialDiffs,
    onSent,
    onSending,
    pending,
    maxRounds = 3,
    // One source with settle.ts: this site's blind window and the notify wait's bounded
    // fallback are the same number, and a test that clears one by advancing the
    // other is only right while they agree.
    settleMs = SETTLE_TIMEOUT_MS,
    signal,
    scope = "all",
    emit = {},
    trace: wantTrace = false,
    stopOnError = true,
    exclude,
  } = opts;
  const outcomes: SendOutcome[] = [];
  const readErrors: string[] = [];
  const readCauses: string[] = [];
  const unread: VdCommand[] = [];
  const trace: ConvergeRound[] = [];
  const held = new Map<number, number>();
  let residual = initialDiffs;
  if (!residual) {
    // The whole write set holds this wait, not a subset: the seed read asks the
    // unit about every address in the scope, so any one of them still inside its
    // window would be reported as a difference the plan does not have.
    // Bounded by this function's own `settleMs`, so the one constant governs both
    // waits here and a test that switches the loop's settle off switches this off
    // with it. In production it is the notify that ends it, not the bound.
    if (pending)
      await writeSettle.settle(pending.written, {
        mustSettle: new Set([...pending.written.keys(), ...(pending.boundaryMarks?.keys() ?? [])]),
        boundaryMarks: pending.boundaryMarks,
        timeoutMs: settleMs,
        signal,
      });
    const seed = await diffPlan(model, plan, { signal, scope, emit, stopOnError, exclude, held });
    readErrors.push(...seed.errors);
    readCauses.push(...seed.causes);
    unread.push(...seed.unread);
    residual = seed.diffs;
  }
  let rounds = 0;
  let sentHead = false;
  while (residual.length > 0 && (rounds < maxRounds || (sentHead && rounds < maxRounds * 2)) && !readErrors.length) {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const sending = withoutExcludedOns(
      model,
      plan,
      scope,
      emit,
      roundCommands(model, plan, scope, emit, residual, exclude),
      residual,
    );
    const sent = await sendCommands(
      sending,
      signal,
      (o) => {
        const addr = cmdAddr(o.command);
        // Invalidated as each write RESOLVES, not when the round is planned: a command the
        // device declined moved nothing, and neither did one a cancel stopped before it went
        // out, so what an earlier read established about every other address still holds. An
        // explicit refusal is the only failure that says that — everything else leaves the write
        // on the wire with its fate unknown, so it invalidates exactly as an acceptance does. A
        // side-effect head resets addresses the catalogue does not enumerate, so it takes every
        // address out rather than its own.
        if (o.result === "refused" || o.unsent) return void onSent?.(o);
        if (SIDE_EFFECT_PARAMS.has(o.command.name)) held.clear();
        else held.delete(addr);
        onSent?.(o);
      },
      onSending,
      settleMs,
    );
    outcomes.push(...sent);
    rounds++;
    sentHead = sending.some((c) => SIDE_EFFECT_PARAMS.has(c.name));
    const record = (reread: CommandDiff[] | null): void => {
      if (wantTrace) trace.push({ sent: sending, elapsedMs: Date.now() - startedAt, reread });
    };
    if (sent.some(reachedAndFailed)) {
      // No re-read follows, so nothing that LANDED this round is known to be held — including the
      // group members `roundCommands` pulled in that were never in the diff to begin with.
      // Each write that resolved above has already taken its own address out of `held`. What an
      // earlier round read and no write in this one moved stays.
      record(null);
      break;
    }
    // A side-effect reset (e.g. from a COMP/EQ-type change) lands asynchronously,
    // a beat after the write returns. Let it settle before re-reading, so the
    // residual is the true post-reset state and the next round's re-send is not
    // racing a reset still in flight. (settleMs = 0 in tests, where the mock has
    // no async reset.)
    //
    // Blind, and not the notify wait a refetch takes: what this round SENDS is
    // `roundCommands`, which pulls in every member of a group any differing command
    // belongs to, and those members were never read. A wait that ended at the read
    // diff's own notifies would return while the rest of the group was still inside
    // its own window.
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
    const next = await diffPlan(model, plan, { signal, scope, emit, stopOnError, exclude, held });
    readErrors.push(...next.errors);
    readCauses.push(...next.causes);
    unread.push(...next.unread);
    residual = next.diffs;
    record(residual);
  }
  return { outcomes, rounds, trace, residual, readErrors, readCauses, unread, held };
}

/**
 * Render a write's failures as human-readable Markdown the user can save, so the
 * per-command reasons (otherwise console-only) are visible off the status bar.
 * `failed` is the failed send/name outcomes (normalized to name + error);
 * `residual` is the diff that never converged (the device still differs);
 * `reads` are parameters whose current value could not be read. A read failure
 * is its own category — when it aborts the write, nothing was written at all, so
 * it must not be counted among the write failures. Pure.
 */
export function formatWriteReport(
  model: string,
  failed: Array<{ name: string; error?: string }>,
  residual: CommandDiff[],
  reads: string[] = [],
  /** `wrote`: something reached the device before the reads failed, so they are a read-back
   *  that could not confirm it rather than the read the write stopped on. `unconfirmed`: nodes
   *  whose Sweet Spot preset was accepted and whose rebuilt strip was not read back. */
  after: { wrote?: boolean; unconfirmed?: string[] } = {},
): string {
  const unconfirmed = after.unconfirmed ?? [];
  const lines: string[] = [];
  lines.push(`# URX write report — ${model}`);
  lines.push("");
  if (reads.length && !failed.length && !residual.length && !after.wrote) {
    lines.push(`- Read failures: ${reads.length}. The write was canceled — nothing was written.`);
  } else if (reads.length && !failed.length && !residual.length) {
    lines.push(`- Written, then read failures: ${reads.length}. The device's final state could not be confirmed.`);
  } else {
    lines.push(
      `- Write failures: ${failed.length}; parameters that did not converge: ${residual.length}` +
        (reads.length ? `; read failures: ${reads.length}` : "") +
        (unconfirmed.length ? `; strips not confirmed: ${unconfirmed.length}` : ""),
    );
  }
  if (reads.length) {
    lines.push("");
    lines.push("## Read failures");
    for (const e of reads) lines.push(`- ${e}`);
  }
  if (failed.length) {
    lines.push("");
    lines.push("## Write failures");
    // `||`, not `??`: an outcome with no error and one carrying an empty message are
    // both "it failed and said nothing", and the second must not print a bare dash.
    for (const f of failed) lines.push(`- ${f.name} — ${f.error || "unknown error"}`);
  }
  if (residual.length) {
    lines.push("");
    lines.push("## Did not converge (device value still differs)");
    for (const d of residual) {
      const c = d.command;
      lines.push(
        `- ${c.name} @ ${c.paramId}:${c.x}:${c.y} — wrote ${c.vdValue}, device has ${d.current ?? "unreadable"}`,
      );
    }
  }
  if (unconfirmed.length) {
    lines.push("");
    lines.push("## Not confirmed (a Sweet Spot preset rebuilt the strip, and the write stopped before reading it)");
    for (const node of unconfirmed) lines.push(`- ${node}`);
  }
  lines.push("");
  return lines.join("\n");
}

// One numeric parameter compared against the device: the full, auditable form of
// a CommandDiff, kept whether or not it matched.
export interface CompareEntry {
  command: VdCommand;
  /** The device's current encoded value. */
  device: number;
  match: boolean;
}

// One CH SETTING name compared against the device.
export interface NameCompareEntry {
  write: NameWrite;
  /** The device's current name (trailing padding trimmed). */
  device: string;
  match: boolean;
}

/**
 * Read every parameter in `commands` (a plan's `planToCommands`) and record the device's
 * value beside the plan's — the full, auditable form of `diffPlan`, which keeps only the
 * mismatches. The read-only "Compare with device" uses this so the report can
 * show that every parameter was actually read, not just the ones that differ (a
 * comparison that returns "matches" instantly is otherwise indistinguishable from
 * one that read nothing). A read failure is collected in `errors` and that
 * parameter left out of `entries`, so "matched" and "could not be read" stay
 * distinct. Reads all — no stopOnError — so one dead parameter does not truncate
 * the audit. The caller must have connected first.
 *
 * Takes the list rather than the plan, as `compareNames` does, so a caller builds both
 * from one plan before the first read: the sweep spans seconds, and a plan read again
 * after it can be another document.
 */
export async function comparePlan(
  commands: readonly VdCommand[],
  signal?: AbortSignal,
  /** Names the unverified mapping a failed read rests on, where one does. */
  model?: DeviceModel,
): Promise<{ entries: CompareEntry[]; errors: string[] }> {
  const entries: CompareEntry[] = [];
  const errors: string[] = [];
  for (const command of commands) {
    signal?.throwIfAborted();
    try {
      const device = await readAddressOf(command);
      entries.push({ command, device, match: heldAsAsked(command, device) });
    } catch (e) {
      const note = model ? unverifiedGuessNote(model, command.paramId, command.y) : "";
      errors.push(`${command.name}${note}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { entries, errors };
}

/** The CH SETTING name analogue of comparePlan (string params, via the string IPC), over a
 *  plan's `planToNameWrites`. */
export async function compareNames(
  model: DeviceModel,
  writes: readonly NameWrite[],
): Promise<{ entries: NameCompareEntry[]; errors: string[] }> {
  const entries: NameCompareEntry[] = [];
  const errors: string[] = [];
  for (const write of writes) {
    try {
      const device = (await readName(model, write)).trimEnd();
      entries.push({ write, device, match: device === write.value });
    } catch (e) {
      errors.push(`name ${write.param}:${write.y}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { entries, errors };
}

/**
 * The counts a comparison reports, plus the differing entries the report lists.
 * One definition of "what counts as compared / differ", so the status line and
 * the report cannot drift apart (both derive from this). Pure.
 */
export function compareCounts(
  entries: CompareEntry[],
  nameEntries: NameCompareEntry[],
): { compared: number; differ: number; numDiffs: CompareEntry[]; nameDiffs: NameCompareEntry[] } {
  const numDiffs = entries.filter((e) => !e.match);
  const nameDiffs = nameEntries.filter((e) => !e.match);
  return {
    compared: entries.length + nameEntries.length,
    differ: numDiffs.length + nameDiffs.length,
    numDiffs,
    nameDiffs,
  };
}

/**
 * Render a read-only device↔plan comparison as human-readable Markdown. A summary
 * count, then the differences (the actionable part), then a **full log of every
 * parameter compared** — so an instant "matches" can be verified as hundreds of
 * reads that agreed, not zero reads. `errors` are parameters whose device value
 * could not be read, which leave the comparison incomplete. Pure.
 */
export function formatCompareReport(
  model: string,
  entries: CompareEntry[],
  nameEntries: NameCompareEntry[],
  errors: string[] = [],
): string {
  const lines: string[] = [];
  const numLine = (e: CompareEntry): string =>
    `${e.command.name} @ ${e.command.paramId}:${e.command.x}:${e.command.y} — plan ${e.command.vdValue}, device ${e.device}`;
  const nameLine = (e: NameCompareEntry): string =>
    `name @ ${e.write.param}:${e.write.y} — plan "${e.write.value}", device "${e.device}"`;

  const { compared, differ, numDiffs, nameDiffs } = compareCounts(entries, nameEntries);
  // Addresses more than one plan node writes: the emitted set carries one command
  // for them (last wins), so the compared count is short by the dropped owners.
  const shared = entries.filter((e) => e.command.shadowed?.length);
  lines.push(`# URX compare report — ${model}`);
  lines.push("");
  lines.push(
    `- Compared ${compared} parameters: ${compared - differ} match, ${differ} differ` +
      (errors.length ? `; ${errors.length} could not be read` : "") +
      (shared.length ? `; ${shared.length} shared by more than one node` : ""),
  );

  if (numDiffs.length || nameDiffs.length) {
    lines.push("");
    lines.push("## Differences (plan vs device)");
    for (const e of numDiffs) lines.push(`- ${numLine(e)}`);
    for (const e of nameDiffs) lines.push(`- ${nameLine(e)}`);
  }
  if (errors.length) {
    lines.push("");
    lines.push("## Could not be read (comparison incomplete)");
    for (const e of errors) lines.push(`- ${e}`);
  }
  if (shared.length) {
    lines.push("");
    lines.push("## Shared device settings (one address, more than one node)");
    for (const { command: c } of shared) {
      lines.push(`- ${c.name} @ ${c.paramId}:${c.x}:${c.y} — kept ${c.node ?? "?"}, dropped ${c.shadowed!.join(", ")}`);
    }
    lines.push(
      "(Compared against the kept node's value only — the dropped nodes' plan values are on no address of their own.)",
    );
  }
  // Full audit log: every parameter, matched or not, so the comparison can be
  // checked rather than trusted.
  lines.push("");
  lines.push("## Full log (every parameter compared)");
  for (const e of entries) lines.push(`- ${numLine(e)} — ${e.match ? "match" : "DIFFER"}`);
  for (const e of nameEntries) lines.push(`- ${nameLine(e)} — ${e.match ? "match" : "DIFFER"}`);
  lines.push("");
  return lines.join("\n");
}
