// The control catalog for external MIDI control: every fader, knob and toggle the
// CONSOLE view draws, plus every parameter the channel tuning screens edit,
// addressable by a fixed control id that does not depend on the visible tab or on
// any screen being open. Values cross this boundary normalized (0..1; toggles
// 0 | 1) and are snapped to the same grids those surfaces use — and bounded into the
// field's own range, which the step grid does not give at the top of a field whose
// last step lands past its maximum. Kept language-agnostic: labels are
// composed by the UI from the node label + the scope + the param token.

import type { DeviceModel } from "../../models/types";
import { hiZPatch, inputOnRefused, jackGainRange } from "../input-lock";
import type { InputSwitch, Jack } from "../input-lock";
import { factoryNodeParams } from "../../models/initial-state";
import { isMonitorBus } from "../constraints";
import { shownStage } from "../stereo-side";
import {
  editEqOneKnob,
  jackKey,
  LEVEL_OFF_DB,
  sendConnection,
  SSMCS_INITIAL,
  type EqBand,
  type FxEffectParams,
  type NodeParams,
  type Plan,
  type PlanConnection,
  type SsmcsParams,
} from "../plan";
import { LEVEL_POS_MAX, levelToPos, posToLevel } from "../levels";
import {
  GEQ_BAND_COUNT,
  GEQ_LINK_OFF,
  geqLimitRange,
  GEQ_STEP_DB,
  geqBandMovable,
  geqLink,
  geqSideState,
  geqUnavailable,
  hasGeq,
  setGeqGain,
  setGeqOn,
} from "../geq";
import {
  FX_CHANNEL_NODE_INDEX,
  FX_EFFECT_ARRAY_PARAM,
  fxDescRawToSend,
  fxParams,
  fxRowOwners,
  resolveFxEffectType,
} from "../control/fx-effect";
import type { FxParamDesc } from "../control/fx-effect";
import {
  busBalance,
  channelControl,
  channelDynamics,
  cueAddrOf,
  dynFromPos,
  dynPosRange,
  dynToPos,
  eqBandFields,
  eqBandHasType,
  hasEq,
  isSsmcsScKey,
  ssmcsEqBandFields,
  ssmcsEqBandHasQ,
  ssmcsPlanKey,
  DUCKER_FIELDS,
  EQ_BAND_NAMES,
  SSMCS_EQ_BAND_NAMES,
  ssmcsCompFields,
  ssmcsMainFields,
  effectiveInsertFx,
  geqBandWritable,
} from "../control/translate";
import type { DynField, SsmcsEqBandName } from "../control/translate";
import {
  COMP_EQ_COMP_FIRST,
  COMP_ONE_KNOB_DRIVEN,
  compDeviceDriven,
  compOneKnobPatch,
  EQ_TYPE_PASS,
  EQ_TYPE_PEAKING,
  EQ_TYPE_SHELVING,
  insertFxEngaged,
} from "../control/params";
import {
  isBalLinkedPair,
  isStereoLinkedPair,
  mixSendLocks,
  pairPrimary,
  pairSharesNodeKey,
  panLinkedSendPan,
  sendPansToSources,
} from "../routing";
import {
  insertFxFamilyOf,
  insertFxLockedSlots,
  insertFxParams,
  insertFxSlotVal,
  insertFxParamKey,
  insertFxSwitchOn,
  mbcOneKnobSwitch,
  reKeyInsertFxParams,
  MBC_ONE_KNOB,
} from "../control/insert-fx-effect";
import { channelEqUnavailable, insertFxMenu, insertFxRateLock, nodeRateDisabled } from "../constraints";
import {
  D_GAIN_MAX_DB,
  D_GAIN_MIN_DB,
  DELAY_TIME_MAX_MS,
  DELAY_TIME_MIN_MS,
  PAN_MAX,
  PAN_MIN,
  PHONES_LEVEL_DEFAULT,
  PHONES_LEVEL_MAX,
  PHONES_LEVEL_MIN,
  delayTimeToVd,
  vdToDelayTime,
} from "../control/vd";

/** The STEREO master — every channel's / FX channel's fixed main send target. */
export const MAIN_BUS = "bus.stereo";

/** Send targets a channel strip can follow (the console's SENDS rack columns). */
export const SEND_TARGETS = ["bus.fx1", "bus.fx2", "bus.mix1", "bus.mix2"] as const;
export type SendTarget = (typeof SEND_TARGETS)[number];

/**
 * Processor scopes. The id's third component names the stage a parameter belongs to,
 * exactly the way a send-scoped id names its destination bus — a node has one fader
 * but three thresholds, and "which threshold" is the same kind of question as "which
 * send's level". Bands are scopes of their own so a mapping stays bound to LOW rather
 * than following whichever band the screen happens to have selected: a mapping has to
 * work with the screen closed.
 */
export const GATE_SCOPE = "gate";
export const COMP_SCOPE = "comp";
export const DUCKER_SCOPE = "ducker";
export const EQ_SCOPE = "eq";
export const eqBandScope = (index: number): string => `${EQ_SCOPE}.${EQ_BAND_NAMES[index]}`;

/** An output bus's Flex12GEQ: one scope per side (`geq.l`, `geq.r`) for its [GEQ] button, and
 *  one per side and band (`geq.l.17`) for a band's gain, so a mapping stays on the band it was
 *  made on whichever side the screen shows. */
export const GEQ_SCOPE = "geq";
export const GEQ_SIDE_SCOPES = [`${GEQ_SCOPE}.l`, `${GEQ_SCOPE}.r`] as const;
export const geqBandScope = (side: number, band: number): string => `${GEQ_SIDE_SCOPES[side]}.${band}`;
/** The side and band a GEQ scope names (band null for a side's own scope), or null. */
export function parseGeqScope(scope: string | undefined): { side: number; band: number | null } | null {
  const m = /^geq\.(l|r)(?:\.(\d+))?$/.exec(scope ?? "");
  if (!m) return null;
  const band = m[2] === undefined ? null : Number(m[2]);
  return band !== null && band >= GEQ_BAND_COUNT ? null : { side: m[1] === "l" ? 0 : 1, band };
}

/** The SSMCS strip's scopes, one per stage of the morphing bank. They mirror the plan's
 *  own nesting (`ssmcs`, `ssmcs.comp`, `ssmcs.sc`, `ssmcs.eq.<band>`), so a control id
 *  reads as the path to the value it edits. */
/** The insert effect's scope root. Its full scope carries the family and the slot after
 *  it, since the node can change what family it holds. */
export const INSFX_SCOPE = "insfx";
export const FX_SCOPE = "fx";
/** The effect array's slot 1, which no surface offers: it carries no id here, no face on the
 *  CONSOLE strip and no row in the Inspector. Kept as a name so a mapping saved by a build
 *  that DID offer it still resolves to a word in the MIDI window instead of to its own token —
 *  `bindControl` answers null for it, so such a row is inert. */
export const FX_ON_SCOPE = `${FX_SCOPE}.on`;
/** The effect array's slot 2, which no surface offers: it carries no id here and no row on
 *  the tuning screen. Kept as a name so a mapping saved by a build that DID offer it still
 *  resolves to a word in the MIDI window instead of to its own token — `bindControl` answers
 *  null for it, so such a row is inert. */
export const FX_LEVEL_SCOPE = `${FX_SCOPE}.level`;
export const SSMCS_SCOPE = "ssmcs";
export const SSMCS_COMP_SCOPE = `${SSMCS_SCOPE}.comp`;
export const SSMCS_SC_SCOPE = `${SSMCS_SCOPE}.sc`;
export const ssmcsEqBandScope = (band: SsmcsEqBandName): string => `${SSMCS_SCOPE}.eq.${band}`;

/** The catalog param one SSMCS field key is addressed by. Both this and the plan key a
 *  write lands on come from ONE translation (`ssmcsPlanKey`): they were two spellings of
 *  it, and the id took the translation while the write did not. */
export const ssmcsControlParam = (key: string): ControlParam => ssmcsPlanKey(key) as ControlParam;

/** Param tokens; the UI localizes them (i18n midi.param). */
export type ControlParam =
  | "level"
  | "mute"
  | "chOn"
  | "pan"
  | "tap"
  | "gain"
  | "phonesLevel"
  | "oscOn"
  // The STREAMING strip's DELAY chip and TIME knob.
  | "delayOn"
  | "delayTime"
  | "cueInterrupt"
  // A strip's [CUE]. Live-session state outside the plan, reached through `CueAccess`.
  | "cue"
  | "mono"
  | "gateOn"
  | "compOn"
  | "eqOn"
  | "phantom"
  | "phase"
  | "phaseL"
  | "phaseR"
  | "hpf"
  | "hiZ"
  | "duckerOn"
  // A MIX's Pan Link, the switch on the unit's MIX channel screen.
  | "panLink"
  // The channel tuning screens' parameters. `gain` is shared with the console's
  // analog GAIN and told apart by its scope (COMP makeup / an EQ band's gain).
  | "threshold"
  | "range"
  | "attack"
  | "hold"
  | "decay"
  | "ratio"
  | "release"
  | "autoMakeup"
  | "oneKnob"
  | "oneKnobLevel"
  | "freq"
  | "q"
  | "bandOn"
  // The SSMCS strip. Attack / Release / Ratio / Q / Freq / Gain / Band ON are the
  // tokens above, under an `ssmcs.*` scope; these four have no counterpart there.
  | "ssmcsOn"
  | "compDrive"
  | "morphing"
  | "outGain"
  | "sideChain"
  // A Flex12GEQ side's [GEQ] button. Its band gains are `gain` under a `geq.<side>.<band>` scope.
  | "geqOn"
  // The insert effect's own values. ONE token rather than a name per row: an insert-FX
  // value is a raw engine SLOT under a family the node can change, so the family and the
  // slot go in the SCOPE (`insfx.compander.6`) and the union stays closed. A mapping made
  // under one family simply does not bind while the node holds another — the same answer
  // `bindControl` already gives a mapping for a node that lost the processor it named.
  | "insfx"
  // …and its BYPASS, which is not one of those values: it is a flag of the node's own, the
  // shape `gateOn` / `compOn` / `eqOn` take, and it is switched by a face rather than by a
  // row on the tuning screen. Offered only while the node HOLDS an effect — with none there
  // is no insert to switch, and the strip draws an opener in place of the face.
  | "insertFxOn"
  // The FX channel's effect values. ONE token, as `insfx` is, and for the same reason: an
  // FX value is a raw slot under a type the channel can change, so the plan key it is stored
  // under goes in the SCOPE (`fx.revxHpf`) and the union stays closed. The plan key rather
  // than a family and a slot — the two delay types share both of those and differ only in
  // range, so that spelling would let a mapping made on one drive the other.
  | "fx";

export type ControlKind = "continuous" | "toggle";

export interface ControlDesc {
  /** Fixed id: "node/param" or "node/param@scope". */
  id: string;
  /** The node whose strip / graph repaint covers this control. */
  node: string;
  param: ControlParam;
  /** What the param belongs to when the node alone does not say: a send-target bus
   *  id, or a processor / band scope (`gate`, `comp`, `eq.low`). */
  scope?: string;
  kind: ControlKind;
  /**
   * The control id whose value decides whether THIS one may be written — a 1-knob over the
   * values it computes, a Sync switch over the time it derives, Pitch Fix's MIDI Control over
   * the scale it drives.
   *
   * It is a dependency and not a lock STATE: which way round the two sit is all a gang needs
   * to order itself, and it is the half that does not change. The polarity does change — a
   * 1-knob locks the bands while it is on and its own level while it is off, and the insert
   * effect's driver swaps which set of slots it holds — so a gang writes the governed control
   * FIRST and its governor after, then retries what a lock refused. That is right in both
   * directions without anyone predicting the lock: on the way into a lock the governed value
   * is written while it still can be, and on the way out the retry lands it once the governor
   * has let go.
   */
  governedBy?: string;
  /**
   * This control's identity for that ordering, when it is not its own id. A STEREO-linked
   * pair mirrors its whole node params, so CH 1's 1-knob and CH 2's are ONE governor — a gang
   * that names either has to be ordered against the values on both. Both halves normalise to
   * the pair's primary, so they meet whichever channel each was learned on.
   *
   * Asked of the plan, and of Signal Type alone: the pair's EQ and COMP are one set in either
   * PAN/BAL mode, so the knob on one channel governs the other's slots as well. The insert
   * effect needs no seat of its own here — no family a linked CH pair can hold has a driver
   * among its controls. Amps and companders drive nothing, Pitch Fix's MIDI Control has no
   * parameter row, and the multi-band compressor is offered on outputs, which are not pairs.
   */
  lockId?: string;
  /**
   * The control this one is the SAME VALUE as, when a mirror keeps the two equal — the pair
   * primary's. Only the SECONDARY carries it; the primary answers to its own id, which is what
   * makes the two meet without a second field naming the primary from itself. A gang holding
   * both collapses them to one decision rather than writing each in turn: a mirror settles on
   * whichever was written LAST, and members that start at different values would otherwise end
   * wherever the learn order put them. Carrying no `mirrorId` is therefore how a member says it
   * IS the primary, which is how the seat is decided.
   *
   * A linked pair is one value for every control but the PAN, which is the member's own in
   * PAN mode and the pair's one shared balance in BAL.
   */
  mirrorId?: string;
  /**
   * Where this control's value LIVES in the plan, at the granularity the read merge
   * arbitrates — which is what lets a funnel name the key it asserted, on this node and on
   * the partner a mirror copied it to. It is also what separates the channel's own A.Gain
   * from the `gain` INSIDE a COMP or an EQ band: those carry the same `param` token under a
   * scope, and a caller asking the token alone answers the same for all three.
   *
   * Absent on exactly two kinds, each covered elsewhere: an insert-FX SLOT (one write can
   * touch a mirrored slot and drop the bare one it came from, and `mirrorLinkedInsertFx`
   * names the pair's three insert-FX keys on every edit regardless), and a control on a node
   * no pair mirror reaches — an FX channel's effect, the oscillator. `writes.contract` pins
   * both halves against what each control actually moves.
   */
  writes?: ControlWrite;
}

/**
 * What a control writes, in the plan's own terms. A NODE write names a `nodeParams` path on
 * the control's own node, dotted for a value inside a nested group (`gate.threshold`,
 * `ssmcs.comp.attack`, `eqBands.0.gain`) — the same spelling a tuning screen's write list
 * uses, and the granularity `patchContestNames` names — or, with `node`, on another node: a
 * channel's input-stage controls write the jack or source the channel reads. A SEND write
 * names one param of the control's send into `to` (a node id; the fixed main path is
 * MAIN_BUS), which lives on the wire rather than on the node.
 */
export type ControlWrite = { kind: "node"; node?: string; path: string } | { kind: "send"; to: string; param: string };

/** Why a control refuses one write while it accepts others: +48V cannot be turned on while
 *  HI-Z is on, nor HI-Z while +48V is on. The UI names the reason. */
export type ControlRefusal = "phantomUnderHiZ" | "hiZUnderPhantom";

/** A control bound to a concrete plan: normalized read/write access. */
export interface BoundControl extends ControlDesc {
  /** Current value, normalized 0..1 (toggle: 0 | 1). */
  get(): number;
  /** The plan value the control reads, where `get` snaps it to a position several values share
   *  — a stop table, a logarithmic sweep, the 14-bit wire's grid — so a write can change the
   *  plan without moving the position (a Q held at 0.70 written onto the 0.71 stop). Whether a
   *  write edited anything is read from this where it is given. */
  held?(): number;
  /** Snap + write a normalized value. False when the control is device-locked
   *  (FIXED-bus send level / pan / tap, Pan-Link send pan, rate-locked stereo EQ) or `refuses` the
   *  value: no edit. */
  set(v: number): boolean;
  /** The refusal a write of `v` meets, or null when `set` would take it. A refused write
   *  edits nothing and is reported, where a device lock drops it silently. */
  refuses?(v: number): ControlRefusal | null;
  /** The node-param paths the last `set` wrote besides `writes`, on the node `writes` names: a
   *  HI-Z write that lowered A.Gain names `gain`, and a COMP 1-knob switched on names the attack,
   *  release, Auto Makeup and level it set. Empty when it wrote `writes` alone. */
  alsoWrote?(): readonly string[];
  /** The contest keys the last `set` wrote outside node params: a Pan Link switch names the send
   *  pans it set to their sources. Empty when it wrote none. */
  alsoKeys?(): readonly string[];
}

export function controlId(node: string, param: ControlParam, scope?: string): string {
  return scope ? `${node}/${param}@${scope}` : `${node}/${param}`;
}

export function parseControlId(id: string): { node: string; param: string; scope?: string } | null {
  const m = /^([^/@]+)\/([^/@]+)(?:@([^/@]+))?$/.exec(id);
  return m ? { node: m[1], param: m[2], ...(m[3] ? { scope: m[3] } : {}) } : null;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

// Normalized codecs for the continuous value domains the console uses.
const levelCodec = {
  get: (db: number): number => levelToPos(db) / LEVEL_POS_MAX,
  set: (v: number): number => posToLevel(Math.round(clamp01(v) * LEVEL_POS_MAX)),
};

function linearCodec(min: number, max: number, step: number): { get(x: number): number; set(v: number): number } {
  const span = max - min;
  return {
    get: (x) => clamp01((x - min) / span),
    set: (v) => {
      // toFixed strips the float dust fractional steps accumulate (0.1-step
      // arithmetic yields 2.9000000000000004) — the same snap wireKnob applies.
      const raw = Number((min + Math.round((clamp01(v) * span) / step) * step).toFixed(4));
      // …and the bound, which the step grid does not give: where the rounded last step
      // lands PAST the field's own maximum, nothing on the load path brings it back —
      // plan-validate reads the FX channel's windows and no others — so the document would
      // keep a value outside the range its own field declares. A span that is not a whole
      // number of steps rounds either way, and the bound is inert where it rounds down.
      // The same bound `wireGridCodec` applies.
      return Math.min(max, Math.max(min, raw));
    },
  };
}

/** Positions a 14-bit control carries, and the highest index of them. */
const WIRE_14_BIT_MAX = (1 << 14) - 1;

/**
 * A codec whose normalized domain IS the 14-bit grid, for a control with more settings than
 * the wire has positions. Several of its values share a position, and its READING snaps to the
 * same grid its writing lands on, so a position written reads back as that position
 * (`controls.test.ts` pins the round trip). What it costs is resolution over MIDI and
 * nothing else: the control keeps every setting for a pointer, a wheel and an
 * arrow key, and a controller reaches 16384 of them.
 */
function wireGridCodec(min: number, max: number, step: number): { get(x: number): number; set(v: number): number } {
  const span = max - min;
  return {
    get: (x) => clamp01(Math.round(((x - min) / span) * WIRE_14_BIT_MAX) / WIRE_14_BIT_MAX),
    set: (v) => {
      const i = Math.round(clamp01(v) * WIRE_14_BIT_MAX);
      const raw = min + Math.round((i * span) / WIRE_14_BIT_MAX / step) * step;
      return Math.min(max, Math.max(min, Number(raw.toFixed(4))));
    },
  };
}

/** The codec one FX descriptor is driven through. Linear wherever the wire can address every
 *  setting, and the wire's own grid where it cannot — the Mono Delay time is the one that
 *  cannot, at 27000 settings against 16384 positions. Its step is not free to coarsen (it is
 *  the only one putting both official ends and the factory default on the grid), so the
 *  resolution is given up on the wire rather than in the value. */
function fxCodec(d: FxParamDesc): { get(x: number): number; set(v: number): number } {
  const min = d.rawMin ?? 0;
  const max = d.rawMax ?? 1;
  const step = d.rawStep ?? 1;
  const fine = (max - min) / step > WIRE_14_BIT_MAX;
  return fine ? wireGridCodec(min, max, step) : linearCodec(min, max, step);
}

const panCodec = linearCodec(PAN_MIN, PAN_MAX, 1);
const phonesCodec = linearCodec(PHONES_LEVEL_MIN, PHONES_LEVEL_MAX, 0.1);
const oscLevelCodec = linearCodec(-96, 0, 1);
// The STREAMING delay time: 1.00 … 1000.00 ms on the unit's 0.01 ms grid, 99901 settings
// against the wire's 16384 positions, so the wire's own grid (as the Mono Delay time).
const delayTimeCodec = wireGridCodec(DELAY_TIME_MIN_MS, DELAY_TIME_MAX_MS, 0.01);
/** The 1-knob level both COMP and the EQ carry, in percent — the one slider on the
 *  tuning screens that is not a `DynField`. */
const oneKnobCodec = linearCodec(0, 100, 1);

/** A tuning-screen parameter's codec, derived from the same field table its slider
 *  is built from: both resolve a position first, so the two land on one grid at every
 *  position the grid holds. The top of a field whose rounded last step lands past its
 *  maximum is the exception — the wire stops on the maximum there and the slider on the
 *  last grid value below it, which is less than one step down. A logarithmic field (an
 *  EQ band frequency) and one with a stop table (the compressor Ratio) carry positions
 *  rather than their value. */
function dynCodec(f: DynField): { get(x: number): number; set(v: number): number } {
  if (f.logSteps === undefined && f.steps === undefined) return linearCodec(f.min, f.max, f.step);
  const steps = dynPosRange(f).max;
  return {
    get: (x) => clamp01(dynToPos(f, x) / steps),
    set: (v) => dynFromPos(f, Math.round(clamp01(v) * steps)),
  };
}

/** The [CUE] flags a CUE control reads and switches. They are not in the plan, so a caller
 *  that has them passes them in; without them, or while `enabled` answers false, a CUE control
 *  refuses a write. */
export interface CueAccess {
  has(node: string): boolean;
  set(node: string, on: boolean): void;
  /** Whether a switch can land: a CUE exists only while a Live-sync session is up. */
  enabled(): boolean;
  /** Write a value the plan's writer leaves out — the delay time tempo Sync drives — to the unit
   *  while a session is up. */
  writeHeld?(param: number, y: number, value: number): void;
}

export function listControls(model: DeviceModel, plan: Plan, cue?: CueAccess): ControlDesc[] {
  return controlNodes(model).flatMap((id) => nodeControls(model, plan, id, cue));
}

/** Bind one control id against the current plan; null for an unknown id (e.g. a
 *  mapping saved for another model, or a node this model does not have). */
export function bindControl(model: DeviceModel, plan: Plan, id: string, cue?: CueAccess): BoundControl | null {
  const parsed = parseControlId(id);
  if (!parsed) return null;
  // Only console-catalog nodes carry controls. Without this, nodeControls' generic
  // fader/chOn branch would mint working level/chOn controls on any model node —
  // an input, output patch or SD rec the console never draws.
  if (!controlNodes(model).includes(parsed.node)) return null;
  return nodeControls(model, plan, parsed.node, cue).find((c) => c.id === id) ?? null;
}

// The nodes that carry console controls, in console strip order: input channels,
// FX/MIX buses, STREAMING ([CUE] + DELAY / TIME), monitors + OSC, the STEREO master — plus the
// duckers (their chip lives on the parent strip but the flag is the ducker node's own).
function controlNodes(model: DeviceModel): string[] {
  const ids = new Set(model.nodes.map((n) => n.id));
  const channels = model.nodes.filter((n) => n.kind === "channel").map((n) => n.id);
  const buses = [
    "bus.fx1",
    "bus.fx2",
    "bus.mix1",
    "bus.mix2",
    "bus.stream",
    "bus.mon1",
    "bus.mon2",
    "bus.osc",
    MAIN_BUS,
  ].filter((i) => ids.has(i));
  const duckers = model.nodes.filter((n) => n.kind === "ducker").map((n) => n.id);
  return [...channels, ...buses, ...duckers];
}

function nodeControls(model: DeviceModel, plan: Plan, id: string, cue?: CueAccess): BoundControl[] {
  const node = model.nodes.find((n) => n.id === id);
  if (!node) return [];
  const out: BoundControl[] = [];
  const np = (): NodeParams => (plan.nodeParams[id] ??= {});
  /** The node a lock relationship is keyed by: a STEREO-linked pair mirrors its node params in
   *  either PAN/BAL mode, so its two channels lock as one and both answer with the primary.
   *  Identity everywhere else, which is what lets one spelling serve the processors that mirror
   *  and those that do not. */
  const lockNode = (nodeId: string): string =>
    isStereoLinkedPair(model, plan, nodeId) ? (pairPrimary(model, nodeId) ?? nodeId) : nodeId;
  const conn = (toId: string): PlanConnection | undefined => sendConnection(plan, id, toId);
  /** The sample rate has removed this node (FX 2 above 96 kHz): every value it holds is on DSP the
   *  unit is not running, so each control refuses a write, as the CONSOLE strip does. Asked NOW, since
   *  a mapping outlives the rate it was made at. */
  const selfGone = (): boolean => nodeRateDisabled(id, plan.sampleRate);

  // A continuous control persisted on a send connection's params (level / pan);
  // no `send` = the fixed main path into STEREO.
  const connControl = (
    param: "level" | "pan",
    send: string | undefined,
    codec: { get(x: number): number; set(v: number): number },
    fallback: number,
    locked?: () => boolean,
  ): BoundControl => {
    const to = send ?? MAIN_BUS;
    return {
      id: controlId(id, param, send),
      node: id,
      param,
      ...(send ? { scope: send } : {}),
      writes: { kind: "send", to, param },
      kind: "continuous",
      get: () => codec.get(conn(to)?.params?.[param] ?? fallback),
      set: (v) => {
        const c = conn(to);
        if (!c || locked?.()) return false;
        c.params = { ...c.params, [param]: codec.set(v) };
        return true;
      },
    };
  };

  // The MUTE semantics mirror the console chip: on a connection it drives the
  // send's ON (1 = muted = on false); channels'/FX sends ship ON, the MIX → STEREO
  // "TO ST" ships off. On a node it drives the master ON (STEREO / MONITOR).
  const connMute = (send: string | undefined, defaultOn: boolean, locked?: () => boolean): BoundControl => {
    const to = send ?? MAIN_BUS;
    return {
      id: controlId(id, "mute", send),
      node: id,
      param: "mute",
      ...(send ? { scope: send } : {}),
      writes: { kind: "send", to, param: "on" },
      kind: "toggle",
      get: () => ((conn(to)?.params?.on ?? defaultOn) ? 0 : 1),
      set: (v) => {
        const c = conn(to);
        if (!c || locked?.()) return false;
        c.params = { ...c.params, on: v < 0.5 };
        return true;
      },
    };
  };

  // The scribble power LED, on every strip but OSC / STREAMING: the node master ON
  // (CH_ON / FX / MIX 675 / STEREO 582 / MONITOR 723) on np.on, with ON polarity
  // (1 = on). Named "chOn" apart from the send-scoped "mute" already bound to the
  // → STEREO send on CH / FX / MIX.
  const nodeOn = (): BoundControl => ({
    id: controlId(id, "chOn"),
    node: id,
    param: "chOn",
    writes: { kind: "node", path: "on" },
    kind: "toggle",
    get: () => (plan.nodeParams[id]?.on === false ? 0 : 1),
    set: (v) => {
      if (selfGone()) return false;
      np().on = v >= 0.5;
      return true;
    },
  });

  type BoolKey =
    "gateOn" | "compOn" | "eqOn" | "phase" | "phaseL" | "phaseR" | "hpf" | "cueInterrupt" | "mono" | "duckerOn";
  const boolControl = (param: BoolKey, def: boolean, locked?: () => boolean): BoundControl => ({
    id: controlId(id, param),
    node: id,
    param,
    writes: { kind: "node", path: param },
    kind: "toggle",
    get: () => (locked?.() ? 0 : (plan.nodeParams[id]?.[param] ?? def) ? 1 : 0),
    set: (v) => {
      if (locked?.()) return false;
      np()[param] = v >= 0.5;
      return true;
    },
  });

  // +48V and HI-Z of the jack a channel reads: turning one on while the other is on is
  // refused, turning either off is not, and turning HI-Z on carries the jack's A.Gain down to
  // +40 dB in the same write. The control is the channel's; the value is the jack's.
  const inputSwitch = (param: InputSwitch, jack: Jack): BoundControl => {
    const key = jackKey(param, jack.side);
    const jnp = (): NodeParams => (plan.nodeParams[jack.node] ??= {});
    const refuses = (v: number): ControlRefusal | null =>
      v >= 0.5 && inputOnRefused(model.id, jack, plan.nodeParams[jack.node], param)
        ? param === "phantom"
          ? "phantomUnderHiZ"
          : "hiZUnderPhantom"
        : null;
    let alsoWrote: readonly string[] = [];
    return {
      id: controlId(id, param),
      node: id,
      param,
      writes: { kind: "node", node: jack.node, path: key },
      kind: "toggle",
      get: () => (plan.nodeParams[jack.node]?.[key] ? 1 : 0),
      refuses,
      set: (v) => {
        if (refuses(v)) return false;
        if (param === "hiZ") {
          const patch = hiZPatch(plan.nodeParams[jack.node], jack.side, v >= 0.5);
          alsoWrote = Object.keys(patch).filter((k) => k !== key);
          Object.assign(jnp(), patch);
        } else (jnp() as Record<string, unknown>)[key] = v >= 0.5;
        return true;
      },
      alsoWrote: () => alsoWrote,
    };
  };

  // A continuous control persisted on the node's own params.
  const nodeControl = (
    param: "level" | "pan" | "phonesLevel",
    codec: { get(x: number): number; set(v: number): number },
    fallback: number,
  ): BoundControl => ({
    id: controlId(id, param),
    node: id,
    param,
    writes: { kind: "node", path: param },
    kind: "continuous",
    get: () => codec.get(plan.nodeParams[id]?.[param] ?? fallback),
    set: (v) => {
      np()[param] = codec.set(v);
      return true;
    },
  });

  // ---- the channel tuning screens' parameters ------------------------------
  // GATE, COMP and a ducker keep their values in one nodeParams sub-object each; the
  // EQ spreads across `eqBands[i]` and `eqOneKnob`. Each write clones the group it
  // touches, so the history differ sees the same shape a screen edit produces.

  /** A continuous parameter inside a `gate` / `comp` / `ducker` sub-object, on the
   *  field table's own grid. */
  const subDyn = (
    sub: "gate" | "comp" | "ducker",
    scope: string,
    f: DynField,
    locked?: () => boolean,
    governedBy?: string,
  ): BoundControl => {
    const codec = dynCodec(f);
    const cur = (): Record<string, unknown> => (plan.nodeParams[id]?.[sub] ?? {}) as Record<string, unknown>;
    return {
      id: controlId(id, f.key as ControlParam, scope),
      node: id,
      param: f.key as ControlParam,
      scope,
      writes: { kind: "node", path: `${sub}.${f.key}` },
      kind: "continuous",
      governedBy,
      get: () => codec.get(typeof cur()[f.key] === "number" ? (cur()[f.key] as number) : f.def),
      held: () => (typeof cur()[f.key] === "number" ? (cur()[f.key] as number) : f.def),
      set: (v) => {
        if (locked?.()) return false;
        const p = np();
        p[sub] = { ...cur(), [f.key]: codec.set(v) };
        return true;
      },
    };
  };

  /** A flag inside a `gate` / `comp` sub-object. */
  const subFlag = (
    sub: "gate" | "comp",
    scope: string,
    key: string,
    param: ControlParam,
    def: boolean,
    locked?: () => boolean,
    governedBy?: string,
    lockId?: string,
  ): BoundControl => {
    const cur = (): Record<string, unknown> => (plan.nodeParams[id]?.[sub] ?? {}) as Record<string, unknown>;
    return {
      id: controlId(id, param, scope),
      node: id,
      param,
      scope,
      writes: { kind: "node", path: `${sub}.${key}` },
      kind: "toggle",
      governedBy,
      lockId,
      get: () => (((cur()[key] as boolean | undefined) ?? def) ? 1 : 0),
      set: (v) => {
        if (locked?.()) return false;
        const p = np();
        p[sub] = { ...cur(), [key]: v >= 0.5 };
        return true;
      },
    };
  };

  /** A 1-knob level, in percent. COMP keeps it in its sub-object, the EQ in
   *  `eqOneKnob` — the two differ only in where they live. */
  const oneKnobLevel = (
    scope: string,
    path: string,
    read: () => number,
    write: (v: number) => void,
    locked: () => boolean,
  ): BoundControl => ({
    id: controlId(id, "oneKnobLevel", scope),
    node: id,
    param: "oneKnobLevel",
    writes: { kind: "node", path },
    // The knob of the same scope owns it, the other way round from the values that knob
    // computes: this one is locked while the knob is OFF, and those while it is on.
    governedBy: controlId(lockNode(id), "oneKnob", scope),
    scope,
    kind: "continuous",
    get: () => oneKnobCodec.get(read()),
    set: (v) => {
      if (locked()) return false;
      write(oneKnobCodec.set(v));
      return true;
    },
  });

  // ---- the SSMCS strip ------------------------------------------------------
  // Its values nest (`ssmcs.comp.attack`, `ssmcs.eq.low.gain`), so a write rebuilds the
  // chain from the leaf up, cloning every level — the shape a screen edit produces, and
  // the one the history differ walks.

  /** The sub-object at a path under `ssmcs` ([] = the strip itself). */
  const ssmcsAt = (path: readonly string[]): Record<string, unknown> => {
    let cur = (plan.nodeParams[id]?.ssmcs ?? {}) as Record<string, unknown>;
    for (const k of path) cur = (cur[k] ?? {}) as Record<string, unknown>;
    return cur;
  };
  const writeSsmcs = (path: readonly string[], patch: Record<string, number | boolean>): void => {
    let node: Record<string, unknown> = { ...ssmcsAt(path), ...patch };
    for (let i = path.length - 1; i >= 0; i--) node = { ...ssmcsAt(path.slice(0, i)), [path[i]]: node };
    np().ssmcs = node as SsmcsParams;
  };

  /** A continuous SSMCS value, on the field table's own raw grid. */
  const ssmcsDyn = (path: readonly string[], scope: string, f: DynField): BoundControl => {
    const codec = dynCodec(f);
    const param = ssmcsControlParam(f.key);
    // The SAME translation the id took: the plan stores the side-chain filter's values
    // un-prefixed, and reading one spelling while writing the other is invisible from
    // inside the control (its own `get` reads back what its `set` wrote).
    const planKey = ssmcsPlanKey(f.key);
    return {
      id: controlId(id, param, scope),
      node: id,
      param,
      scope,
      writes: { kind: "node", path: ["ssmcs", ...path, planKey].join(".") },
      kind: "continuous",
      get: () => codec.get(typeof ssmcsAt(path)[planKey] === "number" ? (ssmcsAt(path)[planKey] as number) : f.def),
      set: (v) => {
        writeSsmcs(path, { [planKey]: codec.set(v) });
        return true;
      },
    };
  };

  /** A flag inside the SSMCS strip. */
  const ssmcsFlag = (
    path: readonly string[],
    scope: string | undefined,
    key: string,
    param: ControlParam,
    def: boolean,
  ): BoundControl => ({
    id: controlId(id, param, scope),
    node: id,
    param,
    ...(scope ? { scope } : {}),
    writes: { kind: "node", path: ["ssmcs", ...path, key].join(".") },
    kind: "toggle",
    get: () => (((ssmcsAt(path)[key] as boolean | undefined) ?? def) ? 1 : 0),
    set: (v) => {
      writeSsmcs(path, { [key]: v >= 0.5 });
      return true;
    },
  });

  const pushSsmcs = (): void => {
    // The section master, in the bare node scope every other section master on this
    // strip takes (GATE / COMP / EQ) — the chip beside them is the same kind of chip.
    out.push(ssmcsFlag([], undefined, "on", "ssmcsOn", SSMCS_INITIAL.on));
    for (const f of ssmcsMainFields()) out.push(ssmcsDyn([], SSMCS_SCOPE, f));
    for (const f of ssmcsCompFields()) {
      const sc = isSsmcsScKey(f.key);
      out.push(ssmcsDyn(sc ? ["sc"] : ["comp"], sc ? SSMCS_SC_SCOPE : SSMCS_COMP_SCOPE, f));
    }
    out.push(ssmcsFlag(["sc"], SSMCS_SC_SCOPE, "on", "sideChain", SSMCS_INITIAL.sc.on));
    for (const band of SSMCS_EQ_BAND_NAMES) {
      const scope = ssmcsEqBandScope(band);
      out.push(ssmcsFlag(["eq", band], scope, "on", "bandOn", SSMCS_INITIAL.eq[band].on));
      // The two shelves have no Q parameter at all — the screen shows that row locked,
      // and a mapping onto it would be a mapping onto nothing.
      for (const f of ssmcsEqBandFields(band)) {
        if (f.key === "q" && !ssmcsEqBandHasQ(band)) continue;
        out.push(ssmcsDyn(["eq", band], scope, f));
      }
    }
  };

  const pushDynamics = (): void => {
    const compEqType = plan.nodeParams[id]?.compEqType ?? COMP_EQ_COMP_FIRST;
    const dyn = channelDynamics(model, id, compEqType);
    if (dyn) {
      for (const f of dyn.gate) out.push(subDyn("gate", GATE_SCOPE, f));
      // COMP is absent in SSMCS mode (the morphing strip replaces it), which is
      // also how the tuning screen learns to refuse to open.
      if (dyn.comp) {
        // A value the unit computes — threshold / ratio / gain / knee / attack / release while
        // 1-knob is on, the gain while Auto Makeup is on — is refused, the set the writer stops sending
        // and the screen locks (`compDeviceDriven`). Auto Makeup cannot be operated while
        // 1-knob is on either, and the level does nothing while it is off.
        const comp = (): Record<string, unknown> => (plan.nodeParams[id]?.comp ?? {}) as Record<string, unknown>;
        const oneOn = (): boolean => comp().oneKnob === true;
        const compKnob = controlId(lockNode(id), "oneKnob", COMP_SCOPE);
        for (const f of dyn.comp)
          out.push(
            subDyn(
              "comp",
              COMP_SCOPE,
              f,
              () => compDeviceDriven(comp()).has(f.key),
              COMP_ONE_KNOB_DRIVEN.has(f.key) ? compKnob : undefined,
            ),
          );
        out.push(subFlag("comp", COMP_SCOPE, "autoMakeup", "autoMakeup", false, oneOn, compKnob));
        // Switched on, the knob also takes attack, release, Auto Makeup and the level to the
        // values the unit gives them (`compOneKnobPatch`), and names each of them, since any can
        // already hold the value it writes.
        let knobAlsoWrote: readonly string[] = [];
        out.push({
          ...subFlag("comp", COMP_SCOPE, "oneKnob", "oneKnob", false, undefined, undefined, compKnob),
          set: (v) => {
            const p = np();
            const patch = compOneKnobPatch(comp(), v >= 0.5);
            knobAlsoWrote = Object.keys(patch)
              .filter((k) => k !== "oneKnob")
              .map((k) => `comp.${k}`);
            p.comp = { ...comp(), ...patch };
            return true;
          },
          alsoWrote: () => knobAlsoWrote,
        });
        out.push(
          oneKnobLevel(
            COMP_SCOPE,
            "comp.oneKnobLevel",
            () => (typeof comp().oneKnobLevel === "number" ? (comp().oneKnobLevel as number) : 0),
            (v) => {
              const p = np();
              p.comp = { ...comp(), oneKnobLevel: v };
            },
            () => !oneOn(),
          ),
        );
      }
      // The morphing strip stands where COMP and the 4-band PEQ do, so it is offered on
      // exactly the channels that lose them: `channelDynamics` answering with no COMP is
      // the same question the tuning screen asks before it opens.
      else pushSsmcs();
    }

    if (!hasEq(model, id, compEqType)) return;
    // Above 96 kHz a stereo channel's EQ is acoustically bypassed, so every EQ
    // control on it refuses — the whole processor, 1-knob included.
    const rateLocked = (): boolean => channelEqUnavailable(id, plan.sampleRate);
    const knob = (): Record<string, unknown> => (plan.nodeParams[id]?.eqOneKnob ?? {}) as Record<string, unknown>;
    const knobOn = (): boolean => knob().on === true;
    out.push({
      id: controlId(id, "oneKnob", EQ_SCOPE),
      node: id,
      param: "oneKnob",
      scope: EQ_SCOPE,
      writes: { kind: "node", path: "eqOneKnob.on" },
      kind: "toggle",
      lockId: controlId(lockNode(id), "oneKnob", EQ_SCOPE),
      get: () => (knobOn() ? 1 : 0),
      set: (v) => {
        if (rateLocked()) return false;
        const p = np();
        const edit = editEqOneKnob(p, { on: v >= 0.5 });
        p.eqOneKnob = edit.eqOneKnob;
        if ("eqOneKnobBase" in edit) delete p.eqOneKnobBase;
        return true;
      },
    });
    out.push(
      oneKnobLevel(
        EQ_SCOPE,
        "eqOneKnob.level",
        () => (typeof knob().level === "number" ? (knob().level as number) : 0),
        (v) => {
          const p = np();
          p.eqOneKnob = { ...knob(), level: v };
        },
        () => rateLocked() || !knobOn(),
      ),
    );

    // The knob that computes all four bands while it is on. Named once for the loop below.
    const eqKnob = controlId(lockNode(id), "oneKnob", EQ_SCOPE);
    for (const [index] of EQ_BAND_NAMES.entries()) {
      const scope = eqBandScope(index);
      const band = (): EqBand => plan.nodeParams[id]?.eqBands?.[index] ?? {};
      // The bands are an array: the other three have to survive an edit to this one.
      const writeBand = (patch: EqBand): void => {
        const p = np();
        const bands = (p.eqBands ?? []).slice();
        bands[index] = { ...bands[index], ...patch };
        p.eqBands = bands;
      };
      // 1-knob computes all four bands from one level, so the band values are the
      // device's while it is on.
      const bandLocked = (): boolean => rateLocked() || knobOn();
      const type = (): number => band().type ?? (eqBandHasType(index) ? EQ_TYPE_SHELVING : EQ_TYPE_PEAKING);
      out.push({
        id: controlId(id, "bandOn", scope),
        node: id,
        param: "bandOn",
        governedBy: eqKnob,
        scope,
        writes: { kind: "node", path: `eqBands.${index}.on` },
        kind: "toggle",
        get: () => (bandLocked() ? 0 : (band().on ?? true) ? 1 : 0),
        set: (v) => {
          if (bandLocked()) return false;
          writeBand({ on: v >= 0.5 });
          return true;
        },
      });
      for (const f of eqBandFields(index)) {
        // A pass filter reads neither Q nor gain, and only a peaking band reads Q —
        // the same rows the screen locks and tags "Unused by this type".
        const unused =
          f.key === "q"
            ? (): boolean => type() !== EQ_TYPE_PEAKING
            : f.key === "gain"
              ? (): boolean => type() === EQ_TYPE_PASS
              : (): boolean => false;
        const codec = dynCodec(f);
        out.push({
          id: controlId(id, f.key as ControlParam, scope),
          node: id,
          param: f.key as ControlParam,
          scope,
          writes: { kind: "node", path: `eqBands.${index}.${f.key}` },
          kind: "continuous",
          governedBy: eqKnob,
          get: () => codec.get((band()[f.key as "freq" | "q" | "gain"] as number | undefined) ?? f.def),
          held: () => (band()[f.key as "freq" | "q" | "gain"] as number | undefined) ?? f.def,
          set: (v) => {
            if (bandLocked() || unused()) return false;
            writeBand({ [f.key]: codec.set(v) } as EqBand);
            return true;
          },
        });
      }
    }
  };

  // ---- an output bus's Flex12GEQ ------------------------------------------
  // Each side's [GEQ] and its thirty-one band gains. A band refuses a write where the unit
  // would not move it: above 48 kHz, where the unit offers no Flex12GEQ; at 0 dB while twelve
  // others are away from it; and, while Live sync is up, on STEREO above 20 Hz, whose bands
  // the control link does not take (the plan holds the unit's value there). A band's travel is
  // its side's GEQ Limit, as the screen's fader is. The edits are core/geq.ts's, so a write
  // carried across by the GEQ Link lands on the other side too and is named as written.
  const pushGeq = (): void => {
    if (!hasGeq(id)) return;
    const gone = (): boolean => geqUnavailable(plan.sampleRate);
    // `enabled` is the CUE access's answer to "is a Live-sync session up".
    const live = (): boolean => cue?.enabled() === true;
    for (const [side, sideScope] of GEQ_SIDE_SCOPES.entries()) {
      out.push({
        id: controlId(id, "geqOn", sideScope),
        node: id,
        param: "geqOn",
        scope: sideScope,
        writes: { kind: "node", path: `geq.sides.${side}.on` },
        kind: "toggle",
        get: () => (geqSideState(plan.nodeParams[id], side).on ? 1 : 0),
        set: (v) => {
          if (gone()) return false;
          np().geq = setGeqOn(plan.nodeParams[id], id, side, v >= 0.5).geq;
          return true;
        },
      });
      const other = 1 - side;
      for (let x = 0; x < GEQ_BAND_COUNT; x++) {
        const codec = (): { get(g: number): number; set(v: number): number } => {
          const [lo, hi] = geqLimitRange(geqSideState(plan.nodeParams[id], side).limit);
          return linearCodec(lo, hi, GEQ_STEP_DB);
        };
        let carried: readonly string[] = [];
        out.push({
          id: controlId(id, "gain", geqBandScope(side, x)),
          node: id,
          param: "gain",
          scope: geqBandScope(side, x),
          writes: { kind: "node", path: `geq.sides.${side}.bands.${x}.gain` },
          kind: "continuous",
          get: () => codec().get(geqSideState(plan.nodeParams[id], side).gains[x]),
          set: (v) => {
            if (gone() || (live() && !geqBandWritable(id, x))) return false;
            const cur = plan.nodeParams[id];
            const carries = geqLink(cur, id) !== GEQ_LINK_OFF && geqBandMovable(geqSideState(cur, other).gains, x);
            const next = setGeqGain(cur, id, side, x, codec().set(v));
            if (!next) return false;
            np().geq = next.geq;
            carried = carries ? [`geq.sides.${other}.bands.${x}.gain`] : [];
            return true;
          },
          alsoWrote: () => carried,
        });
      }
    }
  };

  if (node.kind === "ducker") {
    out.push(boolControl("duckerOn", false));
    for (const f of DUCKER_FIELDS) out.push(subDyn("ducker", DUCKER_SCOPE, f));
    return out;
  }

  const isChannel = node.kind === "channel";
  const isFx = id === "bus.fx1" || id === "bus.fx2";
  const isMix = id === "bus.mix1" || id === "bus.mix2";
  const isMon = isMonitorBus(id);

  // The strip's [CUE]: no plan key, so it declares no `writes`.
  const cueControl = (): BoundControl => ({
    id: controlId(id, "cue"),
    node: id,
    param: "cue",
    kind: "toggle",
    get: () => (cue?.has(id) ? 1 : 0),
    set: (v) => {
      if (!cue?.enabled()) return false;
      cue.set(id, v >= 0.5);
      return true;
    },
  });
  // STREAMING: its [CUE], the DELAY chip and the TIME knob — no fader, ON or sends.
  if (id === "bus.stream") {
    const delayTime = (): number => plan.nodeParams[id]?.delay?.time ?? DELAY_TIME_MIN_MS;
    return [
      cueControl(),
      {
        id: controlId(id, "delayOn"),
        node: id,
        param: "delayOn",
        kind: "toggle",
        writes: { kind: "node", path: "delay.on" },
        get: () => (plan.nodeParams[id]?.delay?.on ? 1 : 0),
        set: (v) => {
          const p = np();
          p.delay = { ...p.delay, on: v >= 0.5 };
          return true;
        },
      },
      {
        id: controlId(id, "delayTime"),
        node: id,
        param: "delayTime",
        kind: "continuous",
        writes: { kind: "node", path: "delay.time" },
        get: () => delayTimeCodec.get(delayTime()),
        held: delayTime,
        set: (v) => {
          const p = np();
          p.delay = { ...p.delay, time: vdToDelayTime(delayTimeToVd(delayTimeCodec.set(v))) };
          return true;
        },
      },
    ];
  }

  if (id === "bus.osc") {
    // OSC drives its level via a knob and an ON button; no mute / sends.
    out.push({
      id: controlId(id, "level"),
      node: id,
      param: "level",
      kind: "continuous",
      get: () => oscLevelCodec.get(plan.nodeParams[id]?.osc?.level ?? -14),
      set: (v) => {
        const p = np();
        p.osc = { ...p.osc, level: oscLevelCodec.set(v) };
        return true;
      },
    });
    out.push({
      id: controlId(id, "oscOn"),
      node: id,
      param: "oscOn",
      kind: "toggle",
      get: () => (plan.nodeParams[id]?.osc?.on ? 1 : 0),
      set: (v) => {
        const p = np();
        p.osc = { ...p.osc, on: v >= 0.5 };
        return true;
      },
    });
    return out;
  }

  // ---- the insert effect the node holds -----------------------------------
  // Scoped by FAMILY and SLOT, so a mapping names the value it was made on rather than
  // "whatever this node's insert effect calls its sixth slot". Enum rows answer nothing:
  // a select has no normalized domain, which is the treatment COMP's knee already gets.
  // Resolved from the CORE catalogue rather than from the screen that also asks this:
  // this module has to load without a DOM (the node smoke test), and `src/ui` reaches
  // the i18n module, which touches `document` at import time.
  const insFxSel = effectiveInsertFx(model, plan, id);
  const insFxFamily = insFxSel === undefined ? null : insertFxFamilyOf(insFxSel);
  if (insFxFamily) {
    // The face's own switch. It writes the bypass and nothing else — selection belongs to the
    // popover — so it takes a param of its own rather than a slot scope: `insfx` names a raw
    // engine slot under a family, and this is neither.
    // The rate lock the HELD effect carries, asked NOW rather than when the mapping was made
    // — the same shape the slot locks beside this take, for the same reason: a mapping
    // outlives the state that locked what it names. Above its ceiling the strip draws this
    // face OFF and refuses the press, so a write arriving here would be an edit the operator
    // is being told is impossible, and the feedback LED would report the stored value against
    // an OFF face. Resolved lazily: the menu is a per-node walk and listing runs on every
    // feedback pass, while a press is one gesture.
    const rateLocked = (): boolean =>
      insertFxRateLock(insertFxMenu(model, plan, id), effectiveInsertFx(model, plan, id)).locked;
    out.push({
      id: controlId(id, "insertFxOn"),
      node: id,
      param: "insertFxOn",
      kind: "toggle",
      writes: { kind: "node", path: "insertFxOn" },
      get: () =>
        rateLocked() || !insertFxEngaged({ insertFx: insFxSel, insertFxOn: plan.nodeParams[id]?.insertFxOn }) ? 0 : 1,
      set: (v) => {
        if (rateLocked()) return false;
        np().insertFxOn = v >= 0.5;
        return true;
      },
    });
    // With the SELECTOR, not the family alone: the two companders are one family whose
    // defaults are all that separate them, so the family alone answers with Compander-H's
    // for both. A node holding Compander-S with nothing stored yet — offline, a demo, or
    // any plan before its first device read — would then have every pickup crossing point
    // and every feedback value taken from the other one.
    const insFxDescs = insertFxParams(insFxFamily, insFxSel);
    const driverCandidate = insFxFamily === "mbc" ? MBC_ONE_KNOB.on.slot : null;
    const driverSlot = insFxDescs.some((x) => x.slot === driverCandidate) ? driverCandidate : null;
    for (const d of insFxDescs) {
      if (d.control === "select") continue;
      const scope = `${INSFX_SCOPE}.${insFxFamily}.${d.slot}`;
      // Through the shared reader, or a plan filled from a device read answers with the
      // catalogue default: a readback stores the BARE slot number and only an edit re-keys it.
      const cur = (): number => insertFxSlotVal(plan.nodeParams[id]?.insertFxParams, insFxFamily, d.slot, d.def);
      // The same refusal the tuning screen draws, asked of the same predicate and asked
      // NOW rather than when the mapping was made: a mapping outlives the state that
      // locked its slot, and one made before the unit took the slot over would otherwise
      // write the plan while the writer is suppressing it. The held effect's rate lock
      // refuses every slot, as it refuses the face's switch above.
      const lockedNow = (): boolean =>
        rateLocked() || insertFxLockedSlots(insFxFamily, plan.nodeParams[id]?.insertFxParams).has(d.slot);
      // The slot whose value decides that set: the multi-band compressor's 1-knob switch. Pitch
      // Fix's MIDI Control decides one too and is NOT here — it is a writable slot with no
      // parameter row, so no mapping can name it, nothing can be ganged to it and nothing waits
      // for it. Which is why the driver is looked up in the list this loop walks rather than
      // named outright: the day one gains a row it starts governing, and until then it governs
      // nothing. Itself excepted — a control waiting for itself would never be written.
      const governedBy =
        driverSlot === null || driverSlot === d.slot
          ? undefined
          : controlId(lockNode(id), "insfx", `${INSFX_SCOPE}.${insFxFamily}.${driverSlot}`);
      const write = (raw: number): void => {
        // The mirrored slots Pitch Fix keeps: the device reads both, so a write that moved
        // one would be half applied. `reKeyInsertFxParams` also drops the bare slot the
        // value came from, so the two namespaces cannot both answer for one slot.
        const patch: Record<number, number> = { [d.slot]: raw };
        if (d.mirror !== undefined) patch[d.mirror] = raw;
        np().insertFxParams = reKeyInsertFxParams(np().insertFxParams ?? {}, insFxFamily, patch);
      };
      if (d.control === "toggle") {
        // The multi-band compressor's 1-knob, switched on, also sets the Level and the values it
        // holds fixed (`mbcOneKnobSwitch`), and names each of them, since any can already hold
        // the value it writes.
        const knob = insFxFamily === "mbc" && d.slot === MBC_ONE_KNOB.on.slot;
        let knobAlsoWrote: readonly string[] = [];
        out.push({
          id: controlId(id, "insfx", scope),
          node: id,
          param: "insfx",
          scope,
          kind: "toggle",
          governedBy,
          // As the write sends it: the same reading the locks take of the 1-knob switch.
          get: () => (insertFxSwitchOn(cur()) ? 1 : 0),
          set: (v) => {
            if (lockedNow()) return false;
            if (!knob) {
              write(v >= 0.5 ? 1 : 0);
              return true;
            }
            const patch = mbcOneKnobSwitch(plan.nodeParams[id]?.insertFxParams, v >= 0.5);
            np().insertFxParams = reKeyInsertFxParams(np().insertFxParams ?? {}, "mbc", patch);
            knobAlsoWrote = Object.keys(patch).flatMap((slot) => [
              `insertFxParams.${insertFxParamKey("mbc", Number(slot))}`,
              `insertFxParams.${slot}`,
            ]);
            return true;
          },
          ...(knob ? { alsoWrote: () => knobAlsoWrote } : {}),
        });
        continue;
      }
      const lo = d.rawMin ?? 0;
      const hi = d.rawMax ?? 1;
      const step = d.rawStep ?? 1;
      // A slot with a knob-stop table moves through it, as the tuning screen's slider does.
      const codec = d.rawStops
        ? dynCodec({
            key: `ifx:${insFxFamily}:${d.slot}`,
            min: lo,
            max: hi,
            step,
            def: d.def,
            unit: "raw",
            steps: d.rawStops,
          })
        : linearCodec(lo, hi, step);
      out.push({
        id: controlId(id, "insfx", scope),
        node: id,
        param: "insfx",
        scope,
        kind: "continuous",
        governedBy,
        get: () => codec.get(cur()),
        held: cur,
        set: (v) => {
          if (lockedNow()) return false;
          write(codec.set(v));
          return true;
        },
      });
    }
  }

  // ---- the effect an FX channel holds -------------------------------------
  // Scoped by the PLAN KEY, so a mapping names the value it was made on. The two delay
  // types share a family AND a slot and differ only in the range they take, so a family +
  // slot scope would let a mapping made on Mono Delay drive Ping Pong's time; the catalogue
  // keys already separate exactly those and share the keys that really are one parameter.
  // Enum rows answer nothing — a select has no normalized domain.
  if (isFx) {
    const fxIndex = FX_CHANNEL_NODE_INDEX[id];
    const fxType = resolveFxEffectType(fxIndex, plan.nodeParams[id]?.fxEffect?.type);
    const fxParamsOf = (): Record<string, number> | undefined => plan.nodeParams[id]?.fxEffect?.params;
    const mergeFx = (patch: Partial<FxEffectParams>): void => {
      const p = np();
      p.fxEffect = { ...p.fxEffect, ...patch };
    };
    for (const d of fxParams(fxType)) {
      if (d.control === "select") continue;
      const scope = `${FX_SCOPE}.${d.key}`;
      const cur = (): number => fxParamsOf()?.[d.key] ?? d.def;
      const write = (raw: number): void => mergeFx({ params: { ...fxParamsOf(), [d.key]: raw } });
      // While tempo Sync is on the unit computes the delay time; the control still turns it, as
      // the unit's own panel does, and during a session the value is written to the unit
      // directly, since the plan's writer leaves that slot out.
      const writeHeld = (raw: number): void => {
        if (fxRowOwners(fxType, fxParamsOf()).has(d.key))
          cue?.writeHeld?.(FX_EFFECT_ARRAY_PARAM[fxIndex]!, d.slot, fxDescRawToSend(d, raw));
      };
      if (d.control === "toggle") {
        out.push({
          id: controlId(id, "fx", scope),
          node: id,
          param: "fx",
          scope,
          kind: "toggle",
          get: () => (cur() ? 1 : 0),
          // Every row refuses while the rate has removed the FX channel, as the tuning screen draws them.
          set: (v) => {
            if (selfGone()) return false;
            write(v >= 0.5 ? 1 : 0);
            return true;
          },
        });
        continue;
      }
      const codec = fxCodec(d);
      out.push({
        id: controlId(id, "fx", scope),
        node: id,
        param: "fx",
        scope,
        kind: "continuous",
        get: () => codec.get(cur()),
        held: cur,
        set: (v) => {
          if (selfGone()) return false;
          const raw = codec.set(v);
          write(raw);
          writeHeld(raw);
          return true;
        },
      });
    }
  }

  if (isChannel || isFx) {
    // Main path: the fixed send into STEREO carries the fader / MUTE / PAN-BAL.
    out.push(connControl("level", undefined, levelCodec, 0, selfGone));
    out.push(connMute(undefined, true, selfGone));
    out.push(connControl("pan", undefined, panCodec, 0, selfGone));
    // Sends: level + mute per reachable bus; pan on MIX sends only (FX sends are
    // mono on the device). FIXED BUS Type locks the level, the pan and the tap (the
    // send keeps only its ON), Pan Link the pan.
    for (const target of SEND_TARGETS) {
      if (target === id || !conn(target)) continue;
      const locks = (): { busFixed: boolean; panLinked: boolean } => mixSendLocks(plan, target);
      // …and a send into a bus the sample rate has removed, or out of one, sets values on DSP
      // the unit is not running. The CONSOLE locks the whole column on this predicate, so a
      // mapping that reached past it would be the one surface still writing there.
      const rateGone = (): boolean => nodeRateDisabled(target, plan.sampleRate) || selfGone();
      out.push(connControl("level", target, levelCodec, LEVEL_OFF_DB, () => locks().busFixed || rateGone()));
      out.push(connMute(target, true, rateGone));
      if (target === "bus.mix1" || target === "bus.mix2") {
        // Under Pan Link the send pan is the source's own PAN / BAL, and turning it moves the
        // source, as the unit's SEND TO screen does.
        const pan = connControl("pan", target, panCodec, 0, () => locks().busFixed || rateGone());
        out.push({
          ...pan,
          set: (v) => {
            if (!pan.set(v)) return false;
            if (locks().panLinked) panLinkedSendPan(plan, id, conn(target)?.params?.pan ?? 0);
            return true;
          },
        });
        // Send tap (PRE/POST) as a toggle: MIX taps are freely writable (a CH → FX
        // tap is device-locked and gets no control — the rack shows it read-only).
        // Under FIXED it reads the stored tap and refuses writes, like the level beside it.
        out.push({
          id: controlId(id, "tap", target),
          node: id,
          param: "tap",
          scope: target,
          writes: { kind: "send", to: target, param: "tap" },
          kind: "toggle",
          get: () => (conn(target)?.params?.tap === "pre" ? 1 : 0),
          set: (v) => {
            const c = conn(target);
            if (!c || locks().busFixed || rateGone()) return false;
            c.params = { ...c.params, tap: v >= 0.5 ? "pre" : "post" };
            return true;
          },
        });
      }
    }
  } else if (isMix) {
    // MIX strip: own fader; MUTE = the MIX → STEREO "TO ST" send (ships off).
    out.push(nodeControl("level", levelCodec, 0));
    out.push(connMute(undefined, false));
  } else {
    // STEREO master / MONITOR buses: own fader; no → STEREO send, so no MUTE chip.
    out.push(nodeControl("level", levelCodec, 0));
  }
  // [CUE] sits beside the MUTE on every strip that carries one.
  if (cueAddrOf(model, id)) out.push(cueControl());

  // The scribble power LED = the node master ON, uniform across every strip that has
  // one (all but OSC / STREAMING). On CH / FX / MIX the send-less "mute" is the →
  // STEREO send, so the LED is a separate "chOn"; STEREO / MONITOR have only this.
  out.push(nodeOn());

  if (busBalance(id)) out.push(nodeControl("pan", panCodec, 0));

  const cc = channelControl(model, id);
  // A channel's input stage is the jack or source it reads: A.Gain, +48V and HI-Z on a jack,
  // D.Gain on a digital source, none of them with no source. The ids stay the channel's; a
  // stereo channel's act on the side it shows.
  const stage = isChannel ? shownStage(model, plan, id) : { kind: "none" as const };
  if (stage.kind !== "none") {
    const holder = stage.node;
    const path = stage.kind === "jack" ? jackKey("gain", stage.side) : "dGain";
    const range = (): { minDb: number; maxDb: number } =>
      stage.kind === "jack"
        ? jackGainRange(model.id, stage, plan.nodeParams[holder])!
        : { minDb: D_GAIN_MIN_DB, maxDb: D_GAIN_MAX_DB };
    const codec = (): ReturnType<typeof linearCodec> => linearCodec(range().minDb, range().maxDb, 1);
    // Fallback = the holder's factory value.
    const fallback = (): number => {
      const f = (factoryNodeParams(model.id, holder) as Record<string, unknown> | undefined)?.[path];
      return typeof f === "number" ? f : range().minDb;
    };
    out.push({
      id: controlId(id, "gain"),
      node: id,
      param: "gain",
      writes: { kind: "node", node: holder, path },
      kind: "continuous",
      get: () => {
        const v = (plan.nodeParams[holder] as Record<string, unknown> | undefined)?.[path];
        return codec().get(typeof v === "number" ? v : fallback());
      },
      set: (v) => {
        ((plan.nodeParams[holder] ??= {}) as Record<string, unknown>)[path] = codec().set(v);
        return true;
      },
    });
  }
  if (isChannel) {
    if (stage.kind === "jack") out.push(inputSwitch("phantom", stage));
    for (const ph of cc?.phases ?? []) out.push(boolControl(ph.key, false));
    if (cc?.hasHpf) out.push(boolControl("hpf", false));
    if (stage.kind === "jack" && stage.hiZ) out.push(inputSwitch("hiZ", stage));
    if (cc?.hasMicStrip) out.push(boolControl("gateOn", false));
    if (cc?.hasMicStrip) out.push(boolControl("compOn", false));
  }
  // EQ ON: channels + MIX + STEREO. Stereo-channel EQ is inert (forced off) at
  // 176.4 / 192 kHz, exactly like the console chip.
  if (isChannel || isMix || id === MAIN_BUS) {
    out.push(boolControl("eqOn", true, () => channelEqUnavailable(id, plan.sampleRate)));
  }
  // A MIX's Pan Link, as the CONSOLE's chip: the unit offers it under BUS Type VARI only, so under
  // FIXED it reads off and a write does nothing. Turning it either way sets every send pan into the
  // MIX to its source's own, as the unit does (`sendPansToSources`).
  if (isMix) {
    const fixed = (): boolean => mixSendLocks(plan, id).busFixed;
    let moved: readonly string[] = [];
    out.push({
      id: controlId(id, "panLink"),
      node: id,
      param: "panLink",
      writes: { kind: "node", path: "panLink" },
      kind: "toggle",
      get: () => (!fixed() && plan.nodeParams[id]?.panLink === true ? 1 : 0),
      set: (v) => {
        moved = [];
        if (fixed()) return false;
        const next = v >= 0.5;
        const was = plan.nodeParams[id]?.panLink === true;
        np().panLink = next;
        if (next !== was) moved = sendPansToSources(plan, id);
        return true;
      },
      alsoKeys: () => moved,
    });
  }
  if (isMon) {
    out.push(boolControl("cueInterrupt", true));
    out.push(boolControl("mono", false));
    out.push(nodeControl("phonesLevel", phonesCodec, PHONES_LEVEL_DEFAULT));
  }
  // The tuning screens' parameters come last, so the console's own controls keep
  // their order in the assignment list and in `listControls`.
  pushDynamics();
  pushGeq();
  // The mirror identity, stamped ONCE over the finished list rather than at each site that
  // builds a control. What a mirror covers is a property of the NODE and the link mode, not of
  // any one parameter, and put at the sites it was the insert effect's alone while
  // `mirrorLinkedPair` was copying the whole node params and every send — so the pair's CH ON,
  // its sends and everything else stayed several decisions and the learn order picked the value.
  //
  // A linked pair is one value for every control but its head amp, which each member keeps
  // its own of, and the PAN, which PAN mode keeps per member: everything else — node params,
  // faders, ONs, send levels — moves together in either mode. So the identity is stamped on
  // what the mirror copies and on nothing else. The head-amp question is asked of the plan KEY
  // a control writes, not of its param token: a COMP's or an EQ band's `gain` is the same
  // token under a scope, and the mirror carries those.
  const primary = pairPrimary(model, id);
  if (primary !== null && primary !== id && isStereoLinkedPair(model, plan, id)) {
    const sharedPan = isBalLinkedPair(model, plan, id);
    for (const c of out) {
      if (c.writes?.kind === "node" && (c.writes.node !== undefined || !pairSharesNodeKey(c.writes.path))) continue;
      if (!sharedPan && c.param === "pan") continue;
      c.mirrorId = controlId(primary, c.param, c.scope);
    }
  }
  return out;
}
