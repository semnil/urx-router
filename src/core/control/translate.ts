import { planOnGrid } from "@urx/device-control/catalog";
// Plan → live-control command translation. Turns the editable parameters a plan
// already holds into concrete vd value-set requests, so the result doubles as a
// dry-run preview (what would be written to hardware) and the payload list for
// the eventual transport. Pure and language-agnostic.
//
// Scope: the PARAMS entries (params.ts) that carry a plan's values; the
// planExternal ones belong to device-setup.ts. Every address emitted for a URX44V
// or a URX22 is a confirmed one. On the URX44 the addresses that are still guesses
// are registered in UNVERIFIED_MAPPINGS below, and a dry-run or write for that
// model carries them.

import type { ConnectionKind, DeviceModel, ModelId } from "../../models/types";
import { parseRef, ref } from "../../models/types";
import type {
  CompParams,
  ConnParams,
  EqBand,
  EqOneKnobBase,
  EqOneKnobParams,
  FxEffectParams,
  GateParams,
  LaneSource,
  Plan,
  SsmcsBand,
  SsmcsParams,
} from "../plan";
import { nameForUnit, incomingConnection, SEND_LEVEL_UNNAMED_DB, SSMCS_INITIAL } from "../plan";
import type { JackSide, NodeParams } from "../plan";
import { connParamContestKey, nodeColorContestKey, nodeParamContestPath } from "../plan-history";
import {
  FX_CHANNEL_NODE_INDEX,
  FX_EFFECT_ARRAY_PARAM,
  FX_EFFECT_TYPE_PARAM,
  fxDescRawToSend,
  fxRowOwners,
  resolveFxEffectType,
  fxParams,
  formatHz,
} from "./fx-effect";
import {
  insertFxEngine,
  insertFxFamilyOf,
  insertFxParamKey,
  insertFxSlotRaw,
  insertFxWritableSlots,
  insertFxDeviceDriven,
  insertFxDriverSlots,
} from "./insert-fx-effect";
import { isFixedConnection, monoPairOf, requiresSource, sendTapWritable } from "../routing";
import { jackGainRange } from "../input-lock";
import {
  GEQ_BANDS,
  SOURCE_GAIN,
  type BusBandTarget,
  type BusSideBandTarget,
  type BusTarget,
  type ChannelBandTarget,
  type ChannelTarget,
  type OutputTarget,
} from "@urx/device-control/catalog";
import { channelOf, mixerChannelOf, sourceTokenOf } from "./input-targets";
import { deviceSetting } from "./device-settings";
import { fxContextSlot, fxEffectOf, fxParameterAt, insertEffectOf, insertParameterAt } from "./effect-setting";
import {
  encodeSetting,
  plannedValue,
  rawOf,
  valueOfRaw,
  type ChannelSettingId,
  type InputSettingId,
  type PackageSetting,
  type PackageValue,
  type ProcessingSettingId,
  type BusBandSettingId,
  type BusSettingId,
  type GeqSettingId,
  type OscillatorSettingId,
  type RecallSafeSettingId,
  type RecorderSettingId,
  type SendSettingId,
} from "./package-setting";
import {
  EQ_TYPE_GEQ,
  EQ_TYPE_OPTIONS,
  EQ_TYPE_PEQ,
  GEQ_BAND_COUNT,
  GEQ_LIMIT_15,
  GEQ_LIMIT_OPTIONS,
  GEQ_LINK_OPTIONS,
  geqLimitRange,
  geqLinkFactory,
  GEQ_STEP_DB,
  geqUnavailable,
} from "../geq";
import type { InsertFxOption, ParamName, ParamSpec } from "./params";
import {
  D_GAIN_SOURCES,
  HI_Z_JACKS,
  MIC_LINE_JACK_BASE,
  BUS_TYPE_OPTIONS,
  BUS_TYPE_VARI,
  COMP_EQ_COMP_FIRST,
  COMP_EQ_OPTIONS,
  COMP_EQ_SSMCS,
  COMP_KNEE_DEFAULT,
  COMP_KNEE_OPTIONS,
  COMP_AUTO_MAKEUP_DRIVEN,
  compDeviceDriven,
  DELAY_FRAME_RATE_DEFAULT,
  DELAY_FRAME_RATE_OPTIONS,
  denormalizeInsertFx,
  EQ_BAND_DEFAULT_FREQ_HZ,
  EQ_ONE_KNOB_LEVEL_MAX,
  EQ_ONE_KNOB_LEVEL_MIN,
  EQ_ONE_KNOB_TYPE_ALL_OPTIONS,
  EQ_ONE_KNOB_TYPE_DEFAULT,
  EQ_Q_DEFAULT,
  EQ_TYPE_HIGH_OPTIONS,
  EQ_TYPE_LOW_OPTIONS,
  EQ_TYPE_SHELVING,
  FX_STEREO_ASSIGN_ON,
  planColorIndex,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  OSC_MODE_OPTIONS,
  OSC_MODE_SINE,
  OUTPUT_INSERT_FX_OPTIONS,
  PAN_BAL_OPTIONS,
  PAN_BAL_PAN,
  paramNameForId,
  PARAMS,
  REC_POINT_DEFAULT,
  REC_POINT_PRE_COMP,
  REC_POINT_PRE_EQ,
  recPointOptionsFor,
  STEREO_ASSIGN_ON_STEREO,
  STEREO_FADER,
  STEREO_ON,
  STEREO_PAN,
} from "./params";
import {
  COMP_RATIO_CH_STEPS,
  COMP_RATIO_FINEST_STEP,
  COMP_RATIO_INF,
  formatCompRatio,
  nearestStepIndex,
} from "./comp-ratio";
import {
  DUCKER_DECAY_FINEST_MS,
  DUCKER_DECAY_STOPS_MS,
  DYN_ATTACK_FINEST_MS,
  DYN_ATTACK_STOPS_MS,
  DYN_HOLD_FINEST_MS,
  DYN_HOLD_STOPS_MS,
  DYN_RELEASE_FINEST_MS,
  DYN_RELEASE_STOPS_MS,
} from "./dyn-time-stops";
import {
  A_GAIN_MAX_DB,
  A_GAIN_MIN_DB,
  attackToVd,
  boolToVd,
  boundRaw,
  burstWidthToVd,
  centiDbToVd,
  clamp,
  D_GAIN_MAX_DB,
  LEVEL_MAX_DB as FADER_MAX_DB,
  LEVEL_MIN_DB as FADER_MIN_DB,
  PAN_MAX as CHANNEL_PAN_MAX,
  PAN_MIN as CHANNEL_PAN_MIN,
  D_GAIN_MIN_DB,
  delayTimeToVd,
  DUCKER_DECAY_MAX_MS,
  DUCKER_DECAY_MIN_MS,
  DYN_ATTACK_MAX_MS,
  DYN_ATTACK_MIN_MS,
  DYN_HOLD_MAX_MS,
  DYN_HOLD_MIN_MS,
  DYN_RATIO_MIN,
  DYN_RELEASE_MAX_MS,
  DYN_RELEASE_MIN_MS,
  EQ_FREQ_MAX_HZ,
  EQ_FREQ_MIN_HZ,
  EQ_GAIN_MAX_DB,
  EQ_GAIN_MIN_DB,
  EQ_Q_MAX,
  EQ_Q_MIN,
  EQ_Q_STOPS,
  eqFreqToVd,
  eqGainToVd,
  freqToVd,
  gainToVd,
  GATE_RANGE_OFF_DB,
  gateRangeToVd,
  holdToVd,
  HPF_FREQ_MAX_HZ,
  HPF_FREQ_MIN_HZ,
  HPF_FREQ_STOPS_HZ,
  hpfFreqLinkWritable,
  levelToVd,
  OSC_LEVEL_MAX_DB,
  OSC_LEVEL_MIN_DB,
  panToVd,
  phonesLevelToVd,
  PORT_REF_NONE,
  qToVd,
  ratioToVd,
  releaseToVd,
  SSMCS_ATTACK_RAW_MAX,
  SSMCS_ATTACK_RAW_MIN,
  SSMCS_COMP_DRIVE_MAX,
  SSMCS_COMP_DRIVE_MIN,
  SSMCS_COMP_INTERNAL_MAX,
  SSMCS_COMP_INTERNAL_MIN,
  SSMCS_EQ_HIGH_FREQ_RAW_MIN,
  SSMCS_EQ_LOW_FREQ_RAW_MAX,
  SSMCS_FREQ_RAW_MAX,
  SSMCS_FREQ_RAW_MIN,
  SSMCS_GAIN_MAX,
  SSMCS_GAIN_MIN,
  SSMCS_MORPHING_MAX,
  SSMCS_MORPHING_MIN,
  SSMCS_Q_RAW_MAX,
  SSMCS_Q_RAW_MIN,
  SSMCS_RATIO_RAW_MAX,
  SSMCS_RATIO_RAW_MIN,
  SSMCS_RELEASE_RAW_MAX,
  SSMCS_RELEASE_RAW_MIN,
  sweetSpotDataToStr,
  tagPortRef,
} from "./vd";

export interface VdCommand {
  /** Catalog parameter this command sets. */
  name: ParamName;
  /** Broker param_id (address first field). */
  paramId: number;
  /** Address x field (0 outside EQ bands). */
  x: number;
  /** Instance index (the address y field). */
  y: number;
  /** Plan-domain value before encoding (dB, pan ±63, or 0/1). */
  planValue: number;
  /**
   * The control package's setting this command writes, where the package owns it (the input stage,
   * K35): the write goes through the package (`deviceWrite`), and `planValue` / `vdValue` are the
   * package's planned value and its encoding of it.
   */
  setting?: PackageSetting;
  /** Encoded broker value. */
  vdValue: number;
  /**
   * The control package's setting a command the router writes itself is read back as, where the
   * package holds that value's rule (a MIX's colour, which the router writes at both instances): at
   * the address the package reads (`readsThrough`) with its `readSetting`, at any other as the raw
   * the unit holds, decoded with the setting's codec. A raw the package reads as an invalid response
   * fails the read at either (`readAddressOf` in client.ts).
   */
  readAs?: { setting: PackageSetting; readsThrough: boolean };
  /**
   * The raw the plan's value stands for exactly, where the control package sends that value on a
   * coarser step than the plan holds it (`vdValue`): an input gain or a ducker level the unit holds
   * between whole dB. A unit holding it holds what the plan says, though no write could put it
   * there (`heldAsAsked`). Absent where the package sends the plan's own raw.
   */
  exact?: number;
  /**
   * Owner node id this command's address belongs to (the node a scoped readback
   * would re-read, or whose plan slot a direct-apply writes). Stamped by
   * planToCommands; used to build the device-follow address→node index. Undefined
   * for global, non-node addresses (e.g. sample rate).
   */
  node?: string;
  /**
   * The node-parameter key this command's VALUE came from, `null` where the emit supplied it
   * and ABSENT where nothing recorded one. Present only under `planToCommandOrigins`, which is
   * the only reader; a spread carries it, so the shared-address collapse keeps it.
   */
  origin?: string | null;
  /**
   * Owner nodes whose command for this SAME address carried a DIFFERENT value and
   * was dropped in favour of this one (the last-wins collapse in
   * collapseSharedAddrs). Absent on every command of a plan with no shared
   * address, which is every plan the screens can author.
   */
  shadowed?: string[];
  /**
   * Commands that must be re-sent TOGETHER, in emit order, whenever any one of
   * them differs — because writing an earlier member resets the later ones on the
   * device. Order alone is enough for a full send; it is not enough for the
   * converge loop, which re-sends only what still differs and would otherwise
   * re-arm the reset it is trying to settle (see sendConverging).
   */
  group?: string;
  /**
   * Where the unit acts on this command's value only when it changes, and an earlier member of its
   * `group` can move what that value acts on while the unit still holds it (the EQ 1-knob's Level,
   * after its base curve; the base curve, after the ON or the type that replaces it): the members
   * whose write calls for this one, and the raw written to the same address just before this value
   * when one of them went out earlier in the same send, so that the value is a change. Live sync
   * sends such a command whenever one of `after` went out ahead of it, even where the unit already
   * holds its value.
   */
  resend?: { after: readonly ParamName[]; lead?: number };
}

function encodeValue(encoding: ParamSpec["encoding"], planValue: number): number {
  switch (encoding) {
    case "level":
      return levelToVd(planValue);
    case "gain":
      return gainToVd(planValue);
    case "pan":
      return panToVd(planValue);
    case "freq":
      return freqToVd(planValue);
    case "enum":
      return planValue;
    case "eqFreq":
      return eqFreqToVd(planValue);
    case "q":
      return qToVd(planValue);
    case "eqGain":
      return eqGainToVd(planValue);
    case "centiDb":
      return centiDbToVd(planValue);
    case "gateRange":
      return gateRangeToVd(planValue);
    case "delayTime":
      return delayTimeToVd(planValue);
    case "phonesLevel":
      return phonesLevelToVd(planValue);
    case "burstWidth":
      return burstWidthToVd(planValue);
    case "attackTime":
      return attackToVd(planValue);
    case "holdTime":
      return holdToVd(planValue);
    case "releaseTime":
      return releaseToVd(planValue);
    case "ratio":
      return ratioToVd(planValue);
    case "portRef":
      return planValue;
    case "portRefTagged":
      return tagPortRef(planValue);
    case "insertFx":
      return denormalizeInsertFx(planValue);
    case "bool":
      return boolToVd(planValue !== 0);
    case "raw":
      return planValue;
  }
}

// Build a command for an explicit param id (used where the id is not a fixed
// registry entry: the stereo-channel block and the per-channel D.Gain).
function rawCommand(
  name: ParamName,
  paramId: number,
  encoding: ParamSpec["encoding"],
  y: number,
  planValue: number,
): VdCommand {
  const vdValue = encodeValue(encoding, planValue);
  return stampOrigin({ name, paramId, x: 0, y, planValue, vdValue }, planValue);
}

/**
 * Where the value a command carries came from, recorded AS the command is built — the one
 * moment both are in hand. Off by default; `planToCommandOrigins` turns it on for one
 * synchronous emit.
 *
 * The reading is not the order of the reads alone. A command is built from a value that was
 * just read, so a FRESH read is that command's key when the two agree — and they can disagree,
 * where an enum resolves an out-of-range number to its own default, which is a value the plan
 * did not supply. A read already spent is reused only for a command carrying the SAME value,
 * which is the shape of a loop sending one value to every linked instance. Anything else is a
 * value the emit supplied itself.
 *
 * Losing track is a third answer, not the second: a command with no `origin` field at all never
 * went through here, and the caller treats that as a value it cannot vouch for rather than as
 * one nobody supplied.
 */
let originCursor: {
  fresh?: { name: string; value: unknown };
  previous?: { name: ParamName; planValue: number; origin: string | null };
} | null = null;

function stampOrigin(command: VdCommand, planValue: number): VdCommand {
  if (!originCursor) return command;
  const fresh = originCursor.fresh;
  originCursor.fresh = undefined;
  let origin: string | null = null;
  if (fresh !== undefined) {
    // A read the emit has not spent yet is this command's: the value is read immediately before
    // the command carrying it is built, and the cursor is cleared at every build, so nothing
    // else can be between them.
    //
    // What the command carries need NOT be what the key holds. The emit inverts (the SSMCS
    // COMP / EQ switches send ON as 0), rounds, and clamps to a range, and every one of those
    // is the value going out under that key — requiring the two to be equal called a document's
    // own SSMCS switch a value nobody chose. The plan holding NOTHING there is the one case
    // that names no key: the emit asks before it decides whether to send one, and then supplies
    // the value itself. That case is a fail-safe rather than a working rule — no command on any
    // model is built right after such a read — and what stands behind it is the contract test,
    // which refuses a command called the emit's own that a leaf can move.
    origin = fresh.value === undefined ? null : fresh.name;
  } else {
    // No read of its own. One value going to every linked instance is a run of commands with
    // the SAME parameter and the same value, so only the one immediately before it can lend a
    // name — matching on the value alone would attribute a value the emit supplies itself to
    // whichever parameter had last been read carrying the same value.
    const before = originCursor.previous;
    origin = before && before.name === command.name && before.planValue === planValue ? before.origin : null;
  }
  originCursor.previous = { name: command.name, planValue, origin };
  return { ...command, origin };
}

function command(name: ParamName, y: number, planValue: number): VdCommand {
  const spec = PARAMS[name];
  return rawCommand(name, spec.id, spec.encoding, y, planValue);
}

/**
 * `cmd` written through the control package as `id` at `target`: its plan and raw values become the
 * package's planned value for `value` and the package's encoding of it (whole dB for a gain).
 */
function viaPackage(
  cmd: VdCommand,
  model: DeviceModel,
  id: InputSettingId,
  target: PackageSetting["target"],
  value: number | boolean,
): VdCommand {
  const planned = plannedValue({ model: model.id, id, target }, value) as number | boolean;
  const planValue = typeof planned === "boolean" ? (planned ? 1 : 0) : planned;
  return withExact(cmd, { ...cmd, planValue, vdValue: rawOf(id, planned), setting: { model: model.id, id, target } });
}

/** `sent`, carrying the raw `cmd` held before the package planned it where the two differ. */
function withExact(cmd: VdCommand, sent: VdCommand): VdCommand {
  return sent.vdValue === cmd.vdValue ? sent : { ...sent, exact: cmd.vdValue };
}

/**
 * Whether a unit holding `held` at `c`'s address holds what the plan asks there: the raw `c` sends,
 * or — where the control package sends the plan's value on a coarser step — the plan's value
 * exactly, which the unit can hold and no write can put there. A plan read off such a unit asks
 * for nothing, and an edit away from that value is a difference again.
 */
export function heldAsAsked(c: Pick<VdCommand, "vdValue" | "exact">, held: number | undefined): boolean {
  return held === c.vdValue || (c.exact !== undefined && held === c.exact);
}

/** The raw a command of a plan read off the unit stands for: what the unit held at its address. */
export const heldRawOf = (c: Pick<VdCommand, "vdValue" | "exact">): number => c.exact ?? c.vdValue;

/**
 * `cmd` written through the control package as the channel setting `id` of the channel node
 * `nodeId`, `value` in the package's own terms: its raw value becomes the package's encoding of the
 * value the package plans for it (a number on its grid, a tie rounding down; a switch or a token as
 * it is), and a number the package plans becomes its plan value. The router's own bound runs before
 * this (`value` is in range); a node the package numbers no channel for keeps `cmd` as it is.
 */
function viaChannel(
  cmd: VdCommand,
  model: DeviceModel,
  id: ChannelSettingId,
  nodeId: string,
  value: PackageValue,
  side?: "left" | "right",
): VdCommand {
  const channel = mixerChannelOf(nodeId);
  const setting: PackageSetting = { model: model.id, id, target: side ? { channel, side } : { channel } };
  const planned = plannedValue(setting, value);
  const planValue = typeof planned === "number" ? planned : cmd.planValue;
  return withExact(cmd, { ...cmd, planValue, vdValue: encodeSetting(setting, planned), setting });
}

/** `viaChannel` for a command whose raw value the router has already chosen from the setting's own
 *  menu (an ON, a choice, a Rec Point stage): the value is that raw's, by the package's codec. */
function viaChannelRaw(cmd: VdCommand, model: DeviceModel, id: ChannelSettingId, nodeId: string): VdCommand {
  const value = valueOfRaw({ model: model.id, id, target: { channel: mixerChannelOf(nodeId) } }, cmd.vdValue);
  return viaChannel(cmd, model, id, nodeId, value);
}

/** The channel processing commands the control package writes (K35 "Channel processing"), by the
 *  router's command name: the package's setting for each, and for an SSMCS EQ band its band. The
 *  input EQ's bands are named by the band the command's address belongs to (`processingSetting`). */
const PROCESSING: Partial<Record<ParamName, { id: ProcessingSettingId; band?: "low" | "mid" | "high" }>> = {
  COMP_EQ_TYPE: { id: "channel.processing-mode" },
  HPF_ON: { id: "channel.hpf.on" },
  HPF_FREQ: { id: "channel.hpf.frequency" },
  GATE_ON: { id: "channel.gate.on" },
  GATE_THRESHOLD: { id: "channel.gate.threshold" },
  GATE_RANGE: { id: "channel.gate.range" },
  GATE_ATTACK: { id: "channel.gate.attack" },
  GATE_HOLD: { id: "channel.gate.hold" },
  GATE_DECAY: { id: "channel.gate.decay" },
  COMP_ON: { id: "channel.comp.on" },
  COMP_THRESHOLD: { id: "channel.comp.threshold" },
  COMP_RATIO: { id: "channel.comp.ratio" },
  COMP_ATTACK: { id: "channel.comp.attack" },
  COMP_RELEASE: { id: "channel.comp.release" },
  COMP_GAIN: { id: "channel.comp.gain" },
  COMP_KNEE: { id: "channel.comp.knee" },
  COMP_AUTO_MAKEUP: { id: "channel.comp.auto-makeup" },
  COMP_ONE_KNOB: { id: "channel.comp.one-knob.on" },
  COMP_ONE_KNOB_LEVEL: { id: "channel.comp.one-knob.level" },
  EQ_ON: { id: "channel.eq.on" },
  STEREO_CH_EQ_ON: { id: "channel.eq.on" },
  EQ_BAND_ON: { id: "channel.eq.band.on" },
  EQ_BAND_TYPE: { id: "channel.eq.band.type" },
  EQ_BAND_Q: { id: "channel.eq.band.q" },
  EQ_BAND_FREQ: { id: "channel.eq.band.frequency" },
  EQ_BAND_GAIN: { id: "channel.eq.band.gain" },
  EQ_ONE_KNOB_ON: { id: "channel.eq.one-knob.on" },
  EQ_ONE_KNOB_TYPE: { id: "channel.eq.one-knob.type" },
  EQ_ONE_KNOB_LEVEL: { id: "channel.eq.one-knob.level" },
  EQ_ONE_KNOB_BASE_GAIN: { id: "channel.eq.one-knob.base-gain" },
  SSMCS_ON: { id: "channel.ssmcs.on" },
  SSMCS_COMP_DRIVE: { id: "channel.ssmcs.comp-drive" },
  SSMCS_MORPHING: { id: "channel.ssmcs.morphing" },
  SSMCS_OUT_GAIN: { id: "channel.ssmcs.output-gain" },
  SSMCS_COMP_ON: { id: "channel.ssmcs.comp.on" },
  SSMCS_COMP_ATTACK: { id: "channel.ssmcs.comp.attack" },
  SSMCS_COMP_RELEASE: { id: "channel.ssmcs.comp.release" },
  SSMCS_COMP_RATIO: { id: "channel.ssmcs.comp.ratio" },
  SSMCS_COMP_KNEE: { id: "channel.ssmcs.comp.knee" },
  SSMCS_COMP_THRESHOLD: { id: "channel.ssmcs.internal-threshold" },
  SSMCS_COMP_MAKEUP: { id: "channel.ssmcs.internal-makeup" },
  SSMCS_SC_ON: { id: "channel.ssmcs.sidechain.on" },
  SSMCS_SC_Q: { id: "channel.ssmcs.sidechain.q" },
  SSMCS_SC_FREQ: { id: "channel.ssmcs.sidechain.frequency" },
  SSMCS_SC_GAIN: { id: "channel.ssmcs.sidechain.gain" },
  SSMCS_EQ_ON: { id: "channel.ssmcs.eq.on" },
  SSMCS_EQ_LOW_ON: { id: "channel.ssmcs.eq.band.on", band: "low" },
  SSMCS_EQ_LOW_FREQ: { id: "channel.ssmcs.eq.band.frequency", band: "low" },
  SSMCS_EQ_LOW_GAIN: { id: "channel.ssmcs.eq.band.gain", band: "low" },
  SSMCS_EQ_MID_ON: { id: "channel.ssmcs.eq.band.on", band: "mid" },
  SSMCS_EQ_MID_Q: { id: "channel.ssmcs.eq.band.q", band: "mid" },
  SSMCS_EQ_MID_FREQ: { id: "channel.ssmcs.eq.band.frequency", band: "mid" },
  SSMCS_EQ_MID_GAIN: { id: "channel.ssmcs.eq.band.gain", band: "mid" },
  SSMCS_EQ_HIGH_ON: { id: "channel.ssmcs.eq.band.on", band: "high" },
  SSMCS_EQ_HIGH_FREQ: { id: "channel.ssmcs.eq.band.frequency", band: "high" },
  SSMCS_EQ_HIGH_GAIN: { id: "channel.ssmcs.eq.band.gain", band: "high" },
  DUCKER_ON: { id: "channel.ducker.on" },
  DUCKER_THRESHOLD: { id: "channel.ducker.threshold" },
  DUCKER_RANGE: { id: "channel.ducker.range" },
  DUCKER_ATTACK: { id: "channel.ducker.attack" },
  DUCKER_DECAY: { id: "channel.ducker.decay" },
  DUCKER_SRC: { id: "channel.ducker.key-source" },
};

/** The package's band token for the input EQ band `name`. */
const PACKAGE_EQ_BAND: Record<(typeof EQ_BAND_NAMES)[number], string> = {
  low: "low",
  lowMid: "low-mid",
  highMid: "high-mid",
  high: "high",
};

/** The package setting a channel processing command of `channel` writes; throws for a command
 *  outside the family. `eq` is the channel's input EQ, whose band a band command's address names. */
export function processingSetting(
  model: DeviceModel,
  cmd: VdCommand,
  channel: number,
  eq?: EqControl | null,
): PackageSetting {
  const entry = PROCESSING[cmd.name];
  if (!entry) throw new Error(`${cmd.name} is no channel processing command`);
  if (entry.band) return { model: model.id, id: entry.id, target: { channel, band: entry.band } };
  const base = cmd.name === "EQ_ONE_KNOB_BASE_GAIN";
  if (!base && !cmd.name.startsWith("EQ_BAND_")) return { model: model.id, id: entry.id, target: { channel } };
  const band = base
    ? oneKnobBaseBand(eq, cmd.paramId)
    : eq?.bands.find((b) => [b.on, b.type, b.q, b.freq, b.gain].includes(cmd.paramId));
  if (!band) throw new Error(`${cmd.name} ${cmd.paramId} is no band of channel ${channel}'s EQ`);
  return { model: model.id, id: entry.id, target: { channel, band: PACKAGE_EQ_BAND[band.name] } as ChannelBandTarget };
}

/** The control package's token for each bus node it addresses (K35 "Sends and buses"). */
const BUS_TOKEN: Partial<Record<string, BusTarget["bus"]>> = {
  "bus.stereo": "stereo",
  "bus.mix1": "mix-1",
  "bus.mix2": "mix-2",
  "bus.fx1": "fx-1",
  "bus.fx2": "fx-2",
  "bus.stream": "stream",
  "bus.mon1": "monitor-1",
  "bus.mon2": "monitor-2",
};

/** The MIX buses, whose name and colour the router writes at both instances: one write there does not
 *  move the other, so the control package writes neither. */
const PAIRED_IDENTITY = new Set(["bus.mix1", "bus.mix2"]);

/** Whether the control package addresses the bus node `busId`. */
export const packageBus = (busId: string): boolean => BUS_TOKEN[busId] !== undefined;

/** The package setting `id` of the bus node `busId`; throws for a node the package addresses no bus
 *  for. */
export function busSetting(model: Pick<DeviceModel, "id">, busId: string, id: BusSettingId): PackageSetting {
  const bus = BUS_TOKEN[busId];
  if (!bus) throw new Error(`${busId} is no bus the control package addresses`);
  return { model: model.id, id, target: { bus } };
}

/**
 * The control package's name setting at name address `y` of `nodeId`: a mixer channel's at each of
 * its addresses, read and written; a bus's the package addresses at its first address, read there,
 * and written there except a MIX's, which the router writes at both addresses itself. Undefined for
 * any other address — a bus's second, which follows the first on the unit or is the router's own.
 */
export function nameSettingAt(
  model: DeviceModel,
  nodeId: string,
  y: number,
): { read: PackageSetting; write?: PackageSetting } | undefined {
  const channel = channelOf(nodeId);
  if (channel !== undefined) {
    const setting: PackageSetting = { model: model.id, id: "channel.name", target: { channel } };
    return { read: setting, write: setting };
  }
  if (!BUS_TOKEN[nodeId] || y !== nameControl(model, nodeId)?.instances[0]) return undefined;
  const setting = busSetting(model, nodeId, "bus.name");
  return PAIRED_IDENTITY.has(nodeId) ? { read: setting } : { read: setting, write: setting };
}

/** The y axis of each MONITOR node, and the PHONES output whose level the node's knob drives:
 *  PHONES 1 ↔ MONITOR 1 = y0, PHONES 2 ↔ MONITOR 2 = y1. */
const MONITOR_Y: Readonly<Record<string, number>> = { "bus.mon1": 0, "bus.mon2": 1 };
const PHONES_OF: Readonly<Record<string, OutputTarget["output"]>> = { "bus.mon1": "phones-1", "bus.mon2": "phones-2" };

/** The control package's PHONES level setting of the MONITOR node `nodeId`, or undefined for any other node. */
export function phonesLevelSetting(model: Pick<DeviceModel, "id">, nodeId: string): PackageSetting | undefined {
  const output = PHONES_OF[nodeId];
  return output === undefined ? undefined : { model: model.id, id: "output.level", target: { output } };
}

/** An output PEQ band field's package setting, by the band control's field. */
const OUTPUT_BAND_SETTING: Record<"on" | "type" | "q" | "freq" | "gain", BusBandSettingId> = {
  on: "bus.peq.band.on",
  type: "bus.peq.band.type",
  q: "bus.peq.band.q",
  freq: "bus.peq.band.frequency",
  gain: "bus.peq.band.gain",
};

/** The STREAMING delay's package settings, by parameter id. */
const DELAY_SETTING: Readonly<Record<number, BusSettingId>> = {
  [PARAMS.STREAM_DELAY_ON.id]: "bus.delay.on",
  [PARAMS.STREAM_DELAY_TIME.id]: "bus.delay.time",
  [PARAMS.STREAM_DELAY_FRAME_RATE.id]: "bus.delay.frame-rate",
};

/**
 * The control package's setting an output address of the bus node `nodeId` holds (K35 "Outputs and
 * monitoring"): an output bus's EQ Type, EQ ON, 4-band PEQ band or EQ 1-knob at its first instance —
 * a MIX's second follows the first on the unit, so the package writes the first alone and the second
 * holds none — the STREAMING delay, and a MONITOR's MONO, CUE interrupt and PHONES level at the
 * monitor's y. Undefined for every other address: the Flex12GEQ bank, the output routing and the
 * CUE stay the router's own, and the bus controls of the sends' family name their setting themselves
 * (`busSetting`).
 */
export function outputSettingAt(
  model: Pick<DeviceModel, "id">,
  nodeId: string,
  paramId: number,
  y: number,
  x = 0,
): PackageSetting | undefined {
  const bus = BUS_TOKEN[nodeId];
  if (!bus) return undefined;
  const of = (id: BusSettingId): PackageSetting => ({ model: model.id, id, target: { bus } });
  const geq = geqSettingAt(model, nodeId, paramId, x, y);
  if (geq) return geq;
  const monitorY = MONITOR_Y[nodeId];
  if (monitorY !== undefined) {
    if (y !== monitorY) return undefined;
    if (paramId === PARAMS.MONITOR_MONO.id) return of("bus.mono");
    if (paramId === PARAMS.MONITOR_CUE_INTERRUPT.id) return of("bus.cue-interrupt");
    return paramId === PARAMS.PHONES_LEVEL.id ? phonesLevelSetting(model, nodeId) : undefined;
  }
  if (nodeId === "bus.stream") {
    const id = DELAY_SETTING[paramId];
    return id === undefined || y !== 0 ? undefined : of(id);
  }
  const eq = busEqOn(nodeId);
  if (!eq || y !== eq.instances[0]) return undefined;
  if (paramId === busGeq(nodeId)?.type.param) return of("bus.eq.type");
  if (paramId === eq.param) return of("bus.eq.on");
  const knob = eqOneKnobFrom(eq.param, eq.instances);
  if (paramId === knob.on) return of("bus.peq.one-knob.on");
  if (paramId === knob.type) return of("bus.peq.one-knob.type");
  if (paramId === knob.level) return of("bus.peq.one-knob.level");
  const base = knob.base.indexOf(paramId);
  if (base >= 0) {
    const target: BusBandTarget = { bus, band: PACKAGE_EQ_BAND[EQ_BAND_NAMES[base]!] as BusBandTarget["band"] };
    return { model: model.id, id: "bus.peq.one-knob.base-gain", target };
  }
  for (const band of eqBandsFrom(eq.param, eq.instances).bands) {
    const field = (["on", "type", "q", "freq", "gain"] as const).find((f) => band[f] === paramId);
    if (field === undefined) continue;
    const target: BusBandTarget = { bus, band: PACKAGE_EQ_BAND[band.name] as BusBandTarget["band"] };
    return { model: model.id, id: OUTPUT_BAND_SETTING[field], target };
  }
  return undefined;
}

/**
 * The control package's Flex12GEQ setting at an address of the bus node `nodeId`, or undefined where it holds none:
 * the Link at the bus's first instance, and at each side's instance the [GEQ] button, the Limit and a band's gain —
 * STEREO's band on x, a MIX's on its own parameter.
 */
function geqSettingAt(
  model: Pick<DeviceModel, "id">,
  nodeId: string,
  paramId: number,
  x: number,
  y: number,
): PackageSetting | undefined {
  const bus = BUS_TOKEN[nodeId];
  const geq = busGeq(nodeId);
  if (!bus || !geq) return undefined;
  if (paramId === geq.link.param)
    return y === geq.sides[0] && x === 0 ? { model: model.id, id: "bus.geq.link", target: { bus } } : undefined;
  const s = geq.sides.indexOf(y);
  if (s < 0) return undefined;
  const side = s === 0 ? "left" : "right";
  const of = (id: GeqSettingId): PackageSetting => ({ model: model.id, id, target: { bus, side } });
  if (paramId === geq.on.param) return x === 0 ? of("bus.geq.on") : undefined;
  if (paramId === geq.limit.param) return x === 0 ? of("bus.geq.limit") : undefined;
  const band =
    nodeId === "bus.stereo" ? (paramId === geq.band(0).param ? x : -1) : x === 0 ? paramId - geq.band(0).param : -1;
  if (band < 0 || band >= GEQ_BANDS.length) return undefined;
  const target: BusSideBandTarget = { bus, side, band: GEQ_BANDS[band]! };
  return { model: model.id, id: "bus.geq.gain", target };
}

/** `cmd`, an output command of the bus node `nodeId`, written through the control package
 *  (`outputSettingAt`); throws for an address the package holds no output setting at. */
function viaOutput(cmd: VdCommand, model: DeviceModel, nodeId: string): VdCommand {
  const setting = outputSettingAt(model, nodeId, cmd.paramId, cmd.y, cmd.x);
  if (!setting) throw new Error(`${cmd.name} ${cmd.paramId}:${cmd.y} is no output setting of ${nodeId}`);
  return viaPackageRaw(cmd, setting);
}

/** Puts each command `out` holds from `first` on, the output commands of the bus node `nodeId`,
 *  through the control package (`viaOutput`). */
function wrapOutput(out: VdCommand[], first: number, model: DeviceModel, nodeId: string): void {
  for (let i = first; i < out.length; i++) out[i] = viaOutput(out[i]!, model, nodeId);
}

/** The control package's setting `id` of the microSD recorder, which is device-wide. */
export const recorderSetting = (model: Pick<DeviceModel, "id">, id: RecorderSettingId): PackageSetting => ({
  model: model.id,
  id,
  target: {},
});

/** The package setting `id` of the send from `sourceId` — a mixer channel, by its number, or an FX
 *  return — to the bus node `busId`. */
export function sendSetting(model: DeviceModel, sourceId: string, busId: string, id: SendSettingId): PackageSetting {
  const fx = fxChannelIndex(sourceId);
  const source = fx === null ? `channel-${mixerChannelOf(sourceId)}` : `fx-${fx + 1}`;
  const destination = BUS_TOKEN[busId];
  if (!destination) throw new Error(`${busId} is no bus the control package addresses`);
  return { model: model.id, id, target: { source, destination } };
}

/** Each processing command name the package writes, by its address on a channel — every one but
 *  the input EQ's bands and 1-knob, whose addresses follow the channel's EQ (`processingSettingAt`),
 *  and the SSMCS internal values, which keep their own read (`SsmcsInternalSetting`). Built on first
 *  use, as the internal values are declared further down. */
let processingAt: ReadonlyMap<number, ParamName> | undefined;
const processingNameAt = (paramId: number): ParamName | undefined =>
  (processingAt ??= new Map(
    (Object.keys(PROCESSING) as ParamName[])
      .filter((name) => !/^EQ_(BAND|ONE_KNOB)_/.test(name) && !SSMCS_INTERNAL_SETTINGS.some((s) => s.name === name))
      .map((name) => [PARAMS[name].id, name]),
  )).get(paramId);

/**
 * The package setting a channel processing address of `nodeId` holds — a mixer channel, or a ducker
 * node for the stereo channel it hangs under — or undefined for an address outside the family. The
 * address is the unit's whichever bank the channel's mode selects, so a read can take the bank the
 * unit is on; the SSMCS internal values are outside, as they keep their own read.
 */
export function processingSettingAt(model: DeviceModel, nodeId: string, paramId: number): PackageSetting | undefined {
  const node = model.nodes.find((n) => n.id === nodeId);
  // Every ducker hangs under a stereo channel (`attachTo`; the model build holds it).
  const owner = node?.kind === "ducker" ? node.attachTo! : nodeId;
  const channel = channelOf(owner);
  if (channel === undefined) return undefined;
  const eq = inputEq(model, owner, COMP_EQ_COMP_FIRST);
  const band = eq?.bands.find((b) => [b.on, b.type, b.q, b.freq, b.gain].includes(paramId));
  if (band) {
    const field = (["on", "type", "q", "freq", "gain"] as const).find((f) => band[f] === paramId)!;
    const name = `EQ_BAND_${{ on: "ON", type: "TYPE", q: "Q", freq: "FREQ", gain: "GAIN" }[field]}` as ParamName;
    return processingSetting(model, { name, paramId } as VdCommand, channel, eq);
  }
  const ok = eqOneKnob(model, owner, COMP_EQ_COMP_FIRST);
  const knob: ParamName | undefined =
    paramId === ok?.on
      ? "EQ_ONE_KNOB_ON"
      : paramId === ok?.type
        ? "EQ_ONE_KNOB_TYPE"
        : paramId === ok?.level
          ? "EQ_ONE_KNOB_LEVEL"
          : ok?.base.includes(paramId)
            ? "EQ_ONE_KNOB_BASE_GAIN"
            : undefined;
  const name = knob ?? processingNameAt(paramId);
  return name === undefined ? undefined : processingSetting(model, { name, paramId } as VdCommand, channel, eq);
}

/** Puts each channel processing command `out` holds from `first` on through the control package,
 *  for `channel` (`eq`: its input EQ, which names a band command's band). */
function wrapProcessing(
  out: VdCommand[],
  first: number,
  model: DeviceModel,
  channel: number,
  eq?: EqControl | null,
): void {
  for (let i = first; i < out.length; i++) {
    const cmd = out[i]!;
    // A basic channel control the block emits beside its processing already carries its setting.
    if (!cmd.setting) out[i] = viaPackageRaw(cmd, processingSetting(model, cmd, channel, eq));
  }
}

/** `cmd` written through the control package as `setting`: the raw the router chose, read by the
 *  package's codec, planned and encoded back — the router's own raw where it is on the package's
 *  grid, the package's rounding of it (a tie going down) where it is not. Throws for a raw the
 *  package does not read as a value of the setting. */
function viaPackageRaw(cmd: VdCommand, setting: PackageSetting): VdCommand {
  const value = valueOfRaw(setting, cmd.vdValue);
  return withExact(cmd, { ...cmd, vdValue: encodeSetting(setting, plannedValue(setting, value)), setting });
}

/** A channel fader level in the package's terms, inside the router's bound: below the lowest real
 *  level the fader is at -inf, as the router has always sent it. */
const faderValue = (db: number): PackageValue => (db < FADER_MIN_DB ? "-inf" : clamp(db, FADER_MIN_DB, FADER_MAX_DB));

/** True for a stereo mixer-channel node id (e.g. "ch_5_6"). */
export function isStereoChannel(nodeId: string): boolean {
  return /^ch_\d+_\d+$/.test(nodeId);
}

/**
 * One polarity-invert (Ф) toggle. Mono channels have a single one; a stereo
 * channel has two independent ones (its L and R sides).
 */
export interface PhaseToggle {
  name: ParamName;
  /** The NodeParams field this toggle reads/writes. */
  key: "phase" | "phaseL" | "phaseR";
  param: number;
  y: number;
  /** "" for a mono channel; "L" / "R" for the two sides of a stereo channel. */
  side: "" | "L" | "R";
}

/**
 * One channel-strip section ON toggle (GATE / COMP / EQ). The broker polarity is
 * mixed, so `onValue` is the raw value that means ON (OFF is its complement).
 */
export interface SectionToggle {
  name: ParamName;
  /** The NodeParams field this toggle reads/writes. */
  key: "gateOn" | "compOn" | "eqOn";
  param: number;
  /** Instance index (the address y field). */
  y: number;
  /** Raw broker value that means ON (the SSMCS comp/eq bank is inverted, so 0). */
  onValue: 0 | 1;
}

export interface ChannelControl {
  fader: number;
  on: number;
  /** → STEREO bus assign ON (post-fader). Distinct from `on` (the channel master). */
  stereoOn: number;
  pan: number;
  /** Rec Point (record / direct-out tap): mono param 137 (input axis), stereo 264. */
  recPoint: number;
  y: number;
  hasHpf: boolean;
  /** A MONO IN channel: its strip carries the dynamics (GATE / COMP->EQ / SSMCS) and the
   *  COMP/EQ type. Its input stage is the jack or source it reads (`inputStageOf`). */
  hasMicStrip: boolean;
  /** Polarity invert: one toggle on a mono channel, two (L/R) on a stereo one. */
  phases: PhaseToggle[];
}

// Stereo channels are indexed by their position among the model's stereo
// channels (which shifts with the mono count). The map is built once per model.
const stereoIndexCache = new WeakMap<DeviceModel, Map<string, number>>();
export function stereoIndexMap(model: DeviceModel): Map<string, number> {
  let map = stereoIndexCache.get(model);
  if (!map) {
    map = new Map();
    let i = 0;
    for (const n of model.nodes) if (n.kind === "channel" && isStereoChannel(n.id)) map.set(n.id, i++);
    stereoIndexCache.set(model, map);
  }
  return map;
}

/**
 * Resolve everything live control needs for a channel node, in one place:
 * fader / ON / pan device params + instance index and whether it has an HPF.
 * Mono channels use 139/140/141/25 at the input index and a single phase (24);
 * stereo channels use the separate 266/267/268 block at the stereo index,
 * independent L/R phase (211/212), and no HPF or MONO IN strip. A channel's input
 * stage is not here: it is the jack or source the channel reads (`inputStageOf`).
 * Null for non-channels.
 */
export function channelControl(model: DeviceModel, nodeId: string): ChannelControl | null {
  if (isStereoChannel(nodeId)) {
    const si = stereoIndexMap(model).get(nodeId);
    if (si === undefined) return null;
    return {
      fader: STEREO_FADER,
      on: STEREO_ON,
      stereoOn: STEREO_ASSIGN_ON_STEREO,
      pan: STEREO_PAN,
      recPoint: PARAMS.REC_POINT_STEREO.id,
      y: si,
      hasHpf: false,
      hasMicStrip: false,
      // Stereo channels invert L and R independently (params 211 / 212).
      phases: [
        { name: "PHASE_L", key: "phaseL", param: PARAMS.PHASE_L.id, y: si, side: "L" },
        { name: "PHASE_R", key: "phaseR", param: PARAMS.PHASE_R.id, y: si, side: "R" },
      ],
    };
  }
  const mono = /^ch(\d+)$/.exec(nodeId);
  if (!mono) return null;
  const y = Number(mono[1]) - 1;
  return {
    fader: PARAMS.CH_FADER.id,
    on: PARAMS.CH_ON.id,
    stereoOn: PARAMS.STEREO_ASSIGN_ON.id,
    pan: PARAMS.CH_PAN.id,
    recPoint: PARAMS.REC_POINT.id,
    y,
    hasHpf: true,
    hasMicStrip: true,
    phases: [{ name: "PHASE", key: "phase", param: PARAMS.PHASE.id, y, side: "" }],
  };
}

/** What a channel's input stage is under the plan's source wire: one jack of a MIC/LINE
 *  input node (its index is the y of the analog input-stage params), a digital source's
 *  D.Gain address, or nothing — no source, or a source with no input stage. */
export type InputStage =
  | { kind: "jack"; node: string; side: JackSide; jack: number; hiZ: boolean }
  | { kind: "digital"; node: string; param: number; instances: readonly number[] }
  | { kind: "none" };

/** The input stage a channel reads. A mono channel on a MIC/LINE node reads the jack its
 *  input slot's parity names (odd slot = the node's second jack), as the source select
 *  writes it; a stereo channel reads the side asked for. */
export function inputStageOf(model: DeviceModel, plan: Plan, channelId: string, side: JackSide = "L"): InputStage {
  const conn = incomingConnection(plan, ref(channelId, "in"), "source");
  if (!conn) return { kind: "none" };
  const source = parseRef(conn.from).nodeId;
  if (!inputPorts(source)) return { kind: "none" };
  const base = MIC_LINE_JACK_BASE[source];
  if (base !== undefined) {
    let read: JackSide = side;
    if (!isStereoChannel(channelId)) {
      const slots = channelInputSlots(model, channelId);
      if (!slots) return { kind: "none" };
      read = slots[0] & 1 ? "R" : "L";
    }
    const jack = base + (read === "R" ? 1 : 0);
    return { kind: "jack", node: source, side: read, jack, hiZ: (HI_Z_JACKS[model.id] ?? []).includes(jack) };
  }
  const address = D_GAIN_SOURCES[source];
  if (address && model.nodes.some((n) => n.id === source)) {
    return { kind: "digital", node: source, param: address.id, instances: address.instances };
  }
  return { kind: "none" };
}

/** The input-stage holders some channel reads: the sides of each MIC/LINE node and the
 *  digital sources. A stereo channel on a MIC/LINE node reads both of its jacks. */
export interface InputReadSet {
  jacks: Map<string, Set<JackSide>>;
  sources: Set<string>;
}
export function inputStageReadSet(model: DeviceModel, plan: Plan): InputReadSet {
  const set: InputReadSet = { jacks: new Map(), sources: new Set() };
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const sides: JackSide[] = isStereoChannel(n.id) ? ["L", "R"] : ["L"];
    for (const side of sides) {
      const stage = inputStageOf(model, plan, n.id, side);
      if (stage.kind === "jack") {
        const read = set.jacks.get(stage.node) ?? new Set<JackSide>();
        read.add(stage.side);
        set.jacks.set(stage.node, read);
      } else if (stage.kind === "digital") set.sources.add(stage.node);
    }
  }
  return set;
}

/** The channels that read one holder — a MIC/LINE node's side, or a digital source — each
 *  with the side it reads on when it is a stereo channel. */
export function inputStageReaders(
  model: DeviceModel,
  plan: Plan,
  holder: string,
  side?: JackSide,
): Array<{ channel: string; side?: JackSide }> {
  const out: Array<{ channel: string; side?: JackSide }> = [];
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const stereo = isStereoChannel(n.id);
    for (const s of stereo ? (["L", "R"] as const) : (["L"] as const)) {
      const stage = inputStageOf(model, plan, n.id, s);
      if (stage.kind === "none" || stage.node !== holder) continue;
      if (stage.kind === "jack" && side !== undefined && stage.side !== side) continue;
      out.push(stereo && stage.kind === "jack" ? { channel: n.id, side: stage.side } : { channel: n.id });
      if (stage.kind === "digital") break;
    }
  }
  return out;
}

/** Ids of the model's selectable input nodes — those with a physical port map (INPUT_PORTS). */
export function selectableInputIds(model: DeviceModel): string[] {
  return model.nodes.filter((n) => n.kind === "input" && inputPorts(n.id)).map((n) => n.id);
}

/**
 * Channel-strip section ON toggles (GATE / COMP / EQ) for a channel. MONO IN
 * channels have all three; GATE is type-independent (param 28) but COMP and EQ
 * swap param banks with the COMP/EQ type — COMP->EQ uses 34/44 (1 = on), SSMCS
 * uses 94/106 (0 = on). Stereo channels have only EQ (213). Empty for non-channels.
 */
export function channelSections(model: DeviceModel, nodeId: string, compEqType: number): SectionToggle[] {
  const cc = channelControl(model, nodeId);
  if (!cc) return [];
  if (isStereoChannel(nodeId)) {
    return [{ name: "STEREO_CH_EQ_ON", key: "eqOn", param: PARAMS.STEREO_CH_EQ_ON.id, y: cc.y, onValue: 1 }];
  }
  const ssmcs = compEqType === COMP_EQ_SSMCS;
  return [
    { name: "GATE_ON", key: "gateOn", param: PARAMS.GATE_ON.id, y: cc.y, onValue: 1 },
    ssmcs
      ? { name: "SSMCS_COMP_ON", key: "compOn", param: PARAMS.SSMCS_COMP_ON.id, y: cc.y, onValue: 0 }
      : { name: "COMP_ON", key: "compOn", param: PARAMS.COMP_ON.id, y: cc.y, onValue: 1 },
    ssmcs
      ? { name: "SSMCS_EQ_ON", key: "eqOn", param: PARAMS.SSMCS_EQ_ON.id, y: cc.y, onValue: 0 }
      : { name: "EQ_ON", key: "eqOn", param: PARAMS.EQ_ON.id, y: cc.y, onValue: 1 },
  ];
}

/**
 * A CH → bus send. `level`/`pan`/`on` are instance lists (a MIX send's L and R slots, of which the
 * emit writes the L one and the unit moves the R one; an FX send is a single mono send and has no
 * pan). `tap` is the PRE/POST param.
 */
export interface SendControl {
  y: number;
  level: number[];
  pan: number[];
  on: number[];
  /** PRE/POST tap param (single L slot; the device links R). Every send has one. */
  tap: number;
}

// CH → MIX sends are laid out as 12-param stereo-bus blocks (L slot + R slot, 6
// params each: level/pan/on at offsets 0/1/2, PRE/POST at offset 5 in the L slot
// only). Mono channels use a block based at 146 (y = input index); stereo
// channels a parallel block at 273 (y = stereo index).
const MIX_SEND_BASE_MONO = 146;
const MIX_SEND_BASE_STEREO = 273;
const MIX_SEND_STRIDE = 12;
const MIX_SEND_BUS_INDEX: Record<string, number> = { "bus.mix1": 0, "bus.mix2": 1 };

// CH → FX sends are 4-param mono blocks: PRE/POST tap at +0, level at +1, on at
// +3 (no pan). Mono channels base at 193 (y = input index); stereo channels at
// 320 (y = stereo index).
const FX_SEND_BASE_MONO = 193;
const FX_SEND_BASE_STEREO = 320;
const FX_SEND_STRIDE = 4;
const FX_SEND_BUS_INDEX = FX_CHANNEL_NODE_INDEX;

// FX channel → MIX sends. Each MIX is a 10-param block (L slot + R slot, 5 params
// each: PRE/POST tap / level / BAL / on at offsets 0/1/2/3, +4 unused). y = FX
// channel index (the FX bus index, fx1 = 0 / fx2 = 1). L/R are device-linked
// (writing the L slot propagates to R), so every one of them is written once, on the L slot, as a
// CH → MIX send's is.
const FXCH_MIX_SEND_BASE = 342;
const FXCH_MIX_SEND_STRIDE = 10; // per MIX bus
const FXCH_MIX_SLOT_STRIDE = 5; // L slot → R slot

/** FX channel instance index (y) for its master fader / BAL / MIX sends, or null
 *  if the node is not an FX channel. FX channels are send sources whose MIX sends
 *  and STEREO main path live outside channelControl (they are buses, not channels);
 *  their instance index is the FX bus index. */
export function fxChannelIndex(nodeId: string): number | null {
  const y = FX_SEND_BUS_INDEX[nodeId];
  return y === undefined ? null : y;
}

/** Send params for a CH/FX-channel → MIX/FX-bus pair, or null if not such a send. */
export function sendControl(model: DeviceModel, channelId: string, busId: string): SendControl | null {
  // FX channel → MIX sends (the FX channels are buses, not channels). The send
  // to STEREO is the fixed main path (FX_CHANNEL_FADER), handled separately.
  const fxY = fxChannelIndex(channelId);
  if (fxY !== null) {
    const mixIndex = MIX_SEND_BUS_INDEX[busId];
    if (mixIndex === undefined) return null;
    const l = FXCH_MIX_SEND_BASE + FXCH_MIX_SEND_STRIDE * mixIndex;
    const r = l + FXCH_MIX_SLOT_STRIDE;
    return { y: fxY, level: [l + 1, r + 1], pan: [l + 2, r + 2], on: [l + 3, r + 3], tap: l };
  }
  const cc = channelControl(model, channelId);
  if (!cc) return null;
  const stereo = isStereoChannel(channelId);
  const mixIndex = MIX_SEND_BUS_INDEX[busId];
  if (mixIndex !== undefined) {
    const base = (stereo ? MIX_SEND_BASE_STEREO : MIX_SEND_BASE_MONO) + MIX_SEND_STRIDE * mixIndex;
    return { y: cc.y, level: [base, base + 6], pan: [base + 1, base + 7], on: [base + 2, base + 8], tap: base + 5 };
  }
  const fxIndex = FX_SEND_BUS_INDEX[busId];
  if (fxIndex !== undefined) {
    const base = (stereo ? FX_SEND_BASE_STEREO : FX_SEND_BASE_MONO) + FX_SEND_STRIDE * fxIndex;
    // PRE/POST tap at base+0 (single mono send, no pan). Read back, never written:
    // the broker publishes max_value 0 for it (see sendTapWritable).
    return { y: cc.y, level: [base + 1], pan: [], on: [base + 3], tap: base };
  }
  return null;
}

/** A bus output fader: which param and the linked instances it has; the emit writes the first, and
 *  the unit moves the rest. */
export interface BusFader {
  name: ParamName;
  param: number;
  instances: number[];
}

// MIX bus output faders share param 674 (level_gain, out axis); each stereo MIX
// occupies an L/R instance pair the device keeps linked. STEREO has its own
// single master fader (581).
export const MIX_FADER_INSTANCES: Record<string, number[]> = {
  "bus.mix1": [0, 1],
  "bus.mix2": [2, 3],
};

/** Output fader for a bus node (STEREO master / MIX), or null if it has none. */
export function busFader(nodeId: string): BusFader | null {
  if (nodeId === "bus.stereo") {
    return { name: "STEREO_MASTER_FADER", param: PARAMS.STEREO_MASTER_FADER.id, instances: [0] };
  }
  const mix = MIX_FADER_INSTANCES[nodeId];
  return mix ? { name: "OUT_FADER", param: PARAMS.OUT_FADER.id, instances: mix } : null;
}

/** Output master balance / pan for a bus node: STEREO master (583, single) or a
 *  MIX bus (676, L/R-linked per MIX), mirroring the fader's instances. Null for
 *  buses with no master balance (FX / monitor / stream / osc). */
export function busBalance(nodeId: string): BusFader | null {
  if (nodeId === "bus.stereo") {
    return { name: "STEREO_MASTER_BAL", param: PARAMS.STEREO_MASTER_BAL.id, instances: [0] };
  }
  const mix = MIX_FADER_INSTANCES[nodeId];
  return mix ? { name: "OUT_MASTER_BAL", param: PARAMS.OUT_MASTER_BAL.id, instances: mix } : null;
}

/** Master ON param/instances for a bus channel: STEREO master (582), a MIX bus
 *  (OUT_MASTER_ON 675, L/R-linked per MIX), or an FX return (FX_CHANNEL_ON, one
 *  instance per FX; the canonical FX-bus ordering), or null for buses with none. */
export function busMasterOn(nodeId: string): { name: ParamName; param: number; instances: number[] } | null {
  if (nodeId === "bus.stereo") {
    return { name: "STEREO_MASTER_ON", param: PARAMS.STEREO_MASTER_ON.id, instances: [0] };
  }
  const mix = MIX_FADER_INSTANCES[nodeId];
  if (mix) return { name: "OUT_MASTER_ON", param: PARAMS.OUT_MASTER_ON.id, instances: mix };
  const fx = FX_SEND_BUS_INDEX[nodeId];
  return fx === undefined ? null : { name: "FX_CHANNEL_ON", param: PARAMS.FX_CHANNEL_ON.id, instances: [fx] };
}

/** EQ-ON param/instances for an output bus: STEREO (498) or MIX (591, L/R-linked). */
export function busEqOn(nodeId: string): { name: ParamName; param: number; instances: number[] } | null {
  if (nodeId === "bus.stereo") {
    return { name: "STEREO_EQ_ON", param: PARAMS.STEREO_EQ_ON.id, instances: [0] };
  }
  const mix = MIX_FADER_INSTANCES[nodeId];
  return mix ? { name: "OUT_EQ_ON", param: PARAMS.OUT_EQ_ON.id, instances: mix } : null;
}

// CH SETTING per-node identity (color + name) shares one addressing scheme: the
// same node kinds carry it on the same instances, only the param id differs by
// attribute. `nodeIdentity` resolves a node to its kind + instances once; color
// and name then pick their param from that kind. Nodes the device does not give
// a CH SETTING (monitor / OSC) resolve to null, so neither attribute is ever
// written to a guessed address.
// Mono and stereo input channels carry their CH SETTING on different blocks: a
// mono channel on the input slot (params 18/20), a stereo channel on the stereo
// index (params 206/208) — the same split the fader/pan block uses (139.. vs
// 266..). So they resolve to distinct identity kinds with different instances.
// On URX22, stereo identity indices 0..3 address CH3/4, CH5/6, CH7/8 and CH9/10.
type IdentityKind = "stereo" | "stream" | "fx" | "mix" | "monoChannel" | "stereoChannel";
function nodeIdentity(model: DeviceModel, nodeId: string): { kind: IdentityKind; instances: number[] } | null {
  if (nodeId === "bus.stereo") return { kind: "stereo", instances: [0] };
  if (nodeId === "bus.stream") return { kind: "stream", instances: [0, 1] };
  // FX is one instance per FX (FX1 = y0, FX2 = y1), reusing the canonical FX-bus
  // ordering rather than a second copy of it.
  const fx = FX_SEND_BUS_INDEX[nodeId];
  if (fx !== undefined) return { kind: "fx", instances: [fx] };
  const mix = MIX_FADER_INSTANCES[nodeId];
  if (mix) return { kind: "mix", instances: mix };
  if (isStereoChannel(nodeId)) {
    const si = stereoIndexMap(model).get(nodeId);
    return si === undefined ? null : { kind: "stereoChannel", instances: [si] };
  }
  const slots = channelInputSlots(model, nodeId);
  return slots ? { kind: "monoChannel", instances: slots } : null;
}

const COLOR_PARAM: Record<IdentityKind, { name: ParamName; param: number }> = {
  stereo: { name: "STEREO_COLOR", param: PARAMS.STEREO_COLOR.id },
  stream: { name: "STREAM_COLOR", param: PARAMS.STREAM_COLOR.id },
  fx: { name: "FX_COLOR", param: PARAMS.FX_COLOR.id },
  mix: { name: "MIX_COLOR", param: PARAMS.MIX_COLOR.id },
  monoChannel: { name: "CH_COLOR", param: PARAMS.CH_COLOR.id },
  stereoChannel: { name: "STEREO_CH_COLOR", param: PARAMS.STEREO_CH_COLOR.id },
};
// Name param ids per kind. These are string-valued (the broker stores them as a
// JSON string), so they live outside the numeric PARAMS catalog and are written
// via the string IPC (vdSetStr) rather than as VdCommands.
const NAME_PARAM: Record<IdentityKind, number> = {
  stereo: 494,
  stream: 702,
  fx: 333,
  mix: 584,
  monoChannel: 18,
  stereoChannel: 206,
};

/** CH SETTING color param/instances for a colorable node (input channels +
 *  STEREO / MIX / FX / STREAMING buses), or null when the device has none. */
export function colorControl(
  model: DeviceModel,
  nodeId: string,
): { name: ParamName; param: number; instances: number[] } | null {
  const id = nodeIdentity(model, nodeId);
  return id ? { ...COLOR_PARAM[id.kind], instances: id.instances } : null;
}

/** CH SETTING name param/instances for a nameable node (same node set as color);
 *  null when the device has no name for it. The value is a string (vdSetStr). */
export function nameControl(model: DeviceModel, nodeId: string): { param: number; instances: number[] } | null {
  const id = nodeIdentity(model, nodeId);
  return id ? { param: NAME_PARAM[id.kind], instances: id.instances } : null;
}

/** One band of a 4-band PEQ: the param ids for each of its values. */
export interface EqBandControl {
  /** 0..3 (LOW / LOW-MID / HIGH-MID / HIGH). */
  index: number;
  name: "low" | "lowMid" | "highMid" | "high";
  on: number;
  /** Filter-type param, or null for the fixed-peaking mid bands. */
  type: number | null;
  q: number;
  freq: number;
  gain: number;
}

/** A 4-band PEQ (input channel or output bus): its bands and the instances each value writes. */
export interface EqControl {
  bands: EqBandControl[];
  instances: number[];
}

/** The four bands, in device order. Exported because every surface that shows a band needs
 *  the same names and the same "which of them carry a filter type" rule. */
export const EQ_BAND_NAMES = ["low", "lowMid", "highMid", "high"] as const;
/** Only LOW and HIGH carry a selectable filter type; the two mid bands are fixed peaking
 *  and the device rejects a type write to them (response_code 400). */
export const eqBandHasType = (index: number): boolean => index === 0 || index === 3;
// Each PEQ band is a 5-param block (on / type / Q / freq / gain) and the first
// band sits 5 params after the EQ-ON anchor. Only the LOW and HIGH bands carry a
// selectable filter type; the two mid bands are fixed peaking.
const EQ_BAND_BASE_OFFSET = 5;
const EQ_BAND_STRIDE = 5;

// Build the four bands from the EQ-ON anchor param (band1 sits 5 params later).
function eqBandsFrom(eqOnParam: number, instances: number[]): EqControl {
  const base = eqOnParam + EQ_BAND_BASE_OFFSET;
  const bands = EQ_BAND_NAMES.map((name, i): EqBandControl => {
    const b = base + EQ_BAND_STRIDE * i;
    return { index: i, name, on: b, type: eqBandHasType(i) ? b + 1 : null, q: b + 2, freq: b + 3, gain: b + 4 };
  });
  return { bands, instances };
}

/**
 * Resolve an output bus 4-band PEQ, or null if the node has none. Reuses the
 * EQ-ON anchor (busEqOn): the band block starts 5 params later on the same
 * instances — STEREO a single slot (498→503), MIX the L/R-linked out pair
 * (591→596), whose first the emit writes and the unit moves the second with.
 */
export function outputEq(nodeId: string): EqControl | null {
  const eq = busEqOn(nodeId);
  return eq ? eqBandsFrom(eq.param, eq.instances) : null;
}

/** One Flex12GEQ number of a bus: the catalog entry that names it and its param id. */
interface GeqParamRef {
  name: ParamName;
  param: number;
}

/**
 * An output bus's Flex12GEQ addresses (core/geq.ts holds the plan's side of it). `sides` are the
 * bus's L / R instances, which every per-side number is addressed at; the link moves both instances
 * together and is written at L. `typeAt` is where the EQ Type lives: STEREO has one, at its L
 * instance alone, and a MIX one per side, the two moving together. `band(x)` is where band x lives: STEREO keeps the
 * band on x of one param, a MIX gives each band a param of its own. It refuses a band outside the
 * 31: a MIX's band ids run on into other parameters' (669 is not a band), so an index taken from a
 * document must never reach an address unchecked.
 */
export interface GeqControl {
  type: GeqParamRef;
  typeAt: readonly number[];
  on: GeqParamRef;
  link: GeqParamRef;
  limit: GeqParamRef;
  band: (x: number) => { name: ParamName; param: number; x: number };
  sides: readonly [number, number];
}

export function busGeq(nodeId: string): GeqControl | null {
  if (nodeId === "bus.stereo")
    return {
      type: { name: "STEREO_EQ_TYPE", param: PARAMS.STEREO_EQ_TYPE.id },
      typeAt: [0],
      on: { name: "STEREO_GEQ_ON", param: PARAMS.STEREO_GEQ_ON.id },
      link: { name: "STEREO_GEQ_LINK", param: PARAMS.STEREO_GEQ_LINK.id },
      limit: { name: "STEREO_GEQ_LIMIT", param: PARAMS.STEREO_GEQ_LIMIT.id },
      band: (x) => ({ name: "STEREO_GEQ_BAND", param: PARAMS.STEREO_GEQ_BAND.id, x: geqBandIndex(x) }),
      sides: [0, 1],
    };
  const mix = MIX_FADER_INSTANCES[nodeId];
  if (!mix) return null;
  return {
    type: { name: "OUT_EQ_TYPE", param: PARAMS.OUT_EQ_TYPE.id },
    typeAt: [mix[0], mix[1]],
    on: { name: "OUT_GEQ_ON", param: PARAMS.OUT_GEQ_ON.id },
    link: { name: "OUT_GEQ_LINK", param: PARAMS.OUT_GEQ_LINK.id },
    limit: { name: "OUT_GEQ_LIMIT", param: PARAMS.OUT_GEQ_LIMIT.id },
    band: (x) => ({ name: "OUT_GEQ_BAND", param: PARAMS.OUT_GEQ_BAND.id + geqBandIndex(x), x: 0 }),
    sides: [mix[0], mix[1]],
  };
}

/** A Flex12GEQ band's key on the tuning screen: `band0` (20 Hz) … `band30` (20 kHz). */
export type GeqFieldKey = `band${number}`;

/** A band index, refused unless it names one of the 31. */
function geqBandIndex(x: number): number {
  if (!Number.isInteger(x) || x < 0 || x >= GEQ_BAND_COUNT)
    throw new RangeError(`GEQ band ${x} is outside 0..${GEQ_BAND_COUNT - 1}`);
  return x;
}

/** Whether a band of this bus takes a write over the link. STEREO's take one only at x 0 (20 Hz):
 *  the other thirty answer 400 whatever the value, so the plan holds them, the emit leaves them
 *  out, and they are read and followed instead. */
export function geqBandWritable(nodeId: string, x: number): boolean {
  return nodeId !== "bus.stereo" || x === 0;
}

/**
 * Resolve an input channel 4-band PEQ, or null if it has none. Shares the
 * output structure (band block 5 params after the EQ-ON anchor): mono COMP->EQ
 * mode anchors at EQ_ON 44 (→49), stereo channels at STEREO_CH_EQ_ON 213 (→218).
 * SSMCS mode has no 4-band PEQ (the morphing strip replaces it), so it returns
 * null.
 */
export function inputEq(model: DeviceModel, nodeId: string, compEqType: number): EqControl | null {
  // A mono channel in SSMCS mode has no 4-band PEQ (the morphing strip replaces
  // it); stereo channels always do. Take the EQ-ON anchor from channelSections.
  if (compEqType === COMP_EQ_SSMCS && !isStereoChannel(nodeId)) return null;
  const eqSec = channelSections(model, nodeId, compEqType).find((s) => s.key === "eqOn");
  return eqSec ? eqBandsFrom(eqSec.param, [eqSec.y]) : null;
}

/** Whether this node has a 4-band PEQ at all. Distinct from the CONSOLE's `hasEq`, which is
 *  also true for a mono channel in SSMCS mode — that EQ is the morphing strip's, not this
 *  one. `inputEq`/`outputEq` already answer per node kind; this is the pair of them. */
export function hasEq(model: DeviceModel, nodeId: string, compEqType: number): boolean {
  return (inputEq(model, nodeId, compEqType) ?? outputEq(nodeId)) !== null;
}

/** EQ 1-knob params for an EQ (input channel or output bus): ON / TYPE / LEVEL sit
 *  2 / 3 / 4 params after the EQ-ON anchor, and the base curve's band gains in a second
 *  band bank laid out as the first, 25 params after it. */
export interface EqOneKnobControl {
  on: number;
  type: number;
  level: number;
  /** The base curve's gain param per band, in `EQ_BAND_NAMES` order. */
  base: number[];
  instances: number[];
}

const EQ_ONE_KNOB_BASE_OFFSET = 25;
/** Where a band's gain sits in its 5-param block (on / type / Q / freq / gain). */
const EQ_BAND_GAIN_SLOT = 4;

/** The band of `eq` whose 1-knob base gain sits at `paramId`: the base bank repeats the band
 *  bank's layout, `EQ_ONE_KNOB_BASE_OFFSET - EQ_BAND_BASE_OFFSET` params further on. */
function oneKnobBaseBand(eq: EqControl | null | undefined, paramId: number): EqBandControl | undefined {
  return eq?.bands.find((b) => b.gain + EQ_ONE_KNOB_BASE_OFFSET - EQ_BAND_BASE_OFFSET === paramId);
}

function eqOneKnobFrom(eqOnParam: number, instances: number[]): EqOneKnobControl {
  const b = eqOnParam + 2;
  const base = EQ_BAND_NAMES.map(
    (_, i) => eqOnParam + EQ_ONE_KNOB_BASE_OFFSET + EQ_BAND_STRIDE * i + EQ_BAND_GAIN_SLOT,
  );
  return { on: b, type: b + 1, level: b + 2, base, instances };
}

/** Resolve the EQ 1-knob for a node, or null if it has no EQ (e.g. a mono channel
 *  in SSMCS mode). Reuses the same EQ-ON anchor as inputEq/outputEq. */
export function eqOneKnob(model: DeviceModel, nodeId: string, compEqType: number): EqOneKnobControl | null {
  const out = busEqOn(nodeId);
  if (out) return eqOneKnobFrom(out.param, out.instances);
  if (compEqType === COMP_EQ_SSMCS && !isStereoChannel(nodeId)) return null;
  const eqSec = channelSections(model, nodeId, compEqType).find((s) => s.key === "eqOn");
  return eqSec ? eqOneKnobFrom(eqSec.param, [eqSec.y]) : null;
}

/** One slider value of a tuning screen's parameters: its catalog name + plan-domain
 *  range. GATE/COMP/DUCKER details and the 4-band PEQ's per-band values all take this
 *  shape, so the screens render them the same way. */
export interface DynField {
  /** The GateParams / CompParams / EqBand sub-field this controls, or one of the SSMCS
   *  keys the descriptor flattens its nested sub-objects onto. */
  key: keyof GateParams | keyof CompParams | keyof EqBand | SsmcsFieldKey | InsertFxFieldKey | FxFieldKey | GeqFieldKey;
  /** The catalog row the numeric writer emits this value through. Absent for the SSMCS
   *  strip, whose commands are built from the plan's own nested shape
   *  (`pushSsmcsCommands`) rather than from a field table — a name here would be a
   *  second spelling of the same address that nothing reads and nothing checks. */
  name?: ParamName;
  min: number;
  max: number;
  step: number;
  /** Device default in plan units, shown before a fetch. */
  def: number;
  /** How the number reads. `raw` = a broker integer whose display goes through a
   *  device curve, so the surface printing it supplies the text; `formatDyn` prints
   *  the integer itself, which is right for the one SSMCS value that has no unit. A
   *  time names which of the unit's time readouts it takes (`TimeReadout`). `dbWhole` is a
   *  level on the 1 dB grid, printed in whole dB; `db` a finer one, printed to one decimal. */
  unit: "db" | "dbWhole" | TimeReadout | "ratio" | "hz" | "q" | "raw";
  /** Slider positions for a value the device sweeps logarithmically (an EQ band
   *  frequency spans three decades, which a linear slider cannot resolve at the
   *  bottom). Absent = the slider carries the value itself. */
  logSteps?: number;
  /** The values the control stops on, where they are neither a linear grid nor a
   *  logarithmic one — the compressor Ratio ladder, whose spacing widens in stages
   *  across its range, and the GATE / COMP / DUCKER time values. The position is an
   *  index into this table, and `step` (the table's narrowest spacing) does not reach
   *  the control. */
  steps?: readonly number[];
  /** The plan can hold this field's value between two of `steps`, so an arrow press or a
   *  wheel notch turns from the held value rather than from the position the slider shows
   *  (`stopStep`), and the write sends the held value rather than the stop nearest it. */
  heldOffStops?: true;
  /** Step the device's push-and-turn fine mode uses for this value, where it is
   *  finer than `step`. Among the dynamics values only the COMP gain row has one,
   *  so this is not a class rule and must not be inferred from the unit. */
  fineStep?: number;
  /** How far one arrow press or wheel notch moves the value, where that is further than
   *  `step` — the unit's encoder click on a value held to a finer grid. The finer part is
   *  kept. Absent = the turn is one `step`. */
  turnStep?: number;
}

/** A field `pushDynCommands` can emit. The writer reads `name`, so requiring it here
 *  is what keeps a nameless field (the SSMCS ones) out of that path at compile time
 *  instead of through a runtime branch nothing could ever reach. */
export type EmittedDynField = DynField & { name: ParamName };

/** The SSMCS-only value keys, which no plan sub-object of its own is named after: the
 *  descriptor flattens `ssmcs` and `ssmcs.sc` onto one record, so the side-chain
 *  filter's three values are prefixed to keep them apart from the compressor's. */
export type SsmcsFieldKey = "compDrive" | "morphing" | "outGain" | "scQ" | "scFreq" | "scGain";

/** An insert-FX engine value, named by the FAMILY and the SLOT it occupies. Those values
 *  live in `insertFxParams` keyed the same way rather than in a sub-object of their own, so
 *  there is no parameter name to borrow — and the same slot means a different parameter
 *  under each family, which is why the family is part of the key rather than resolved from
 *  the plan when the value is written. A row can outlive the family it was built for: a
 *  device follow can replace the effect while a slider is under the pointer, and the drag
 *  goes on firing at the row that is already detached. With the family in the key, that
 *  write lands in the outgoing family's parked values — where a selector change would have
 *  parked them anyway — instead of under the incoming family's slot of the same number,
 *  which is a different parameter on a different scale. */
export type InsertFxFieldKey = `ifx:${string}:${number}`;

/** An FX-channel effect value, named by the PLAN KEY it is stored under.
 *
 *  Not the family and the slot an insert-FX value takes. The two delay types are both
 *  family `delay` and both put the delay time on slot 6, so that spelling would name two
 *  different parameters with one key — they accept different RANGES, and a Mono time handed
 *  to a Ping Pong descriptor is clamped at the unit while the plan goes on showing the value
 *  it was set to. The catalogue's own keys already carry a family name exactly where two
 *  families collide (`revxHpf` / `revr3Hpf` / `delayHpf`, `delay` / `pingPongDelay`) and
 *  share one where the parameter really is one (`reverbTime` is slot 7 of both reverbs), so
 *  they are unique and they mean the right thing. The keys are the params map's, which is
 *  every value the FX EFFECT screen edits.
 *
 *  The purpose is `InsertFxFieldKey`'s: a device follow can replace the effect while a knob
 *  is under the pointer, and the drag goes on firing at a row that is already detached —
 *  keyed this way that write lands under the outgoing family's own name instead of under
 *  the incoming family's parameter of the same slot. */
export type FxFieldKey = `fx:${string}`;

const SSMCS_SC_PREFIX = /^sc[A-Z]/;

/** Whether a flattened SSMCS key belongs to the side-chain filter rather than the
 *  compressor — which is what decides the sub-object a read and a write go to. */
export const isSsmcsScKey = (key: string): boolean => key === "scOn" || SSMCS_SC_PREFIX.test(key);

/**
 * The plan key a flattened SSMCS key is stored under.
 *
 * Only the screen sees the prefixed spelling; the plan, the writer and a control id all
 * know these as `on` / `q` / `freq` / `gain` under `sc`. Stating the translation once is
 * what this exists for — spelled out per call site, the MIDI catalog translated it for
 * the control ID and not for the plan key, so a mapped side-chain Q wrote `ssmcs.sc.scQ`.
 * Nothing reads that key: the value never reached the wire, the screen never moved, and
 * `get` read the same private key back, so the controller's feedback confirmed it.
 */
export function ssmcsPlanKey(key: string): string {
  if (key === "scOn") return "on";
  return SSMCS_SC_PREFIX.test(key) ? key[2].toLowerCase() + key.slice(3) : key;
}

// GATE detail (29-33) and COMP detail (35-40, the COMP->EQ comp bank). Ranges and
// defaults in plan units (dB / ms / N:1); the broker bounds come from the encoders.
// The COMP knee (37) is a separate enum dropdown, not a slider, so it is not here.
// Every time value offers the stops the unit's own control stops on (dyn-time-stops.ts):
// one attack table for GATE, COMP and DUCKER, and one for GATE decay and COMP release.
const GATE_FIELDS: EmittedDynField[] = [
  { key: "threshold", name: "GATE_THRESHOLD", min: -72, max: 0, step: 1, def: -50, unit: "dbWhole" },
  { key: "range", name: "GATE_RANGE", min: GATE_RANGE_OFF_DB, max: 0, step: 1, def: -56, unit: "dbWhole" },
  {
    key: "attack",
    name: "GATE_ATTACK",
    min: DYN_ATTACK_MIN_MS,
    max: DYN_ATTACK_MAX_MS,
    step: DYN_ATTACK_FINEST_MS,
    def: 20.17,
    unit: "attack",
    steps: DYN_ATTACK_STOPS_MS,
  },
  {
    key: "hold",
    name: "GATE_HOLD",
    min: DYN_HOLD_MIN_MS,
    max: DYN_HOLD_MAX_MS,
    step: DYN_HOLD_FINEST_MS,
    def: 15.3,
    unit: "hold",
    steps: DYN_HOLD_STOPS_MS,
  },
  {
    key: "decay",
    name: "GATE_DECAY",
    min: DYN_RELEASE_MIN_MS,
    max: DYN_RELEASE_MAX_MS,
    step: DYN_RELEASE_FINEST_MS,
    def: 150.2,
    unit: "release",
    steps: DYN_RELEASE_STOPS_MS,
  },
];
// The channel COMP's Ratio (`36`) offers the stops the unit's own control stops on, ending at
// the one it writes INF:1 for. The finest spacing on the ladder is 0.05, below 4.00:1.
const COMP_FIELDS: EmittedDynField[] = [
  { key: "threshold", name: "COMP_THRESHOLD", min: -54, max: 0, step: 1, def: -18, unit: "dbWhole" },
  {
    key: "ratio",
    name: "COMP_RATIO",
    min: DYN_RATIO_MIN,
    max: COMP_RATIO_INF,
    step: COMP_RATIO_FINEST_STEP,
    def: 3,
    unit: "ratio",
    steps: COMP_RATIO_CH_STEPS,
  },
  { key: "gain", name: "COMP_GAIN", min: 0, max: 18, step: 0.5, def: 2, unit: "db", fineStep: 0.1 },
  {
    key: "attack",
    name: "COMP_ATTACK",
    min: DYN_ATTACK_MIN_MS,
    max: DYN_ATTACK_MAX_MS,
    step: DYN_ATTACK_FINEST_MS,
    def: 34.58,
    unit: "attack",
    steps: DYN_ATTACK_STOPS_MS,
  },
  {
    key: "release",
    name: "COMP_RELEASE",
    min: DYN_RELEASE_MIN_MS,
    max: DYN_RELEASE_MAX_MS,
    step: DYN_RELEASE_FINEST_MS,
    def: 218,
    unit: "release",
    steps: DYN_RELEASE_STOPS_MS,
  },
];

/**
 * One band of the 4-band PEQ, in the order the unit's own screen reads it (Q, Freq, Gain).
 * The set depends on the filter type only in which of them the device reads — a pass filter
 * reads neither Q nor gain (a high-pass draws the same at any Q) and a shelf reads no Q — so
 * every band offers all three and the screen locks the rest. The gain carries the 0.1 dB
 * push-and-turn fine grid, one of the two values on the unit confirmed to have one.
 */
export function eqBandFields(index: number): EmittedDynField[] {
  return [
    // The knob's stops, 0.03 apart at the narrowest. A scene can hold a Q between two of them.
    {
      key: "q",
      name: "EQ_BAND_Q",
      min: EQ_Q_MIN,
      max: EQ_Q_MAX,
      step: 0.03,
      def: EQ_Q_DEFAULT,
      unit: "q",
      steps: EQ_Q_STOPS,
      heldOffStops: true,
    },
    {
      key: "freq",
      name: "EQ_BAND_FREQ",
      min: EQ_FREQ_MIN_HZ,
      max: EQ_FREQ_MAX_HZ,
      step: 1,
      def: EQ_BAND_DEFAULT_FREQ_HZ[index],
      unit: "hz",
      // Three decades: a linear slider resolves nothing at the bottom of them.
      logSteps: 1000,
    },
    {
      key: "gain",
      name: "EQ_BAND_GAIN",
      min: EQ_GAIN_MIN_DB,
      max: EQ_GAIN_MAX_DB,
      step: 0.5,
      def: 0,
      unit: "db",
      fineStep: 0.1,
    },
  ];
}

/**
 * The SSMCS strip's slider fields, in the order the unit's own screens read them.
 *
 * Every value is the RAW broker integer, which is also the device's own grid — one
 * slider step is one detent, so none of these needs `logSteps` even where the device
 * curve is logarithmic. What that costs is the display: a raw number says nothing, so
 * the screen supplies the text through `fieldText` and the unit is `raw`.
 *
 * `SSMCS_INITIAL` is the factory capture, so a field's default and a fresh channel's
 * value are one fact rather than two. That is also why these are functions rather than
 * constants: `plan.ts` reaches this module through `constraints.ts`, so a constant here
 * would be built while `SSMCS_INITIAL` is still undefined.
 */
export const ssmcsMainFields = (): DynField[] => [
  {
    key: "compDrive",
    min: SSMCS_COMP_DRIVE_MIN,
    max: SSMCS_COMP_DRIVE_MAX,
    step: 1,
    def: SSMCS_INITIAL.compDrive,
    unit: "raw",
  },
  {
    key: "morphing",
    min: SSMCS_MORPHING_MIN,
    max: SSMCS_MORPHING_MAX,
    step: 1,
    def: SSMCS_INITIAL.morphing,
    unit: "raw",
  },
  { key: "outGain", min: SSMCS_GAIN_MIN, max: SSMCS_GAIN_MAX, step: 1, def: SSMCS_INITIAL.outGain, unit: "raw" },
];

export const ssmcsCompFields = (): DynField[] => [
  {
    key: "attack",
    min: SSMCS_ATTACK_RAW_MIN,
    max: SSMCS_ATTACK_RAW_MAX,
    step: 1,
    def: SSMCS_INITIAL.comp.attack,
    unit: "raw",
  },
  {
    key: "release",
    min: SSMCS_RELEASE_RAW_MIN,
    max: SSMCS_RELEASE_RAW_MAX,
    step: 1,
    def: SSMCS_INITIAL.comp.release,
    unit: "raw",
  },
  {
    key: "ratio",
    min: SSMCS_RATIO_RAW_MIN,
    max: SSMCS_RATIO_RAW_MAX,
    step: 1,
    def: SSMCS_INITIAL.comp.ratio,
    unit: "raw",
  },
  { key: "scQ", min: SSMCS_Q_RAW_MIN, max: SSMCS_Q_RAW_MAX, step: 1, def: SSMCS_INITIAL.sc.q, unit: "raw" },
  { key: "scFreq", min: SSMCS_FREQ_RAW_MIN, max: SSMCS_FREQ_RAW_MAX, step: 1, def: SSMCS_INITIAL.sc.freq, unit: "raw" },
  { key: "scGain", min: SSMCS_GAIN_MIN, max: SSMCS_GAIN_MAX, step: 1, def: SSMCS_INITIAL.sc.gain, unit: "raw" },
];

/** The three SSMCS EQ bands, in the order the screen offers them. */
export const SSMCS_EQ_BAND_NAMES = ["low", "mid", "high"] as const;
export type SsmcsEqBandName = (typeof SSMCS_EQ_BAND_NAMES)[number];

/** Whether a band reads a Q at all: MID is peaking, LOW and HIGH are shelves with no Q
 *  parameter on the device. The Q row is still offered on all three (locked on the
 *  shelves), so the panel keeps one height across the three bands. */
export const ssmcsEqBandHasQ = (band: SsmcsEqBandName): boolean => band === "mid";

/** One SSMCS EQ band's fields. The frequency range is the band's own — LOW stops at
 *  1 kHz and HIGH starts near 500 Hz — which is why this is a function of the band. */
export function ssmcsEqBandFields(band: SsmcsEqBandName): DynField[] {
  const init = SSMCS_INITIAL.eq[band];
  return [
    { key: "q", min: SSMCS_Q_RAW_MIN, max: SSMCS_Q_RAW_MAX, step: 1, def: SSMCS_INITIAL.eq.mid.q, unit: "raw" },
    {
      key: "freq",
      min: band === "high" ? SSMCS_EQ_HIGH_FREQ_RAW_MIN : SSMCS_FREQ_RAW_MIN,
      max: band === "low" ? SSMCS_EQ_LOW_FREQ_RAW_MAX : SSMCS_FREQ_RAW_MAX,
      step: 1,
      def: init.freq,
      unit: "raw",
    },
    { key: "gain", min: SSMCS_GAIN_MIN, max: SSMCS_GAIN_MAX, step: 1, def: init.gain, unit: "raw" },
  ];
}

/**
 * One of the SSMCS compressor's two internal settings, Threshold and Makeup: values the unit
 * holds and a write sets, which no screen of the unit shows and no row of this app edits. The
 * Morphing position and the Sweet Spot Data preset recompute both (`SSMCS_STRIP_DRIVEN` in
 * params.ts), and nothing else in the app moves them.
 *
 * Not being on a screen is a fact about the surfaces, not about the setting. So the setting is
 * defined here, apart from the slider tables above, and every path that touches it builds on
 * this definition: the readback (and through it the `.urxf` import), the reads that compare the
 * unit with a plan or keep its value for a restore, the write, and the bound the load applies to a
 * document.
 */
export interface SsmcsInternalSetting {
  /** The key under the plan's `ssmcs.comp`. */
  key: "threshold" | "makeup";
  /** The catalog row, which holds the address and its encoding. */
  name: "SSMCS_COMP_THRESHOLD" | "SSMCS_COMP_MAKEUP";
  /** The value set: every integer from `min` to `max`. The integer is the unit's own; it
   *  is not a level in dB, and no curve turns it into one here. */
  min: number;
  max: number;
}

/** Threshold, then Makeup: the order the readback reads them in and the write sends them in. */
export const SSMCS_INTERNAL_SETTINGS: readonly SsmcsInternalSetting[] = [
  { key: "threshold", name: "SSMCS_COMP_THRESHOLD", min: SSMCS_COMP_INTERNAL_MIN, max: SSMCS_COMP_INTERNAL_MAX },
  { key: "makeup", name: "SSMCS_COMP_MAKEUP", min: SSMCS_COMP_INTERNAL_MIN, max: SSMCS_COMP_INTERNAL_MAX },
];

/** Whether `v` is in the setting's value set. A fraction, a value outside the range and
 *  anything that is not a number are not. */
export function ssmcsInternalAdmits(setting: SsmcsInternalSetting, v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= setting.min && v <= setting.max;
}

/**
 * Why a reading of `name`'s address is refused: where an internal setting is at that address and
 * the reading is outside its value set, the reason; null for any other reading or address. Every
 * read of the address answers to this — the read into the plan (`readSsmcsInternal` in
 * readback.ts) and the reads that compare the unit with a plan or keep its value for a restore
 * (`readAddressOf` in client.ts) — so no path takes such a value as what the unit holds.
 */
export function ssmcsInternalReadRefusal(name: ParamName, value: unknown): string | null {
  const setting = SSMCS_INTERNAL_SETTINGS.find((s) => s.name === name);
  if (!setting || ssmcsInternalAdmits(setting, value)) return null;
  return `read ${String(value)}, not an integer from ${setting.min} to ${setting.max}`;
}

/** The channel an internal setting addresses: a MONO IN channel the model has, by its input
 *  index. Null for any other node, which has no SSMCS bank to address. */
export function ssmcsInternalTarget(model: DeviceModel, nodeId: string): number | null {
  if (!model.nodes.some((n) => n.id === nodeId)) return null;
  const cc = channelControl(model, nodeId);
  return cc?.hasMicStrip ? cc.y : null;
}

/**
 * The one write a requested value makes: the setting's address on the channel, once. A target
 * that is not a MONO IN channel and a value outside the set are refused rather than moved onto
 * something the setting has. Bringing a value the plan holds into the set is the plan's rule,
 * not this one's (`pushSsmcsCommands` bounds it the way the load does).
 */
export function ssmcsInternalCommand(
  model: DeviceModel,
  nodeId: string,
  setting: SsmcsInternalSetting,
  value: unknown,
): VdCommand {
  const y = ssmcsInternalTarget(model, nodeId);
  if (y === null) throw new RangeError(`${setting.name}: ${nodeId} is not a MONO IN channel of the ${model.id}`);
  if (!ssmcsInternalAdmits(setting, value))
    throw new RangeError(`${setting.name}: ${String(value)} is not an integer from ${setting.min} to ${setting.max}`);
  return command(setting.name, y, value);
}

/** The bound the plan holds an internal setting to — the load's and the write's. */
export const ssmcsInternalRule = (setting: SsmcsInternalSetting): BoundRule => rawRule(setting.min, setting.max);

// Ducker detail (260-263, stereo channel sidechain). Same shapes as GATE but no
// hold; decay shares the ×10 release scale with a wider range. Ordered as the
// device DUCKER screen reads them (Range / Attack / Decay graph handles, then the
// Threshold box); each field carries its own param name, so order is display-only.
export const DUCKER_FIELDS: EmittedDynField[] = [
  { key: "range", name: "DUCKER_RANGE", min: -70, max: 0, step: 1, def: -56, unit: "dbWhole" },
  {
    key: "attack",
    name: "DUCKER_ATTACK",
    min: DYN_ATTACK_MIN_MS,
    max: DYN_ATTACK_MAX_MS,
    step: DYN_ATTACK_FINEST_MS,
    def: 20.17,
    unit: "attack",
    steps: DYN_ATTACK_STOPS_MS,
  },
  {
    key: "decay",
    name: "DUCKER_DECAY",
    min: DUCKER_DECAY_MIN_MS,
    max: DUCKER_DECAY_MAX_MS,
    step: DUCKER_DECAY_FINEST_MS,
    def: 1000,
    unit: "duckerDecay",
    steps: DUCKER_DECAY_STOPS_MS,
  },
  { key: "threshold", name: "DUCKER_THRESHOLD", min: -60, max: 0, step: 1, def: -40, unit: "dbWhole" },
];

/**
 * Value → slider position, and back. Identity for a linear field; for a logarithmic
 * one (an EQ band frequency spans three decades, which a linear slider cannot resolve
 * at the bottom) the position is an index into `logSteps` even divisions of the log
 * range, and for a field with a stop table it is an index into that table. It lives
 * beside the field table rather than in the screen that draws the slider, because the
 * MIDI catalog has to land on the same values. What shares these two is every field
 * that carries POSITIONS: its codec resolves through them, so a normalized MIDI value
 * and a dragged slider cannot drift on one. A linear field's codec is `linearCodec` on
 * the same min / max / step — it agrees at every position the grid holds and bounds the
 * top itself, which channel-tuning.md "MIDI assignment" states.
 */
export function dynToPos(f: DynField, v: number): number {
  if (f.steps) return nearestStepIndex(f.steps, v);
  if (f.logSteps === undefined) return v;
  return Math.round((f.logSteps * Math.log(v / f.min)) / Math.log(f.max / f.min));
}
export function dynFromPos(f: DynField, pos: number): number {
  // A position off the table, or one that is not a number, reads as an end of it: an
  // index outside it answers `undefined`, which is not a value any of this may carry.
  if (f.steps) return f.steps[Number.isFinite(pos) ? Math.min(f.steps.length - 1, Math.max(0, Math.round(pos))) : 0];
  if (f.logSteps === undefined) return pos;
  return Math.round(f.min * Math.exp((Math.log(f.max / f.min) * pos) / f.logSteps));
}

/** The range a field's slider runs over: the value itself where the position IS the
 *  value, and indices where it is not. The one place that decides it, so the two screen
 *  layouts and the MIDI codec cannot spell it three ways. */
export function dynPosRange(f: DynField): { min: number; max: number; step: number } {
  if (f.steps) return { min: 0, max: f.steps.length - 1, step: 1 };
  if (f.logSteps !== undefined) return { min: 0, max: f.logSteps, step: 1 };
  return { min: f.min, max: f.max, step: f.step };
}

/** Format one dynamics value for display, by its unit. The single source for the
 *  inspector, the gate screen and anything else that prints a DynField. */
export function formatDyn(v: number, unit: DynField["unit"]): string {
  if (unit === "raw") return String(v);
  // A level prints with no sign on a positive value; one held between grid steps prints its
  // whole-dB part, toward zero.
  if (unit === "dbWhole") return `${Math.trunc(v)} dB`;
  if (unit === "db") return `${v.toFixed(1)} dB`;
  if (unit === "ratio") return formatCompRatio(v, "comp");
  if (unit === "hz") return formatHz(v);
  if (unit === "q") return v.toFixed(2);
  return formatTime(v, unit);
}

/** Which of the unit's time readouts a value takes. Each prints in the decimals the unit's
 *  own screen gives that control, and every stop of the time tables prints as itself:
 *  `attack` (GATE / COMP / DUCKER / SSMCS Attack) three decimals below 10 ms and two from
 *  there; `release` (COMP / SSMCS Release, GATE Decay) one decimal; `hold` (GATE Hold) two
 *  decimals below 10 ms, one below 1 s and seconds with two from there; `duckerDecay` one
 *  decimal, in seconds from 1 s. */
export const TIME_READOUTS = ["attack", "release", "hold", "duckerDecay"] as const;
export type TimeReadout = (typeof TIME_READOUTS)[number];

/** A time in ms, as the unit prints it for that readout. */
export function formatTime(ms: number, readout: TimeReadout): string {
  switch (readout) {
    case "attack":
      return `${ms.toFixed(ms < 10 ? 3 : 2)} ms`;
    case "release":
      return `${ms.toFixed(1)} ms`;
    case "hold":
      return ms < 1000 ? `${ms.toFixed(ms < 10 ? 2 : 1)} ms` : `${(ms / 1000).toFixed(2)} s`;
    case "duckerDecay":
      return ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(1)} s`;
  }
}

/** The display text for a field's current value, including GATE range's -∞ notch
 *  (one step below its -72 dB floor = fully closed). Keyed off the field itself so
 *  the two surfaces that print it cannot disagree on which field owns the notch —
 *  they previously tested `name === "GATE_RANGE"` and `key === "range"`. */
export function dynValueText(f: DynField, v: number): string {
  if (f.name === "GATE_RANGE" && v <= GATE_RANGE_OFF_DB) return "-∞ dB";
  return formatDyn(v, f.unit);
}

/** GATE/COMP detail controls for a channel: the slider fields and the instance index. */
export interface ChannelDynamics {
  y: number;
  gate: EmittedDynField[];
  /** COMP slider fields, or null in SSMCS mode (the morphing strip replaces COMP). */
  comp: EmittedDynField[] | null;
}

/**
 * Resolve a channel's GATE/COMP detail controls, or null if it has none. GATE and
 * COMP are MONO IN-channel features (user guide); COMP additionally exists only in
 * COMP->EQ mode (SSMCS replaces it with the morphing strip).
 */
export function channelDynamics(model: DeviceModel, nodeId: string, compEqType: number): ChannelDynamics | null {
  const cc = channelControl(model, nodeId);
  if (!cc || !cc.hasMicStrip) return null;
  return { y: cc.y, gate: GATE_FIELDS, comp: compEqType === COMP_EQ_SSMCS ? null : COMP_FIELDS };
}

// Push the value-set commands for a GATE/COMP detail section the plan has set.
// Each value is clamped to its DynField plan-domain range before encoding, since
// the shared encoders (e.g. centiDbToVd / releaseToVd) only clamp to the broker's
// raw int/scale bounds, not the per-field dB/ms limits the UI enforces.
function pushDynCommands(
  out: VdCommand[],
  fields: EmittedDynField[],
  y: number,
  vals: Record<string, number | undefined>,
): void {
  for (const f of fields) {
    const v = vals[f.key];
    if (v === undefined) continue;
    // A field with a stop table sends a stop. The control offers nothing else, but a plan
    // saved before it had one — or hand-edited — can hold a value between two, and the unit
    // has no setting there. A field the unit does hold between its stops (`heldOffStops`) is
    // sent as it is held.
    out.push(command(f.name, y, admitLeaf(dynRule(f), v)));
  }
}

/**
 * What one stored node-param leaf can hold, as the write sends it: a window, an INTEGER window
 * (a broker raw, rounded first), a window whose value then moves to the nearest of a stop
 * table, or a MENU, where a value off it is sent as the menu's default. The emit bounds each
 * leaf through the rule here (`admitLeaf`), and the load bounds a document to the same answer
 * (`plan-validate.ts` `paramRangeProblems`), so the plan, the screen and the wire read one
 * value.
 */
export type BoundRule =
  | { min: number; max: number; integer?: true; steps?: readonly number[]; grid?: number }
  | { menu: readonly number[]; def: number; map?: Readonly<Record<number, number>> };

/** A bound rule, or a leaf the write never sends at all (a filter type on a fixed-peaking band),
 *  which the load removes. */
export type LeafRule = BoundRule | { unsent: true };

/** The value a rule admits for `v`, which is the value the write sends for it. */
export function admitLeaf(rule: BoundRule, v: number): number {
  if ("menu" in rule) return rule.menu.includes(v) ? v : (rule.map?.[v] ?? rule.def);
  const x = rule.integer ? Math.round(v) : v;
  const bounded = x < rule.min ? rule.min : x > rule.max ? rule.max : x;
  if (rule.grid !== undefined) return planOnGrid(bounded, rule.min, rule.max, 1 / rule.grid)!;
  return rule.steps ? rule.steps[nearestStepIndex(rule.steps, bounded)] : bounded;
}

const menuRule = (options: readonly { value: number }[], def: number): BoundRule => ({
  menu: options.map((o) => o.value),
  def,
});

/** A MONO IN pair's PAN/BAL as the write admits it: either mode while the pair is linked, PAN
 *  otherwise. The unit takes BAL on an unlinked pair and keeps it, but its channel view still
 *  reads PAN, and the write centres the pair's CH_PAN and every send pan; so an unlinked pair is
 *  written PAN, whatever the plan holds. */
const panBalRule = (stereoLink: boolean | undefined): BoundRule =>
  stereoLink === true ? menuRule(PAN_BAL_OPTIONS, PAN_BAL_PAN) : { menu: [PAN_BAL_PAN], def: PAN_BAL_PAN };

/** A channel's Rec Point as the write sends it: a stage the channel offers stands; in SSMCS mode
 *  a PRE EQ is PRE COMP, the move the unit makes itself on that switch; anything else is PRE
 *  FADER. */
export function recPointRule(stereo: boolean, ssmcs: boolean): BoundRule {
  return {
    ...menuRule(recPointOptionsFor(stereo, ssmcs), REC_POINT_DEFAULT),
    ...(ssmcs ? { map: { [REC_POINT_PRE_EQ]: REC_POINT_PRE_COMP } } : {}),
  };
}

// A field the plan can hold between its stops is sent as it is held: the unit has a setting there.
const dynRule = (f: DynField): BoundRule => ({
  min: f.min,
  max: f.max,
  ...(f.steps && !f.heldOffStops ? { steps: f.steps } : {}),
});
const rawRule = (min: number, max: number): BoundRule => ({ min, max, integer: true });
/** A base-curve gain: the window of a band's own gain. */
const EQ_ONE_KNOB_BASE_GAIN_RULE: BoundRule = { min: EQ_GAIN_MIN_DB, max: EQ_GAIN_MAX_DB };

/** A Flex12GEQ band gain as the write sends it: inside its side's GEQ Limit, on the unit's 0.5 dB
 *  steps — the window the unit's own screen keeps a band in. */
const geqGainRule = (limit: number): BoundRule => {
  const [min, max] = geqLimitRange(limit);
  return { min, max, grid: GEQ_STEP_DB };
};
const GEQ_LIMIT_RULE = menuRule(GEQ_LIMIT_OPTIONS, GEQ_LIMIT_15);
/** The GEQ Limit a side is bounded by: the plan's, as the write sends it. */
export const geqSideLimit = (np: NodeParams | undefined, side: number): number =>
  admitLeaf(GEQ_LIMIT_RULE, np?.geq?.sides?.[side]?.limit ?? GEQ_LIMIT_15);

/** An insert-FX engine key's family and slot: the family its own key names, or — for a bare
 *  slot number — the family the node's selector names. Null for a key that is neither. */
function insertFxKeySlot(
  key: string,
  selected: import("./insert-fx-effect").InsertFxFamily | null,
): { family: import("./insert-fx-effect").InsertFxFamily; slot: number } | null {
  const qualified = /^(.+):([0-9]+)$/.exec(key);
  if (qualified) {
    // Every family, from the catalogue's own selectors.
    const family = [...INSERT_FX_OPTIONS, ...OUTPUT_INSERT_FX_OPTIONS]
      .map((o) => insertFxFamilyOf(o.value))
      .find((f) => f === qualified[1]);
    return family ? { family, slot: Number(qualified[2]) } : null;
  }
  return /^[0-9]+$/.test(key) && selected ? { family: selected, slot: Number(key) } : null;
}

/** The HPF frequency: the stop of the unit's knob nearest the stored value. */
const HPF_FREQ_RULE: BoundRule = { min: HPF_FREQ_MIN_HZ, max: HPF_FREQ_MAX_HZ, steps: HPF_FREQ_STOPS_HZ };

/**
 * The HPF frequency a channel's write would carry, or null where it carries none: the node has
 * no HPF, the plan holds no value, or the value is a stop the control link refuses. The emit
 * sends nothing for the last case, and the follow-only registration stands in for it
 * (`planToFollowOnlyAddrs`) so the unit's own value still reaches the plan.
 */
function hpfFreqSent(hasHpf: boolean, stored: number | undefined): number | null {
  if (!hasHpf || stored === undefined) return null;
  const hz = admitLeaf(HPF_FREQ_RULE, stored);
  return hpfFreqLinkWritable(hz) ? hz : null;
}

/**
 * The channels whose HPF frequency the plan holds and a write leaves out, because the control
 * link takes that address only inside 40 … 120 Hz. One entry per node, with the value held and
 * the instance its address is at.
 */
export function hpfFreqLeftOut(model: DeviceModel, plan: Plan): { node: string; hz: number; y: number }[] {
  const out: { node: string; hz: number; y: number }[] = [];
  for (const node of model.nodes) {
    if (node.kind !== "channel") continue;
    const cc = channelControl(model, node.id);
    const stored = plan.nodeParams[node.id]?.hpfFreq;
    if (!cc?.hasHpf || stored === undefined) continue;
    const hz = admitLeaf(HPF_FREQ_RULE, stored);
    if (!hpfFreqLinkWritable(hz)) out.push({ node: node.id, hz, y: cc.y });
  }
  return out;
}

/**
 * Every leaf of one node's params that the write bounds, by dotted path, with the rule it is
 * bounded by. `np` is the node as stored; the insert-FX engine keys come from it, since the map
 * carries one namespace per family.
 */
export function nodeLeafRules(model: DeviceModel, nodeId: string, np: NodeParams | undefined): [string, LeafRule][] {
  const out: [string, LeafRule][] = [];
  const cc = channelControl(model, nodeId);
  if (cc) {
    const compEqType = admitLeaf(menuRule(COMP_EQ_OPTIONS, COMP_EQ_COMP_FIRST), np?.compEqType ?? COMP_EQ_COMP_FIRST);
    out.push(["recPoint", recPointRule(!cc.hasMicStrip, cc.hasMicStrip && compEqType === COMP_EQ_SSMCS)]);
  }
  // A MIC/LINE node's A.Gain per jack, to its jack's range; a digital source's D.Gain. The one rule
  // tighter than the write: +40 dB at a jack with HI-Z on, where the write sends up to +70 dB (the
  // input stage in `buildCommands` says why).
  for (const side of ["L", "R"] as const) {
    const gain = jackGainRange(model.id, { node: nodeId, side }, np);
    if (gain) out.push([`gain${side}`, { min: gain.minDb, max: gain.maxDb }]);
  }
  if (D_GAIN_SOURCES[nodeId] && model.nodes.some((n) => n.id === nodeId))
    out.push(["dGain", { min: D_GAIN_MIN_DB, max: D_GAIN_MAX_DB }]);
  if (cc?.hasHpf) out.push(["hpfFreq", HPF_FREQ_RULE]);
  // PAN/BAL exists only while the pair is linked; an unlinked pair reads PAN.
  if (model.channelPairs.some(([primary]) => primary === nodeId)) out.push(["panBal", panBalRule(np?.stereoLink)]);
  if (cc?.hasMicStrip) {
    out.push(["compEqType", menuRule(COMP_EQ_OPTIONS, COMP_EQ_COMP_FIRST)]);
    for (const f of GATE_FIELDS) out.push([`gate.${f.key}`, dynRule(f)]);
    for (const f of COMP_FIELDS) out.push([`comp.${f.key}`, dynRule(f)]);
    out.push(["comp.knee", menuRule(COMP_KNEE_OPTIONS, COMP_KNEE_DEFAULT)]);
    out.push(["comp.oneKnobLevel", rawRule(0, 100)]);
    out.push(["ssmcs.comp.knee", menuRule(COMP_KNEE_OPTIONS, COMP_KNEE_DEFAULT)]);
    for (const f of ssmcsMainFields()) out.push([`ssmcs.${f.key}`, rawRule(f.min, f.max)]);
    for (const f of ssmcsCompFields()) {
      const group = isSsmcsScKey(f.key) ? "sc" : "comp";
      out.push([`ssmcs.${group}.${ssmcsPlanKey(f.key)}`, rawRule(f.min, f.max)]);
    }
    for (const s of SSMCS_INTERNAL_SETTINGS) out.push([`ssmcs.comp.${s.key}`, ssmcsInternalRule(s)]);
    for (const band of SSMCS_EQ_BAND_NAMES) {
      for (const f of ssmcsEqBandFields(band)) {
        if (f.key === "q" && !ssmcsEqBandHasQ(band)) continue;
        out.push([`ssmcs.eq.${band}.${f.key}`, rawRule(f.min, f.max)]);
      }
    }
  }
  const peq = inputEq(model, nodeId, COMP_EQ_COMP_FIRST) ?? outputEq(nodeId);
  for (const band of peq?.bands ?? []) {
    const at = `eqBands.${band.index}`;
    if (band.type === null) out.push([`${at}.type`, { unsent: true }]);
    else
      out.push([
        `${at}.type`,
        menuRule(band.name === "low" ? EQ_TYPE_LOW_OPTIONS : EQ_TYPE_HIGH_OPTIONS, EQ_TYPE_SHELVING),
      ]);
    for (const f of eqBandFields(band.index)) out.push([`${at}.${f.key}`, dynRule(f)]);
  }
  if (eqOneKnob(model, nodeId, COMP_EQ_COMP_FIRST)) {
    out.push(["eqOneKnob.type", menuRule(EQ_ONE_KNOB_TYPE_ALL_OPTIONS, EQ_ONE_KNOB_TYPE_DEFAULT)]);
    out.push(["eqOneKnob.level", rawRule(EQ_ONE_KNOB_LEVEL_MIN, EQ_ONE_KNOB_LEVEL_MAX)]);
    for (const name of EQ_BAND_NAMES) out.push([`eqOneKnobBase.${name}`, EQ_ONE_KNOB_BASE_GAIN_RULE]);
  }
  if (MIX_FADER_INSTANCES[nodeId]) out.push(["busType", menuRule(BUS_TYPE_OPTIONS, BUS_TYPE_VARI)]);
  if (busGeq(nodeId)) {
    out.push(["eqType", menuRule(EQ_TYPE_OPTIONS, EQ_TYPE_PEQ)]);
    out.push(["geq.link", menuRule(GEQ_LINK_OPTIONS, geqLinkFactory(nodeId))]);
    for (const s of [0, 1]) {
      out.push([`geq.sides.${s}.limit`, GEQ_LIMIT_RULE]);
      const gain = geqGainRule(geqSideLimit(np, s));
      for (let x = 0; x < GEQ_BAND_COUNT; x++) out.push([`geq.sides.${s}.bands.${x}.gain`, gain]);
    }
  }
  if (duckerControl(model, nodeId)) for (const f of DUCKER_FIELDS) out.push([`ducker.${f.key}`, dynRule(f)]);
  if (nodeId === "bus.osc") {
    out.push(["osc.level", { min: OSC_LEVEL_MIN_DB, max: OSC_LEVEL_MAX_DB }]);
    out.push(["osc.mode", menuRule(OSC_MODE_OPTIONS, OSC_MODE_SINE)]);
    out.push(["osc.interval", rawRule(1, 30)]);
  }
  if (nodeId === "bus.stream")
    out.push(["delay.frameRate", menuRule(DELAY_FRAME_RATE_OPTIONS, DELAY_FRAME_RATE_DEFAULT)]);
  const ifx = insertFxControl(model, nodeId);
  const params = np?.insertFxParams;
  if (ifx && params && typeof params === "object") {
    const sel = np?.insertFx;
    const selected = typeof sel === "number" && ifx.options.some((o) => o.value === sel) ? insertFxFamilyOf(sel) : null;
    for (const key of Object.keys(params)) {
      const at = insertFxKeySlot(key, selected);
      const spec = at && insertFxWritableSlots(at.family).find((sp) => sp.slot === at.slot);
      if (spec) out.push([`insertFxParams.${key}`, rawRule(spec.rawMin, spec.rawMax)]);
    }
  }
  return out;
}

// Push the SSMCS detail value-set commands for one MONO IN channel. Values are
// raw broker integers; the inspector formats them. Only fields the plan set are
// emitted (readback populates them all, keeping emit∘readback a fixed point).
function pushSsmcsBand(
  out: VdCommand[],
  y: number,
  b: SsmcsBand | undefined,
  onName: ParamName,
  qName: ParamName | null,
  freqName: ParamName,
  gainName: ParamName,
  freqMin: number,
  freqMax: number,
): void {
  if (!b) return;
  if (b.on !== undefined) out.push(command(onName, y, b.on ? 1 : 0));
  if (qName && isRaw(b.q)) out.push(command(qName, y, boundRaw(b.q, SSMCS_Q_RAW_MIN, SSMCS_Q_RAW_MAX)));
  if (isRaw(b.freq)) out.push(command(freqName, y, boundRaw(b.freq, freqMin, freqMax)));
  if (isRaw(b.gain)) out.push(command(gainName, y, boundRaw(b.gain, SSMCS_GAIN_MIN, SSMCS_GAIN_MAX)));
}

// FX-channel effect: the EFFECT TYPE selector (679/683 at y0) plus the effect
// parameter array (681/685, addressed by slot). Emitted as absolute state for the
// effect's family; raw values pass straight through (the plan stores raw). The
// type is a sideEffect (writing it repopulates the array on the device), so live
// converges + re-reads. fxIndex = 0 (FX1) / 1 (FX2).

/** Whether a plan value can go out as a raw at all: a finite number. Anything else is not
 *  sent, since the shell refuses a write whose value is not an integer. */
function isRaw(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

// A plan-sourced raw with a catalog default: a non-finite value takes the default
// (plan.ts strips those on load, so this covers hand-built plans only).
function planRaw(v: number | undefined, def: number): number {
  return Number.isFinite(v) ? (v as number) : def;
}

// Coerce an enum to its menu — the same firewall as boundRaw, for the other
// passthrough encoding. An off-menu value would otherwise be written verbatim and
// select something the plan never named.
function boundEnum(v: number, options: readonly { value: number }[], def: number): number {
  return admitLeaf(menuRule(options, def), v);
}

function pushFxEffectCommands(
  out: VdCommand[],
  model: DeviceModel,
  fxIndex: number,
  fx: FxEffectParams,
  includeDeviceDriven: boolean,
): void {
  const typeId = FX_EFFECT_TYPE_PARAM[fxIndex];
  const arrId = FX_EFFECT_ARRAY_PARAM[fxIndex];
  // A type this CHANNEL's menu does not offer (hand-edited / ?plan= payload) falls
  // back to the channel's factory type rather than being written verbatim: the
  // device would take an unknown selector value, and fxFamilyOf would emit
  // delay-family slots with it.
  const type = resolveFxEffectType(fxIndex, fx.type);
  out.push(viaPackageRaw(rawCommand("FX_EFFECT_TYPE", typeId, "enum", 0, type), fxTypeSetting(model, fxIndex)));
  // Slots 1 and 2 are NOT sent: the array carries only the selected type's descriptor slots,
  // and the unit keeps whatever it holds there.
  // The slot the unit is computing for itself, skipped for the reason the insert-FX loop
  // below skips its own: while tempo Sync is on the unit derives the delay time from the BPM
  // and the note value, and it ACCEPTS a write to that slot and holds it — so re-sending the
  // plan's copy does not merely repeat what is there, it takes the delay time off the note
  // value and leaves Sync on with nothing driving it.
  const driven = includeDeviceDriven ? new Set<string>() : new Set(fxRowOwners(type, fx.params).keys());
  // The slot another parameter's value is read in goes first — REV-X's Room Size, whose stops Reverb Time is
  // written in: the control package reads it from the unit before it plans Reverb Time, and the
  // sender waits for its announcement before that write (`PrerequisiteHold`).
  const descs = fxParams(type).filter((desc) => !driven.has(desc.key));
  const effect = fxEffectOf(fxBusOf(fxIndex), type);
  const contextSlots = new Set(
    descs.flatMap((desc) => {
      const at = effect === undefined ? undefined : fxParameterAt(effect, desc.slot);
      const slot = at === undefined ? undefined : fxContextSlot(effect!, at.parameter);
      return slot === undefined ? [] : [slot];
    }),
  );
  const ordered = [...descs.filter((d) => contextSlots.has(d.slot)), ...descs.filter((d) => !contextSlots.has(d.slot))];
  const context = ordered.find((d) => contextSlots.has(d.slot));
  const roomSize = context === undefined ? undefined : fxDescRawToSend(context, fx.params?.[context.key]);
  for (const desc of ordered) {
    const raw = fxDescRawToSend(desc, fx.params?.[desc.key]);
    const cmd = rawCommand("FX_EFFECT_PARAM", arrId, "raw", desc.slot, raw);
    const setting = fxParameterSetting(model, fxIndex, type, desc.slot, roomSize);
    out.push(setting ? viaPackageRaw(cmd, setting) : cmd);
  }
}

// Insert-FX effect: the engine parameter array for the selected effect family
// (guitar 697 / pitch 701 / compander 689 / output 693). Slots + defaults from
// the calibrated catalog; the mirror slots (Pitch Coarse/Fine/Formant) are left to
// the unit. The selector (emitted by the caller) binds the engine first.
// Only slots the plan carries are written. A selection and a load put every writable
// slot of the selected type in the plan at that type's own default
// (`seedInsertFxParams`), so the plan holds what the screen shows. The slots
// iterated here are the ones a readback fills too: insertFxReadableSlots returns
// this list, and no slot is read-only. What a read fills and this does not send is
// the driven set skipped below, so a slot to stop writing belongs in that set
// rather than out of the writable list, which would stop the read as well.
// A slot is read under the selected family's own key, then under the bare slot
// number — the device-shaped namespace a readback writes, which is by construction
// the family the selector named at the time. Anything the plan stored for ANOTHER
// family stays behind its own key and is never emitted here: those raws mean a
// different parameter under a different law.
/** No slot is the device's — every family but the two that have a control handing values
 *  over, and those two with that control off. Shared rather than built per call: this runs
 *  per node on every live-sync flush. */
const NOTHING_DRIVEN: ReadonlySet<number> = new Set();

function pushInsertFxEffectCommands(
  out: VdCommand[],
  model: DeviceModel,
  nodeId: string,
  isOutput: boolean,
  effectRaw: number,
  engine: number,
  family: import("./insert-fx-effect").InsertFxFamily,
  params: Record<string, number> | undefined,
  includeDeviceDriven: boolean,
): void {
  if (!params) return;
  // The values a control on this effect has handed to the unit, skipped for the same reason
  // the COMP 1-knob's set is below: the multi-band compressor's Level recomputes three
  // values per band while it is on, and Pitch Fix's MIDI Control clears the note mask and
  // the Scale when it is switched on. Emitting either is not merely redundant — anything
  // re-sending the plan's copy after the unit has acted puts the pre-change values back on
  // it, which is what a converge sharing the flush does.
  const driven = includeDeviceDriven ? NOTHING_DRIVEN : insertFxDeviceDriven(family, params);
  // …and the slots that DRIVE those go out under a name of their own, because writing one
  // makes the unit recompute what the loop above is skipping. The name is what carries the
  // read-back (params.ts, INSERT_FX_DRIVER); sent as INSERT_FX_EFFECT they are ordinary
  // values, nothing reads the unit's own result, and the plan's stale copy of it is what
  // the next flush sends once the control is switched off.
  const drivers = insertFxDriverSlots(family);
  for (const s of insertFxWritableSlots(family)) {
    if (driven.has(s.slot)) continue;
    // A slot the plan does not hold as a finite raw sends nothing; no default is
    // substituted here.
    const raw = insertFxSlotRaw(params[insertFxParamKey(family, s.slot)] ?? params[String(s.slot)], s);
    if (raw === undefined) continue;
    const name = drivers.has(s.slot) ? "INSERT_FX_DRIVER" : "INSERT_FX_EFFECT";
    const cmd = rawCommand(name, engine, "raw", s.slot, raw);
    const setting = insertFxParameterSetting(model, nodeId, isOutput, effectRaw, s.slot);
    out.push(setting ? viaPackageRaw(cmd, setting) : cmd);
    // A mirror slot (Pitch Fix's Coarse, Fine and Formant) is not written: the unit moves it with the slot it
    // mirrors (the control package's F06-P-A).
  }
}

function pushSsmcsCommands(
  out: VdCommand[],
  model: DeviceModel,
  nodeId: string,
  y: number,
  s: SsmcsParams | undefined,
): void {
  if (!s) return;
  // Every continuous value is a passthrough "raw" (or the knee "enum"), so it
  // carries the same firewall as the FX / DynFields paths: a hand-edited / ?plan=
  // raw is bounded to the calibrated vd.ts range before it reaches the device.
  if (s.on !== undefined) out.push(command("SSMCS_ON", y, s.on ? 1 : 0));
  if (isRaw(s.compDrive))
    out.push(command("SSMCS_COMP_DRIVE", y, boundRaw(s.compDrive, SSMCS_COMP_DRIVE_MIN, SSMCS_COMP_DRIVE_MAX)));
  if (isRaw(s.morphing))
    out.push(command("SSMCS_MORPHING", y, boundRaw(s.morphing, SSMCS_MORPHING_MIN, SSMCS_MORPHING_MAX)));
  if (isRaw(s.outGain)) out.push(command("SSMCS_OUT_GAIN", y, boundRaw(s.outGain, SSMCS_GAIN_MIN, SSMCS_GAIN_MAX)));
  const c = s.comp;
  if (c) {
    if (isRaw(c.attack))
      out.push(command("SSMCS_COMP_ATTACK", y, boundRaw(c.attack, SSMCS_ATTACK_RAW_MIN, SSMCS_ATTACK_RAW_MAX)));
    if (isRaw(c.release))
      out.push(command("SSMCS_COMP_RELEASE", y, boundRaw(c.release, SSMCS_RELEASE_RAW_MIN, SSMCS_RELEASE_RAW_MAX)));
    if (isRaw(c.ratio))
      out.push(command("SSMCS_COMP_RATIO", y, boundRaw(c.ratio, SSMCS_RATIO_RAW_MIN, SSMCS_RATIO_RAW_MAX)));
    if (c.knee !== undefined)
      out.push(command("SSMCS_COMP_KNEE", y, boundEnum(c.knee, COMP_KNEE_OPTIONS, COMP_KNEE_DEFAULT)));
    // The two internal settings through their own write, with the value bounded the way the
    // load bounds it — which is what the plan's rule is, and what the write then admits.
    for (const setting of SSMCS_INTERNAL_SETTINGS) {
      const v = c[setting.key];
      if (isRaw(v)) out.push(ssmcsInternalCommand(model, nodeId, setting, admitLeaf(ssmcsInternalRule(setting), v)));
    }
  }
  const sc = s.sc;
  if (sc) {
    if (sc.on !== undefined) out.push(command("SSMCS_SC_ON", y, sc.on ? 1 : 0));
    if (isRaw(sc.q)) out.push(command("SSMCS_SC_Q", y, boundRaw(sc.q, SSMCS_Q_RAW_MIN, SSMCS_Q_RAW_MAX)));
    if (isRaw(sc.freq))
      out.push(command("SSMCS_SC_FREQ", y, boundRaw(sc.freq, SSMCS_FREQ_RAW_MIN, SSMCS_FREQ_RAW_MAX)));
    if (isRaw(sc.gain)) out.push(command("SSMCS_SC_GAIN", y, boundRaw(sc.gain, SSMCS_GAIN_MIN, SSMCS_GAIN_MAX)));
  }
  const eq = s.eq;
  if (eq) {
    // Per-band freq sub-ranges: Low caps low, High floors high, Mid spans all.
    pushSsmcsBand(
      out,
      y,
      eq.low,
      "SSMCS_EQ_LOW_ON",
      null,
      "SSMCS_EQ_LOW_FREQ",
      "SSMCS_EQ_LOW_GAIN",
      SSMCS_FREQ_RAW_MIN,
      SSMCS_EQ_LOW_FREQ_RAW_MAX,
    );
    pushSsmcsBand(
      out,
      y,
      eq.mid,
      "SSMCS_EQ_MID_ON",
      "SSMCS_EQ_MID_Q",
      "SSMCS_EQ_MID_FREQ",
      "SSMCS_EQ_MID_GAIN",
      SSMCS_FREQ_RAW_MIN,
      SSMCS_FREQ_RAW_MAX,
    );
    pushSsmcsBand(
      out,
      y,
      eq.high,
      "SSMCS_EQ_HIGH_ON",
      null,
      "SSMCS_EQ_HIGH_FREQ",
      "SSMCS_EQ_HIGH_GAIN",
      SSMCS_EQ_HIGH_FREQ_RAW_MIN,
      SSMCS_FREQ_RAW_MAX,
    );
  }
}

// Push the value-set commands for one node's PEQ bands (input or output). Each
// band emits only the fields the plan set; a fixed-peaking mid band (type null)
// never writes a filter type. It writes every instance `ctrl` names; an output bus's
// caller names its first alone, the unit moving a MIX's second with it.
function pushEqBandCommands(out: VdCommand[], ctrl: EqControl, bands: EqBand[]): void {
  for (const band of ctrl.bands) {
    const v = bands[band.index];
    if (!v) continue;
    const [q, freq, gain] = eqBandFields(band.index).map(dynRule);
    for (const inst of ctrl.instances) {
      if (v.on !== undefined) out.push(rawCommand("EQ_BAND_ON", band.on, "bool", inst, v.on ? 1 : 0));
      if (v.type !== undefined && band.type !== null) {
        const opts = band.name === "low" ? EQ_TYPE_LOW_OPTIONS : EQ_TYPE_HIGH_OPTIONS;
        out.push(rawCommand("EQ_BAND_TYPE", band.type, "enum", inst, boundEnum(v.type, opts, EQ_TYPE_SHELVING)));
      }
      if (v.q !== undefined) out.push(rawCommand("EQ_BAND_Q", band.q, "q", inst, admitLeaf(q, v.q)));
      if (v.freq !== undefined)
        out.push(rawCommand("EQ_BAND_FREQ", band.freq, "eqFreq", inst, admitLeaf(freq, v.freq)));
      if (v.gain !== undefined)
        out.push(rawCommand("EQ_BAND_GAIN", band.gain, "eqGain", inst, admitLeaf(gain, v.gain)));
    }
  }
}

// Push the EQ 1-knob commands (ON / TYPE / LEVEL) for one node's EQ, on every
// instance `ctrl` names (an output bus's caller names its first alone). When 1-knob
// is on the device drives the 4-band PEQ, so the caller skips the band commands —
// the bands are device-driven, not authored.
// ON / TYPE / LEVEL is a reset chain: an OFF->ON transition discards the type back to
// Intensity, and any type write discards the level to that type's neutral point
// (Intensity 50, the presets 0). Sending them in this order lands all three — but
// only if all three go out, which is why they carry a `group`: a converge round
// re-sending ON alone would leave the type behind, the next round would re-send the
// type and leave the level behind, and the loop alternates until it runs out of rounds.
// Three links is what makes this one reach a residual; the shorter chains behind the
// other sideEffect params are pinned in translate.test.ts.
// The base curve goes between the type and the level, only while the knob is on at
// Intensity, the one type whose Level scales it: ON and a type write replace it with the
// bands in effect, and the unit computes the bands from it only at a Level that changes,
// so the level goes after it with a neighbouring value written first (`resend`).
function pushEqOneKnobCommands(
  out: VdCommand[],
  ctrl: EqOneKnobControl,
  ok: EqOneKnobParams,
  baseCurve: EqOneKnobBase | undefined,
): void {
  for (const inst of ctrl.instances) {
    const chain: VdCommand[] = [];
    if (ok.on !== undefined) chain.push(rawCommand("EQ_ONE_KNOB_ON", ctrl.on, "bool", inst, ok.on ? 1 : 0));
    // The preset enum is shared across every EQ instance, and every instance offers
    // all three types, so the bound is the instance's own menu.
    if (ok.type !== undefined) {
      const type = boundEnum(ok.type, EQ_ONE_KNOB_TYPE_ALL_OPTIONS, EQ_ONE_KNOB_TYPE_DEFAULT);
      chain.push(rawCommand("EQ_ONE_KNOB_TYPE", ctrl.type, "enum", inst, type));
    }
    let base = false;
    if (ok.on === true && baseCurve && (ok.type ?? EQ_ONE_KNOB_TYPE_DEFAULT) === EQ_ONE_KNOB_TYPE_DEFAULT) {
      EQ_BAND_NAMES.forEach((name, i) => {
        // A gain that is not a number (a hand-written document's) is not sent, as no raw is.
        const gain = baseCurve[name];
        if (!isRaw(gain)) return;
        const c = rawCommand(
          "EQ_ONE_KNOB_BASE_GAIN",
          ctrl.base[i],
          "eqGain",
          inst,
          admitLeaf(EQ_ONE_KNOB_BASE_GAIN_RULE, gain),
        );
        c.resend = { after: ["EQ_ONE_KNOB_ON", "EQ_ONE_KNOB_TYPE"] };
        chain.push(c);
        base = true;
      });
    }
    if (ok.level !== undefined) {
      const level = boundRaw(planRaw(ok.level, EQ_ONE_KNOB_LEVEL_MIN), EQ_ONE_KNOB_LEVEL_MIN, EQ_ONE_KNOB_LEVEL_MAX);
      const c = rawCommand("EQ_ONE_KNOB_LEVEL", ctrl.level, "raw", inst, level);
      if (base) {
        const lead = level < EQ_ONE_KNOB_LEVEL_MAX ? level + 1 : level - 1;
        c.resend = { after: ["EQ_ONE_KNOB_BASE_GAIN"], lead: encodeValue("raw", lead) };
      }
      chain.push(c);
    }
    // Named after the chain's own head address, so there is one spelling of it. Only a
    // chain of two or more can be broken by a partial re-send.
    if (chain.length > 1) for (const c of chain) c.group = `eq1knob:${cmdAddr(chain[0])}`;
    out.push(...chain);
  }
}

/**
 * Resolve a ducker node's instance index (its parent stereo channel's stereo
 * position, via attachTo), or null if it is not a ducker. The ducker's enable
 * (258) and detail (260-263) all address this y.
 *
 * The four positions are y 0..3 = CH5/6, CH7/8, CH9/10, CH11/12 on a URX44V. Pair 0 is
 * a different channel on a URX22 (`ch_3_4`), accepted without a URX22 read, so it is not
 * reported as a guess. Getting it wrong would be quiet — the write and the GR meter move
 * together, since meters.ts keys 119 on the ducker node too — so on a URX22 it is worth
 * one sentinel write and one LCD read.
 */
export function duckerControl(model: DeviceModel, nodeId: string): { y: number } | null {
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node || node.kind !== "ducker" || !node.attachTo) return null;
  const y = stereoIndexMap(model).get(node.attachTo);
  return y === undefined ? null : { y };
}

// Device routing-source port-ref namespace. Stereo buses occupy 0x100+ as an
// L/R pair; input channels occupy their flat physical input slot (mono CH1-4 =
// 0-3, then each stereo pair takes two — same axis as the input-source param 22).
// The streaming-source (705/706), USB-output (732-735), monitor-source (719/720),
// output-patch (730/731) and ducker-source (259) selectors all store one of these
// ids. USB out / ducker source of CH9/10 = slot 8, not the node index 6.
const BUS_PORTS: Record<string, { l: number; r: number }> = {
  "bus.stereo": { l: 256, r: 257 },
  "bus.stream": { l: 258, r: 259 },
  "bus.mix1": { l: 288, r: 289 },
  "bus.mix2": { l: 290, r: 291 },
  "bus.mon1": { l: 336, r: 337 },
  "bus.mon2": { l: 338, r: 339 },
};

/** Resolve a routing source node to its port ids (a channel uses its input slots). */
function sourcePorts(model: DeviceModel, nodeId: string): { l: number; r: number } | null {
  const bus = BUS_PORTS[nodeId];
  if (bus) return bus;
  const slots = channelInputSlots(model, nodeId);
  return slots ? { l: slots[0], r: slots[slots.length - 1] } : null;
}

/** Reverse: which source node owns a port id. Buses match their L/R; the rest are channel slots. */
export function nodeForPort(model: DeviceModel, port: number): string | null {
  for (const [id, p] of Object.entries(BUS_PORTS)) if (p.l === port || p.r === port) return id;
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const slots = channelInputSlots(model, n.id);
    if (slots && slots.includes(port)) return n.id;
  }
  return null;
}

/** microSD Rec track-pair slot nodes (out.sdrec.t1 …) in track order, with the
 *  two device track indices (y on param 736) each pair fills. Empty on models
 *  without a recorder. */
export function recordSlots(model: DeviceModel): { id: string; trackL: number; trackR: number }[] {
  const out: { id: string; trackL: number; trackR: number }[] = [];
  for (const n of model.nodes) {
    const m = /^out\.sdrec\.t(\d+)$/.exec(n.id);
    if (!m) continue;
    const k = Number(m[1]) - 1;
    out.push({ id: n.id, trackL: 2 * k, trackR: 2 * k + 1 });
  }
  return out;
}

/** Record-source port refs (L/R) for a node feeding an SD Rec track pair: a
 *  STEREO/MIX bus, a stereo channel (its two input slots), or a mono channel pair
 *  (its primary's slot L, the partner's slot R = L+1). Null if not a record source. */
function recordSourcePorts(model: DeviceModel, nodeId: string): { l: number; r: number } | null {
  const bus = BUS_PORTS[nodeId];
  if (bus) return bus;
  const slots = channelInputSlots(model, nodeId);
  if (!slots) return null;
  return slots.length === 2 ? { l: slots[0], r: slots[1] } : { l: slots[0], r: slots[0] + 1 };
}

/** One half a selector holds, decoded: the node the port belongs to and the part of it. */
export interface LaneRead {
  node: string;
  side: LaneSource;
}

/**
 * Decode one half a selector holds — a ROUTING_SELECTORS receiver's half or a microSD Rec track —
 * to the node `port` belongs to and the part of it: a bus's or a stereo channel's L or R side, or
 * a mono channel, `M`, at a record track as anywhere else (a MONO IN pair's second channel there is
 * that channel, not the R side of the pair the record list names). Null when no node owns the
 * port. A selector read has always taken what decodes; which of those the receiver may hold is the
 * caller's question.
 */
export function laneAtPort(model: DeviceModel, port: number): LaneRead | null {
  const node = nodeForPort(model, port);
  const p = node === null ? null : sourcePorts(model, node);
  if (node === null || !p) return null;
  const side: LaneSource | null = port === p.l ? (p.l === p.r ? "M" : "L") : port === p.r ? "R" : null;
  return side ? { node, side } : null;
}

/** Whether the plan holds the halves of a receiver apart: its wires of `kind` carry `lanes`. No
 *  write sends such a receiver anything — neither half, neither track — and the unit keeps what
 *  it holds there (`splitReceivers`). */
function heldApart(plan: Plan, to: string, kind: ConnectionKind): boolean {
  return plan.connections.some((c) => c.to === ref(to, "in") && c.kind === kind && c.lanes !== undefined);
}

// Physical input port-ref namespace (distinct from the bus/output one above):
// each selectable input source occupies an L/R mono-port pair. Analog mics are
// 0-3; the 0x100+ blocks are stereo sources. The "All Input" / "All USB DAW"
// menu entries are bulk-set actions, not sources, so they are not listed here.
// (These are the URX44V's ports; URX22/44 are assumed to share the scheme.)
const INPUT_PORTS: Record<string, [number, number]> = {
  "in.micline_1_2": [0, 1],
  "in.micline_3_4": [2, 3],
  "in.aux": [256, 257],
  "in.usbmain_a": [512, 513],
  "in.usbmain_b": [514, 515],
  "in.usbmain_c": [516, 517],
  "in.usbdaw_1_2": [544, 545],
  "in.usbdaw_3_4": [546, 547],
  "in.usbdaw_5_6": [548, 549],
  "in.usbdaw_7_8": [550, 551],
  "in.usbdaw_9_10": [552, 553],
  "in.usbdaw_11_12": [554, 555],
  "in.usbsub": [576, 577],
  "in.sdplay": [608, 609],
  "in.hdmi": [624, 625],
};

// Param 22's y axis is the flat physical input slot (0-11): mono CH1-4 take one
// slot each, then each stereo pair takes two (L then R). A channel node maps to
// its slot(s) — one for a mono node, an adjacent L/R pair for a stereo node.
export function channelInputSlots(model: DeviceModel, nodeId: string): number[] | null {
  let slot = 0;
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const span = isStereoChannel(n.id) ? 2 : 1;
    if (n.id === nodeId) return span === 2 ? [slot, slot + 1] : [slot];
    slot += span;
  }
  return null;
}

/** Input ports for a source node, or null if it is not a selectable input. */
export function inputPorts(nodeId: string): [number, number] | null {
  return INPUT_PORTS[nodeId] ?? null;
}

/** Reverse: which input node owns a port id (matches either its L or R). */
export function inputNodeForPort(port: number): string | null {
  for (const [id, [l, r]] of Object.entries(INPUT_PORTS)) if (l === port || r === port) return id;
  return null;
}

// Exclusive routing selectors driven by one incoming wire whose source resolves
// to a bus/channel port: [destNode, kind, paramL, paramR, yL, yR]. Every selector
// has both an L and an R slot (some reuse one param id at two y instances).
// `sourcePorts` maps the wire's source to its L/R port; the param's own encoding
// applies the tag (streaming) or not. An output patch also takes the two wires of a
// mono pair (monoPairOf), written L = the primary's slot, R = the partner's. A receiver
// whose wires carry `lanes` is written nothing (`heldApart`); the read decodes each half on
// its own (`laneAtPort`). Drives both emit and readback so the two directions cannot drift. (Input source and
// ducker key are bespoke — different namespace / per-instance shape — and stay
// separate below.)
export const ROUTING_SELECTORS: [string, ConnectionKind, ParamName, ParamName, number, number][] = [
  ["bus.stream", "source", "STREAM_SRC_L", "STREAM_SRC_R", 0, 0],
  ["out.usbmain_a", "patch", "USB_OUT_SRC_A", "USB_OUT_SRC_A", 0, 1],
  ["out.usbmain_b", "patch", "USB_OUT_SRC_B", "USB_OUT_SRC_B", 0, 1],
  ["out.usbmain_c", "patch", "USB_OUT_SRC_C", "USB_OUT_SRC_C", 0, 1],
  ["out.usbsub", "patch", "USB_OUT_SRC_SUB", "USB_OUT_SRC_SUB", 0, 1],
  ["bus.mon1", "source", "MONITOR_SRC_L", "MONITOR_SRC_R", 0, 0],
  ["bus.mon2", "source", "MONITOR_SRC_L", "MONITOR_SRC_R", 1, 1],
  ["out.main", "patch", "OUT_PATCH_MAIN", "OUT_PATCH_MAIN", 0, 1],
  ["out.line", "patch", "OUT_PATCH_LINE", "OUT_PATCH_LINE", 0, 1],
];

// OSC → bus assign on/off per output channel: which param + L/R instance (FX is
// mono, r = null). The oscillator can feed several buses, each independently.
export interface OscAssign {
  name: ParamName;
  l: number;
  r: number | null;
}
const OSC_ASSIGN: Record<string, OscAssign> = {
  "bus.stereo": { name: "OSC_ASSIGN_STEREO", l: 0, r: 1 },
  "bus.mix1": { name: "OSC_ASSIGN_MIX", l: 0, r: 1 },
  "bus.mix2": { name: "OSC_ASSIGN_MIX", l: 2, r: 3 },
  "bus.fx1": { name: "OSC_ASSIGN_FX", l: 0, r: null },
  "bus.fx2": { name: "OSC_ASSIGN_FX", l: 1, r: null },
};

/** OSC assign target for a bus, or null if the bus is not an OSC destination. */
export function oscAssign(busId: string): OscAssign | null {
  return OSC_ASSIGN[busId] ?? null;
}

/** Bus ids the oscillator can be assigned to, in display order. */
export const OSC_ASSIGN_BUSES = Object.keys(OSC_ASSIGN);

/** The oscillator's device-wide settings, by parameter id. */
const OSCILLATOR_SETTING: Readonly<Record<number, OscillatorSettingId>> = {
  [PARAMS.OSC_ON.id]: "oscillator.on",
  [PARAMS.OSC_LEVEL.id]: "oscillator.level",
  [PARAMS.OSC_MODE.id]: "oscillator.mode",
  [PARAMS.OSC_FREQ.id]: "oscillator.frequency",
  [PARAMS.OSC_BURST_WIDTH.id]: "oscillator.burst-width",
  [PARAMS.OSC_BURST_INTERVAL.id]: "oscillator.burst-interval",
};

/**
 * The control package's oscillator setting an address of `nodeId` holds (K35 "Oscillator and
 * meters"): the generator's own on the oscillator node, and on a bus it feeds the assign switch of
 * each of its sides — an FX bus, which is mono, by the bus alone. Undefined for any other address.
 */
export function oscillatorSettingAt(
  model: Pick<DeviceModel, "id">,
  nodeId: string,
  paramId: number,
  y: number,
): PackageSetting | undefined {
  if (nodeId === "bus.osc") {
    const id = OSCILLATOR_SETTING[paramId];
    return id === undefined || y !== 0 ? undefined : { model: model.id, id, target: {} };
  }
  const a = oscAssign(nodeId);
  const bus = BUS_TOKEN[nodeId];
  if (!a || !bus || paramId !== PARAMS[a.name].id) return undefined;
  const side = y === a.l ? "left" : a.r !== null && y === a.r ? "right" : undefined;
  if (side === undefined) return undefined;
  return { model: model.id, id: "oscillator.assign", target: a.r === null ? { bus } : { bus, side } };
}

/** `cmd`, an oscillator command of `nodeId`, written through the control package
 *  (`oscillatorSettingAt`); throws for an address the package holds no oscillator setting at. */
function viaOscillator(cmd: VdCommand, model: DeviceModel, nodeId: string): VdCommand {
  const setting = oscillatorSettingAt(model, nodeId, cmd.paramId, cmd.y);
  if (!setting) throw new Error(`${cmd.name} ${cmd.paramId}:${cmd.y} is no oscillator setting of ${nodeId}`);
  return viaPackageRaw(cmd, setting);
}

/** Insert FX for a node: which param, the instance(s) it writes, and its options. */
export interface InsertFxControl {
  param: number;
  /** The matching insert FX ON/OFF (bypass) param — 134 / 577 / 670. */
  onParam: number;
  /** Output bus (STEREO / MIX) rather than an input channel — the two use
   *  different option menus and different engine arrays. */
  isOutput: boolean;
  instances: number[];
  options: InsertFxOption[];
}

// MIX bus insert FX shares param 671 (output axis); each stereo MIX occupies the
// same L/R instance pair as its fader.
const MIX_INSERT_FX_INSTANCES: Record<string, number[]> = {
  "bus.mix1": [0, 1],
  "bus.mix2": [2, 3],
};

/**
 * Insert FX for a node, or null if it has none. The MONO IN channels (mono CH1-4)
 * carry the input effects (param 135); the STEREO master (578) and MIX buses
 * (671, L/R-linked) carry the output effects. Stereo input channels have none.
 */
export function insertFxControl(model: DeviceModel, nodeId: string): InsertFxControl | null {
  if (nodeId === "bus.stereo") {
    return {
      param: PARAMS.OUTPUT_INSERT_FX_STEREO.id,
      onParam: PARAMS.OUTPUT_INSERT_FX_ON_STEREO.id,
      isOutput: true,
      instances: [0],
      options: OUTPUT_INSERT_FX_OPTIONS,
    };
  }
  const mix = MIX_INSERT_FX_INSTANCES[nodeId];
  if (mix) {
    return {
      param: PARAMS.OUTPUT_INSERT_FX_MIX.id,
      onParam: PARAMS.OUTPUT_INSERT_FX_ON_MIX.id,
      isOutput: true,
      instances: mix,
      options: OUTPUT_INSERT_FX_OPTIONS,
    };
  }
  const cc = channelControl(model, nodeId);
  if (cc && !isStereoChannel(nodeId)) {
    return {
      param: PARAMS.INSERT_FX.id,
      onParam: PARAMS.INSERT_FX_ON.id,
      isOutput: false,
      instances: [cc.y],
      options: INSERT_FX_OPTIONS,
    };
  }
  return null;
}

/** Whether node `nodeId` writes its own Insert FX: every holder but the second member of a linked MONO IN pair,
 *  whose selector and On the unit moves with the primary's, both ways. */
export function writesInsertFx(model: DeviceModel, plan: Plan, nodeId: string): boolean {
  return !model.channelPairs.some(
    ([primary, secondary]) => secondary === nodeId && plan.nodeParams[primary]?.stereoLink === true,
  );
}

/** The control package's Insert-FX selector (`type`) or On setting of the holder node `nodeId`; throws for a node
 *  holding no Insert FX. */
export function insertFxHeadSetting(model: DeviceModel, nodeId: string, which: "type" | "on"): PackageSetting {
  const bus = nodeId === "bus.stereo" || MIX_INSERT_FX_INSTANCES[nodeId] ? BUS_TOKEN[nodeId] : undefined;
  if (bus) return { model: model.id, id: `bus.insert-fx.${which}`, target: { bus } };
  const channel = channelOf(nodeId);
  if (channel === undefined || isStereoChannel(nodeId)) throw new Error(`${nodeId} holds no Insert FX`);
  return { model: model.id, id: `channel.insert-fx.${which}`, target: { channel } };
}

/** The control package's parameter setting engine slot `slot` of the holder `nodeId` is for the effect selector
 *  raw `effectRaw`, or undefined for a slot no parameter of that effect names. */
export function insertFxParameterSetting(
  model: DeviceModel,
  nodeId: string,
  isOutput: boolean,
  effectRaw: number,
  slot: number,
): PackageSetting | undefined {
  const domain = isOutput ? "output" : "input";
  const effect = insertEffectOf(domain, effectRaw);
  const at = effect === undefined || effect === "none" ? undefined : insertParameterAt(domain, effect, slot);
  if (at === undefined) return undefined;
  if (isOutput) {
    const bus = BUS_TOKEN[nodeId]!;
    const target = { bus, effect, parameter: at.parameter, ...(at.band === undefined ? {} : { band: at.band }) };
    return { model: model.id, id: "bus.insert-fx.parameter", target } as PackageSetting;
  }
  const target = { channel: mixerChannelOf(nodeId), effect, parameter: at.parameter };
  return { model: model.id, id: "channel.insert-fx.parameter", target } as PackageSetting;
}

/** The control package's token for FX return `fxIndex` (0 = FX1). */
const fxBusOf = (fxIndex: number): "fx-1" | "fx-2" => (fxIndex === 0 ? "fx-1" : "fx-2");

/** The control package's FX type setting of FX return `fxIndex`. */
export function fxTypeSetting(model: Pick<DeviceModel, "id">, fxIndex: number): PackageSetting {
  return { model: model.id, id: "bus.fx.type", target: { bus: fxBusOf(fxIndex) } };
}

/** The control package's parameter setting array slot `slot` of FX return `fxIndex` is for type raw `type`, or
 *  undefined for a slot no parameter of that type names. A parameter read in another slot's value (REV-X Reverb
 *  Time) carries that value, `context` (Room Size). */
export function fxParameterSetting(
  model: Pick<DeviceModel, "id">,
  fxIndex: number,
  type: number,
  slot: number,
  context?: number,
): PackageSetting | undefined {
  const bus = fxBusOf(fxIndex);
  const effect = fxEffectOf(bus, type);
  const at = effect === undefined ? undefined : fxParameterAt(effect, slot);
  if (at === undefined) return undefined;
  const contextual = fxContextSlot(effect!, at.parameter) !== undefined;
  return {
    model: model.id,
    id: "bus.fx.parameter",
    target: { bus, effect, parameter: at.parameter },
    ...(contextual && context !== undefined ? { roomSize: context } : {}),
  } as PackageSetting;
}

/** Which parameters a device write / diff covers: everything the plan implies,
 *  or only what the device stores in a scene ("scene" drops the sceneExternal
 *  catalog entries — see params.ts and core/scene-scope.ts). Diagnostics
 *  (compare / self-test / prepare) always run "all". */
export type WriteScope = "all" | "scene";

/** Bit layout of a packed address key: y in the low ADDR_SHIFT bits, x above it,
 *  paramId above that. The widths hold every address the app can emit with an order
 *  of magnitude to spare (across the whole PARAMS catalog and all three models'
 *  default plans: paramId <= 891, x == 0, y <= 18) and keep the key a
 *  non-negative int32, which is what makes the Map lookup cheap. An address outside
 *  them would fold onto another one and silently drop that command's write, so
 *  translate.test.ts pins both the ranges and the injectivity. */
const ADDR_SHIFT = 10;
const ADDR_MASK = (1 << ADDR_SHIFT) - 1;

/**
 * A device address as a map key. Shared with live.ts, whose snapshot and follow
 * index key on it: this decides WHICH COMMANDS COLLAPSE and that decides WHAT THE
 * SNAPSHOT KEYS ON, so a second spelling would let a collapsed command miss its
 * snapshot entry.
 *
 * Packed into one integer rather than a "paramId:x:y" string: the string keying was
 * the collapse's entire cost, and the packed key builds the same map several times
 * faster. The string form survives as the published one (LiveSync.snapshotEntries,
 * read by the trace probe and the race harness), rendered by formatAddrKey off the
 * cold path.
 */
export const addrKey = (paramId: number, x: number, y: number): number =>
  (paramId << (ADDR_SHIFT * 2)) | (x << ADDR_SHIFT) | y;

export const cmdAddr = (c: VdCommand): number => addrKey(c.paramId, c.x, c.y);

/** A packed key back as "paramId:x:y" — the form the trace probe and the race
 *  harness read off LiveSync.snapshotEntries(). Probe-only, so it stays out of
 *  every hot path that builds or looks up a key. */
export const formatAddrKey = (key: number): string =>
  `${key >>> (ADDR_SHIFT * 2)}:${(key >>> ADDR_SHIFT) & ADDR_MASK}:${key & ADDR_MASK}`;

/**
 * Collapse a repeated device address down to ONE command, keeping the LAST.
 *
 * An insert effect's parameters live in one engine array per effect FAMILY,
 * addressed `engine:0:slot` with no channel axis (see insert-fx-effect.ts), so
 * two nodes holding the same family emit the same addresses carrying their own
 * values. Last-wins matches what the device ends up holding either way: an
 * ordered sendCommands (client.ts) applies the commands in list order, so the
 * last one is the value left standing on the unit.
 *
 * The survivor stays at its OWN index rather than being hoisted to the first
 * occurrence's: a type selector repopulates the engine array it binds with that
 * type's defaults (insert-fx-effect.ts), so a hoisted survivor would be written
 * before the later owner's selector and erased by it, leaving the unit holding
 * neither owner's value.
 *
 * A dropped command whose value the survivor already carries is no loss (the
 * state every device readback produces), so only differing ones are stamped onto
 * the survivor as `shadowed` — what the surfaces report.
 */
export function collapseSharedAddrs(commands: VdCommand[]): VdCommand[] {
  const keys = new Int32Array(commands.length);
  const lastIndex = new Map<number, number>();
  let repeated = false;
  for (let i = 0; i < commands.length; i++) {
    const key = cmdAddr(commands[i]);
    keys[i] = key;
    if (lastIndex.has(key)) repeated = true;
    lastIndex.set(key, i);
  }
  if (!repeated) return commands;
  const shadowed = new Map<number, string[]>();
  const out: VdCommand[] = [];
  // One forward pass: lastIndex holds the LAST index of an address, so every
  // shadowed owner sits before its survivor and its list is complete by the time
  // the survivor is reached.
  for (let i = 0; i < commands.length; i++) {
    const keep = lastIndex.get(keys[i])!;
    if (keep !== i) {
      if (commands[i].vdValue !== commands[keep].vdValue) {
        // Emission order, duplicates kept as-is: a group whose owner repeats stays
        // visible rather than being filtered into silence.
        const owner = commands[i].node ?? "?";
        const list = shadowed.get(keep);
        if (list) list.push(owner);
        else shadowed.set(keep, [owner]);
      }
      continue;
    }
    const dropped = shadowed.get(i);
    out.push(dropped ? { ...commands[i], shadowed: dropped } : commands[i]);
  }
  return out;
}

/** One address's set of plan owners: the one whose value reaches the device, and
 *  the ones whose differing values the collapse dropped. */
export interface SharedOwners {
  /** Owner node whose command survived (undefined for a global address). */
  kept?: string;
  /** Owner nodes whose commands were dropped, in emission order. */
  dropped: string[];
}

/** Identity of one owner set. The grouping below and the report latch (collisionKey)
 *  spell it here rather than each for itself: two spellings that drift make live.ts
 *  group by one rule and compare by another, so a standing collision either
 *  re-reports every flush or a new one is swallowed. */
const ownerKey = (kept: string | undefined, dropped: readonly string[]): string => `${kept ?? ""}<${dropped.join("+")}`;

/** The owner sets a collapsed command list reports, grouped so the several slots
 *  one shared engine array carries read as ONE collision, in emission order.
 *  A survivor with no owner node is a global address: nothing global collides
 *  today, and one that did would want a message of its own rather than this
 *  node-names-two-nodes one, so it is skipped instead of naming an empty node. */
export function collisionOwners(commands: readonly VdCommand[]): SharedOwners[] {
  const groups: SharedOwners[] = [];
  const seen = new Set<string>();
  for (const c of commands) {
    if (!c.shadowed?.length || !c.node) continue;
    const key = ownerKey(c.node, c.shadowed);
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ kept: c.node, dropped: [...c.shadowed] });
  }
  return groups;
}

/** Language-independent identity of an owner set — what a report latches on.
 *  Values are deliberately excluded, so a drag does not re-report while a change
 *  of contenders does. Empty string when nothing collided. */
export function collisionKey(owners: readonly SharedOwners[]): string {
  return owners.map((o) => ownerKey(o.kept, o.dropped)).join(";");
}

/**
 * Translate a plan into the list of vd value-set commands it currently implies.
 * Deterministic and side-effect free; the same plan always yields the same list,
 * so callers can diff it for a confirm-before-send preview. `scope` filters the
 * finished list by ParamName, so the scene boundary cannot drift from the
 * catalog flags — and the same filter scopes every consumer (write diff, live
 * snapshot / flush, follow notify registration) at this one chokepoint.
 *
 * One device address yields exactly one command: a repeated address is collapsed
 * to its last (collapseSharedAddrs), before the scope filter so the scene subset
 * stays the full list filtered by ParamName. What that dropped is reported by the
 * live status line, the write confirm and the compare report.
 */
export interface EmitOptions {
  /**
   * Also emit the values the **device** drives, which this function otherwise leaves
   * alone — today the 4-band PEQ while EQ 1-knob is on. Not authoring them is the
   * right default and stays it: the app must not model what the unit computes.
   *
   * The self-test's restore is the one caller that needs them, and for a different
   * reason than mirroring. Putting a unit back exactly as it was found is not the same
   * act as writing a plan onto it: a unit found with 1-knob ON has its bands written by
   * every sweep pass (the sweep flips 1-knob off) and emitted by no restore, so its
   * VISIBLE EQ ends changed under a verdict that says it was restored.
   *
   * A band gain written while 1-knob is on is accepted (response_code 200) and holds —
   * the unit does not re-derive over it. Ordering is what matters instead: writing the
   * 1-knob LEVEL while it is on makes the unit recompute base x level/50, so the bands
   * must go out AFTER the 1-knob chain, which is the order below; sent the other way
   * round, a band is rescaled by the LEVEL write.
   */
  includeDeviceDriven?: boolean;
  /**
   * Emit a MONO IN pair's PAN/BAL as the plan holds it, where a write to the unit bounds it to PAN
   * on an unlinked pair (`panBalRule`). A plan holds BAL there only when it read it off a unit
   * holding it, since every edit and a load keep PAN, so the two callers that act on what the
   * unit holds ask for it. Live sync: bounded, a converge set off by any other edit writes PAN
   * over the unit's value. The self-test's restore: bounded, the BAL goes out only in the
   * write-back after the restore, behind the pans, and the unit centres the pair's pans when it
   * takes BAL.
   */
  asRead?: boolean;
  /**
   * Also emit the input stage of every jack and every D.Gain source the model has, whether
   * or not a channel reads it. A write sends only the ones some channel reads; Compare with
   * device, which reads and never writes, compares them all.
   */
  everyInputHolder?: boolean;
}

/**
 * The insert-FX value the device path acts on for a node: what the plan holds, or No Effect
 * where the node's own control does not carry it.
 *
 * An off-menu value is coerced rather than written — the device would take it verbatim and
 * could bind an effect the plan never named — and it reaches a plan through a file, a
 * `?plan=` link or a device read, none of which the loader gates. **Every surface that
 * offers to EDIT the held effect has to ask this too**: a bus holding a channel effect made
 * the tuning screen open a live editor over an engine array that never receives a single
 * write, which is the split this one answer exists to close.
 */
export function effectiveInsertFx(model: DeviceModel, plan: Plan, nodeId: string): number | undefined {
  const ifx = insertFxControl(model, nodeId);
  const v = plan.nodeParams[nodeId]?.insertFx;
  if (!ifx || v === undefined) return undefined;
  return ifx.options.some((o) => o.value === v) ? v : INSERT_FX_NONE;
}

/** What a write makes of one node's insert FX, in the terms the WIRE sees. */
export interface InsertFxWireState {
  /** The selector as sent: an off-menu value is No Effect, which is what `effectiveInsertFx`
   *  already decides for every surface that asks. */
  selector: number;
  /** The bypass as sent, or null where the write does not send it at all — with No Effect
   *  selected the unit ignores the switch, so the plan's value never leaves. */
  on: number | null;
  /** The engine commands, addressed and encoded, in emit order. Empty for a selector with
   *  no family: No Effect writes no engine parameter. */
  params: string[];
}

/**
 * The insert-FX state a write would leave on the unit for one node.
 *
 * Its reason for existing is comparison — two documents, or the two members of a STEREO-linked
 * pair, differ in a way that MATTERS only where this differs. Stored values do not answer that:
 * an off-menu selector and No Effect are one state, `true` and `1` are one bypass, a bypass
 * beside No Effect is not sent at all, and an engine value belonging to another family is not
 * sent either. So it is computed HERE, from the same helpers the emit loop below uses, rather
 * than modelled a second time somewhere a rule change would not reach.
 *
 * Null where the node has no insert FX, or where the document says nothing about it — the
 * loop below skips such a node too. Callers comparing documents should fill the plan first,
 * since the write sees a completed one.
 */
export function insertFxWireState(model: DeviceModel, plan: Plan, nodeId: string): InsertFxWireState | null {
  const ifx = insertFxControl(model, nodeId);
  const np = plan.nodeParams[nodeId] ?? {};
  if (!ifx || np.insertFx === undefined) return null;
  const selector = effectiveInsertFx(model, plan, nodeId) ?? INSERT_FX_NONE;
  const out: VdCommand[] = [];
  const fam = insertFxFamilyOf(selector);
  if (fam)
    pushInsertFxEffectCommands(
      out,
      model,
      nodeId,
      ifx.isOutput,
      selector,
      insertFxEngine(fam, ifx.isOutput),
      fam,
      np.insertFxParams,
      false,
    );
  return {
    selector,
    on: np.insertFxOn !== undefined && selector !== INSERT_FX_NONE ? (np.insertFxOn ? 1 : 0) : null,
    params: out.map((c) => `${c.name}:${c.paramId}:${c.x}:${c.y}:${c.vdValue}`),
  };
}

export function planToCommands(
  model: DeviceModel,
  plan: Plan,
  scope: WriteScope = "all",
  emit: EmitOptions = {},
): VdCommand[] {
  const commands = collapseSharedAddrs(buildCommands(model, plan, emit));
  if (scope === "all") return commands;
  return commands.filter((c) => (PARAMS[c.name] as ParamSpec).sceneExternal !== true);
}

/**
 * The commands a plan implies BEFORE the collapse — the only view in which a shared
 * address is visible AS a repeat. Exported for the contract test that pins which
 * families share one: asked of planToCommands, "no address repeats" and "one ParamName
 * per address" are true by construction of the collapse and pin nothing.
 *
 * Nothing that talks to a device may use this: a repeated address sends the losing
 * owner's value and then overwrites it, which is the defect the collapse removes.
 */

/** The plan, with its node parameters recording every read of a value they carry.
 *
 *  A Proxy rather than a key threaded through each of the emit's hundred-odd command sites:
 *  the value a command is built from is READ immediately before it is built, so the read is
 *  where the two meet, and recording it there keeps them from drifting the way a second
 *  spelling kept by hand at every site would.
 *
 *  Every string property, carried or not: the emit asks for a key before it decides whether to
 *  send one, and asking is how it finds out. What keeps an absent key from naming the command
 *  that follows it is the value test where the command is built — the key held nothing, so it
 *  is not the value that went out. A prototype method fails the same test. */
function recordingParams(
  nodeParams: Plan["nodeParams"],
  read: (name: string, value: unknown) => void,
): Plan["nodeParams"] {
  const out: Plan["nodeParams"] = {};
  for (const [nodeId, params] of Object.entries(nodeParams)) {
    out[nodeId] = recording(params, (path) => nodeParamContestPath(nodeId, path.join(".")), read) as NodeParams;
  }
  return out;
}

/** The same for each wire's params, named the way the differ names one. A wire's endpoints and
 *  kind are read too, to find it, and are not values a command carries. */
function recordingConnections(
  connections: Plan["connections"],
  read: (name: string, value: unknown) => void,
): Plan["connections"] {
  return connections.map((c) =>
    c.params
      ? {
          ...c,
          params: recording(c.params, (path) => connParamContestKey(c.from, c.to, path.join(".")), read) as ConnParams,
        }
      : c,
  );
}

/** `value`, recording every read of a leaf it carries under the name `nameOf` gives its path. */
function recording(
  value: unknown,
  nameOf: (path: string[]) => string,
  read: (name: string, value: unknown) => void,
  path: string[] = [],
): unknown {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value as object, {
    get(target, prop, receiver) {
      const held = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string") return held;
      if (held !== null && typeof held === "object") return recording(held, nameOf, read, [...path, prop]);
      read(nameOf([...path, prop]), held);
      return held;
    },
  });
}

/**
 * What produced the value of each command a write under `scope` would send, keyed by address.
 *
 * The join a caller needs to say whether the operator chose what a write is about to change.
 * A key that merely GATES a command — a channel's insert-FX selector, its comp/EQ order —
 * needs no entry of its own: it owns the value of its OWN command, on the same node, so a
 * write that is actually changing the selector already names the strip through it. Read as
 * though a gate owned what it gates, an operator editing one engine parameter under a selector
 * they fetched from the unit is told they are changing something they did not choose, and
 * nothing about that write touches the selector.
 *
 * Answers per address AFTER the collapse, so a shared address answers for the owner that
 * survives it, and under the same scope rule the emit uses. `undefined` for an address whose
 * command carries no record at all — a state the caller must not read as "nobody supplied it".
 */
export function planToCommandOrigins(
  model: DeviceModel,
  plan: Plan,
  scope: WriteScope = "all",
): Map<number, string | null | undefined> {
  const cursor: NonNullable<typeof originCursor> = {};
  const read = (name: string, value: unknown): void => {
    cursor.fresh = { name, value };
  };
  const proxied = {
    ...plan,
    nodeParams: recordingParams(plan.nodeParams, read),
    connections: recordingConnections(plan.connections, read),
    nodeColors: recording(plan.nodeColors, ([id]) => nodeColorContestKey(id), read) as Plan["nodeColors"],
  };
  originCursor = cursor;
  let commands: VdCommand[];
  try {
    commands = buildCommands(model, proxied);
  } finally {
    originCursor = null;
  }
  const origins = new Map<number, string | null | undefined>();
  for (const c of collapseSharedAddrs(commands)) {
    if (scope !== "all" && (PARAMS[c.name] as ParamSpec).sceneExternal === true) continue;
    origins.set(cmdAddr(c), c.origin);
  }
  return origins;
}

export function planToCommandsUncollapsed(model: DeviceModel, plan: Plan): VdCommand[] {
  return buildCommands(model, plan);
}

function buildCommands(model: DeviceModel, plan: Plan, emit: EmitOptions = {}): VdCommand[] {
  const out: VdCommand[] = [];
  // Owner-node stamping for the device-follow index: own(id) attributes every
  // command pushed since the last own() call to `id`. `mark` auto-advances, so a
  // single own(id) at the end of each per-node block (or iteration) covers that
  // node's commands — including those pushed by the push* helpers. Any block that
  // can push then `continue` must call own(id) before the continue so its commands
  // are not mis-attributed to the next iteration's node.
  let mark = 0;
  const own = (id: string | undefined): void => {
    for (let i = mark; i < out.length; i++) if (out[i].node === undefined) out[i].node = id;
    mark = out.length;
  };
  // Sample rate (global y0, raw Hz). A top-level plan scalar (always set), so it is
  // emitted unconditionally as absolute state. Writing it re-clocks the hardware;
  // only 766 is sent (843 auto-follows). See params.ts SAMPLE_RATE.
  //
  // Emitted FIRST so the rest of the write lands on a device already clocked the way
  // the plan says. Re-clocking is the largest single thing a write can do to the
  // hardware, and everything after it is a value meant to hold under that clock.
  // A rate-changing write completes, with the commands that follow the re-clock all
  // reaching the device.
  //
  // Written through the control package (K35 "Device controls, integration and panel
  // selection"), whose write reads Follow USB first, and the microSD recorder on a model with
  // one, and refuses while Follow USB is on or the recorder holds a file. The rate settle has
  // asked both before anything is sent; the package's own read is the last word.
  out.push(viaPackageRaw(command("SAMPLE_RATE", 0, plan.sampleRate), deviceSetting(model.id, "device.sample-rate")));
  own(undefined);

  // Channel node parameters: ON / HPF / polarity / COMP-EQ type / Rec Point / dynamics.
  for (const node of model.nodes) {
    if (node.kind !== "channel") continue;
    const np = plan.nodeParams[node.id];
    if (!np) continue;
    const cc = channelControl(model, node.id);
    if (!cc) continue;
    const first = out.length;
    if (np.on !== undefined)
      out.push(
        viaChannel(rawCommand("CH_ON", cc.on, "bool", cc.y, np.on ? 1 : 0), model, "channel.on", node.id, !!np.on),
      );
    if (cc.hasHpf && np.hpf !== undefined) out.push(command("HPF_ON", cc.y, np.hpf ? 1 : 0));
    // Only a stop the link takes: one outside its window is refused, which would stop the
    // whole write, so that value stays in the plan and the address is followed instead.
    const hpfFreq = hpfFreqSent(cc.hasHpf, np.hpfFreq);
    if (hpfFreq !== null) out.push(command("HPF_FREQ", cc.y, hpfFreq));
    // Polarity invert: one toggle (mono) or two independent L/R (stereo).
    for (const ph of cc.phases) {
      const v = np[ph.key];
      if (v !== undefined) {
        const side = ph.side === "L" ? "left" : ph.side === "R" ? "right" : undefined;
        const cmd = rawCommand(ph.name, ph.param, "bool", ph.y, v ? 1 : 0);
        out.push(viaChannel(cmd, model, "channel.polarity", node.id, v ? "inverted" : "normal", side));
      }
    }
    // COMP/EQ type (COMP->EQ vs SSMCS) is a MONO IN channel feature (= mic strip).
    if (cc.hasMicStrip && np.compEqType !== undefined)
      out.push(command("COMP_EQ_TYPE", cc.y, boundEnum(np.compEqType, COMP_EQ_OPTIONS, COMP_EQ_COMP_FIRST)));
    // Rec Point: per-channel record / direct-out tap (cc.recPoint = mono 137 /
    // stereo 264, resolved by channelControl like fader/on/pan).
    if (np.recPoint !== undefined) {
      const ssmcs = cc.hasMicStrip && (np.compEqType ?? COMP_EQ_COMP_FIRST) === COMP_EQ_SSMCS;
      const cmd = rawCommand(
        "REC_POINT",
        cc.recPoint,
        "enum",
        cc.y,
        admitLeaf(recPointRule(!cc.hasMicStrip, ssmcs), np.recPoint),
      );
      out.push(viaChannelRaw(cmd, model, "channel.rec-point", node.id));
    }
    // Channel-strip section ON (GATE/COMP/EQ). The active COMP/EQ bank follows the
    // type; polarity per toggle. Stereo channels expose only EQ.
    for (const sec of channelSections(model, node.id, np.compEqType ?? COMP_EQ_COMP_FIRST)) {
      const v = np[sec.key];
      if (v !== undefined) out.push(rawCommand(sec.name, sec.param, "bool", sec.y, v ? sec.onValue : 1 - sec.onValue));
    }
    // Input EQ 1-knob (mono COMP->EQ / stereo channels). When on, the device
    // drives the bands, so the band commands below are skipped.
    const iok = eqOneKnob(model, node.id, np.compEqType ?? COMP_EQ_COMP_FIRST);
    if (iok && np.eqOneKnob) pushEqOneKnobCommands(out, iok, np.eqOneKnob, np.eqOneKnobBase);
    // Input 4-band PEQ band values (mono COMP->EQ mode / stereo channels).
    const ieq = inputEq(model, node.id, np.compEqType ?? COMP_EQ_COMP_FIRST);
    if (ieq && np.eqBands && (emit.includeDeviceDriven || !np.eqOneKnob?.on)) pushEqBandCommands(out, ieq, np.eqBands);
    // Input GATE / COMP detail values (MONO IN channels; COMP only in COMP->EQ).
    const dyn = channelDynamics(model, node.id, np.compEqType ?? COMP_EQ_COMP_FIRST);
    if (dyn) {
      if (np.gate) pushDynCommands(out, dyn.gate, dyn.y, np.gate as Record<string, number | undefined>);
      if (dyn.comp && np.comp) {
        // While the COMP 1-knob or Auto Makeup is on the device owns the values
        // `compDeviceDriven` names, so they are skipped for the same reason the EQ bands are
        // above. Emitting them is not merely redundant: anything that re-sends the plan's copy
        // after the unit has computed puts the operator's earlier values back on the unit,
        // which is what a converge sharing the flush does (it reads the unit, sees the
        // computed values differ from the plan, and writes the plan's). The two switches and
        // the level stay authored.
        const driven = emit.includeDeviceDriven ? new Set<string>() : compDeviceDriven(np.comp);
        const deviceDriven = (key: string): boolean => driven.has(key);
        pushDynCommands(
          out,
          dyn.comp.filter((f) => !deviceDriven(f.key)),
          dyn.y,
          np.comp as Record<string, number | undefined>,
        );
        if (np.comp.knee !== undefined && !deviceDriven("knee"))
          out.push(command("COMP_KNEE", dyn.y, boundEnum(np.comp.knee, COMP_KNEE_OPTIONS, COMP_KNEE_DEFAULT)));
        if (np.comp.autoMakeup !== undefined) out.push(command("COMP_AUTO_MAKEUP", dyn.y, np.comp.autoMakeup ? 1 : 0));
        if (np.comp.oneKnob !== undefined) out.push(command("COMP_ONE_KNOB", dyn.y, np.comp.oneKnob ? 1 : 0));
        // COMP 1-knob level is a passthrough 0..100 raw (enum encoding), bounded here.
        if (isRaw(np.comp.oneKnobLevel))
          out.push(command("COMP_ONE_KNOB_LEVEL", dyn.y, boundRaw(np.comp.oneKnobLevel, 0, 100)));
      }
      // SSMCS detail (MONO IN, SSMCS mode). Comp/EQ section ON are emitted above
      // via channelSections (compOn/eqOn). Sweet Spot Data is a string param, so it
      // rides the string-write path (planToNameWrites), not this numeric catalog.
      // All values here raw.
      if (!dyn.comp && cc.hasMicStrip && (np.compEqType ?? COMP_EQ_COMP_FIRST) === COMP_EQ_SSMCS) {
        pushSsmcsCommands(out, model, node.id, dyn.y, np.ssmcs);
      }
    }
    // The channel's processing goes out through the control package (K35 "Channel processing"),
    // each command chosen as above: which bank the mode selects, what the unit drives, the order.
    wrapProcessing(out, first, model, mixerChannelOf(node.id), ieq);
    own(node.id);
  }

  // MONO IN pair-level CH SETTING: Signal Type (stereo link) and PAN/BAL mode, both
  // held on the pair's primary (odd) channel and written there only, through the control
  // package: Signal Type (23, 1 = STEREO link / 0 = MONO x2) once at the primary, which links
  // or unlinks the whole pair (the unit sets the partner's with it), and PAN/BAL (891,
  // 0 = PAN / 1 = BAL), bounded by `panBalRule` as a load bounds it, so an unlinked pair is written
  // PAN. Both reset dependent device state, so live must converge. Commands are attributed to the
  // primary node.
  //
  // Emitted BEFORE the two connection blocks below: switching either selector makes
  // the unit slam the pair's CH_PAN and every bus send's pan (BAL→PAN hard-pans to ±63,
  // PAN→BAL and unlinking centre), so a pan written ahead of the selector is discarded
  // by the device. The selector leads and the plan's pans land on top.
  for (const [primary] of model.channelPairs) {
    const np = plan.nodeParams[primary];
    if (!np) continue;
    const py = channelControl(model, primary)?.y;
    if (py === undefined) continue;
    if (np.stereoLink !== undefined)
      out.push(
        viaChannel(
          command("SIGNAL_TYPE", py, np.stereoLink ? 1 : 0),
          model,
          "channel.stereo-link",
          primary,
          !!np.stereoLink,
        ),
      );
    if (np.panBal !== undefined)
      out.push(
        viaChannelRaw(
          command(
            "PAN_BAL",
            py,
            emit.asRead
              ? boundEnum(np.panBal, PAN_BAL_OPTIONS, PAN_BAL_PAN)
              : admitLeaf(panBalRule(np.stereoLink), np.panBal),
          ),
          model,
          "channel.pan-mode",
          primary,
        ),
      );
    own(primary);
  }

  // The MIX buses' BUS Type (587, both out instances) and Pan Link (589, the L instance: MIX1 =
  // 0, MIX2 = 2), in that order and ahead of every pan and send below. Writing BUS Type turns
  // the MIX's Pan Link off, so the switch goes after it. It also resets the MIX's whole send
  // bank, later than the sends written behind it in the same pass, and the converge a BUS Type
  // write takes puts the bank back in the round after. While Pan Link is on, the unit sets every
  // send pan into that MIX to its source's own PAN / BAL, keeps it there as the source moves,
  // and moves the source when a send pan is written — all without a notify. So the send pans
  // into a linked MIX are not written at all, a restore's device-driven values included: the
  // unit derives them from the source pans written below, and a send pan written there would
  // move its source instead. A switch-off lands after the send pans written behind it in the
  // same pass, so each of them moves its source; the converge's next round reads that source
  // back as a residual and puts it back.
  const panLinked = new Set<string>();
  for (const node of model.nodes) {
    const mix = MIX_FADER_INSTANCES[node.id];
    if (!mix) continue;
    const np = plan.nodeParams[node.id];
    // Through the control package, once at the MIX's L instance: the R one follows on the unit.
    if (np?.busType !== undefined) {
      const busType = command("BUS_TYPE", mix[0], boundEnum(np.busType, BUS_TYPE_OPTIONS, BUS_TYPE_VARI));
      out.push(viaPackageRaw(busType, busSetting(model, node.id, "bus.type")));
    }
    const panLink = np?.panLink;
    if (panLink !== undefined) {
      if (panLink) panLinked.add(node.id);
      out.push(viaPackageRaw(command("PAN_LINK", mix[0], panLink ? 1 : 0), busSetting(model, node.id, "bus.pan-link")));
    }
    own(node.id);
  }

  for (const conn of plan.connections) {
    // Fixed main path into STEREO: the channel's CH_FADER / CH_PAN, or the FX
    // channel's FX_CHANNEL_FADER / FX_CHANNEL_BAL — the source's main level / pan.
    if (parseRef(conn.to).nodeId !== "bus.stereo" || !isFixedConnection(model, conn.from, conn.to)) continue;
    const fromId = parseRef(conn.from).nodeId;
    const cc = channelControl(model, fromId);
    if (cc) {
      // Each value is read right before the command carrying it is built, which is what names the
      // command's origin (`stampOrigin`).
      const level = conn.params?.level ?? SEND_LEVEL_UNNAMED_DB;
      const fader = rawCommand("CH_FADER", cc.fader, "level", cc.y, level);
      out.push(viaChannel(fader, model, "channel.fader", fromId, faderValue(level)));
      const pan = conn.params?.pan ?? 0;
      const panCmd = rawCommand("CH_PAN", cc.pan, "pan", cc.y, pan);
      out.push(viaChannel(panCmd, model, "channel.pan", fromId, clamp(pan, CHANNEL_PAN_MIN, CHANNEL_PAN_MAX)));
      // → STEREO bus assign ON (post-fader, firmware V1.3). Ships ON; distinct from
      // the channel master CH_ON (emitted above from np.on).
      const assign = conn.params?.on ?? true;
      const assignCmd = rawCommand("STEREO_ASSIGN_ON", cc.stereoOn, "bool", cc.y, assign ? 1 : 0);
      out.push(viaChannel(assignCmd, model, "channel.stereo-assign", fromId, assign));
    } else {
      const fxY = fxChannelIndex(fromId);
      const mixL = MIX_FADER_INSTANCES[fromId]?.[0];
      // The FX return's fader, balance and STEREO assign are its bus's own, through the control package.
      const via = (cmd: VdCommand, id: BusSettingId): VdCommand => viaPackageRaw(cmd, busSetting(model, fromId, id));
      if (fxY !== null) {
        const level = conn.params?.level ?? SEND_LEVEL_UNNAMED_DB;
        out.push(via(rawCommand("FX_CHANNEL_FADER", PARAMS.FX_CHANNEL_FADER.id, "level", fxY, level), "bus.fader"));
        const bal = rawCommand("FX_CHANNEL_BAL", PARAMS.FX_CHANNEL_BAL.id, "pan", fxY, conn.params?.pan ?? 0);
        out.push(via(bal, "bus.balance"));
        const assign = (conn.params?.on ?? true) ? 1 : 0;
        out.push(via(rawCommand("STEREO_ASSIGN_ON", FX_STEREO_ASSIGN_ON, "bool", fxY, assign), "bus.stereo-assign"));
      } else if (mixL !== undefined) {
        // MIX 1/2 → STEREO "TO ST": an ON/OFF switch at the MIX's L instance (off
        // by default, factory). No level/pan — the send is fixed routing.
        out.push(via(command("TO_ST", mixL, (conn.params?.on ?? false) ? 1 : 0), "bus.stereo-assign"));
      }
    }
    own(fromId);
  }

  // CH / FX-channel → MIX/FX bus sends — written as absolute state over every
  // send-capable pair. Every send is fixed (always wired), so its routing is a
  // constant and its on/off lives in conn.params.on (SEND_ON = params.on ?? true);
  // a pair the plan is missing a wire for (an old plan loaded without the fixed
  // seed) is treated as off. Params: level / pan(BAL) / PRE-POST tap. Each goes through the control
  // package once, at the send's L slot: a send into a MIX moves its R slot on the unit (the URX44 is
  // taken to behave as the URX44V).
  for (const node of model.nodes) {
    if (node.kind !== "channel" && fxChannelIndex(node.id) === null) continue;
    for (const bus of model.nodes) {
      if (bus.kind !== "bus") continue;
      const sc = sendControl(model, node.id, bus.id);
      if (!sc) continue;
      const conn = plan.connections.find((c) => c.from === ref(node.id, "out") && c.to === ref(bus.id, "in"));
      const send = (cmd: VdCommand, id: SendSettingId): VdCommand =>
        viaPackageRaw(cmd, sendSetting(model, node.id, bus.id, id));
      if (!conn) {
        out.push(send(rawCommand("SEND_ON", sc.on[0]!, "bool", sc.y, 0), "send.on"));
        continue;
      }
      const level = conn.params?.level ?? SEND_LEVEL_UNNAMED_DB;
      out.push(send(rawCommand("SEND_LEVEL", sc.level[0]!, "level", sc.y, level), "send.level"));
      if (!panLinked.has(bus.id) && sc.pan.length)
        out.push(send(rawCommand("SEND_PAN", sc.pan[0]!, "pan", sc.y, conn.params?.pan ?? 0), "send.pan"));
      out.push(send(rawCommand("SEND_ON", sc.on[0]!, "bool", sc.y, (conn.params?.on ?? true) ? 1 : 0), "send.on"));
      // CH -> FX taps are read-only (broker max_value=0 rejects a PRE write); they
      // are read back but never written. Other taps are settable. See sendTapWritable.
      if (sendTapWritable(model, conn.from, conn.to))
        out.push(send(rawCommand("SEND_TAP", sc.tap, "bool", sc.y, conn.params?.tap === "pre" ? 1 : 0), "send.tap"));
    }
    own(node.id);
  }

  // Bus output faders: STEREO master (581, single) and MIX (674, L/R-linked).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const bf = busFader(node.id);
    const np = plan.nodeParams[node.id];
    if (!bf || np?.level === undefined) continue;
    // Through the control package, once at the bus's first instance: a MIX's R one follows on the unit.
    const fader = rawCommand(bf.name, bf.param, "level", bf.instances[0]!, np.level);
    out.push(viaPackageRaw(fader, busSetting(model, node.id, "bus.fader")));
    own(node.id);
  }

  // Bus master balance / pan: STEREO master (583, single) and MIX (676, L/R-linked).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const bb = busBalance(node.id);
    const np = plan.nodeParams[node.id];
    if (!bb || np?.pan === undefined) continue;
    const balance = rawCommand(bb.name, bb.param, "pan", bb.instances[0]!, np.pan);
    out.push(viaPackageRaw(balance, busSetting(model, node.id, "bus.balance")));
    own(node.id);
  }

  // FX-channel effects: EFFECT TYPE + parameter array for each FX channel the plan
  // DESCRIBES. An absent fxEffect writes nothing — and the load path never leaves one
  // absent, since `fillFactoryParams` completes a document from the model's factory
  // values, so what reaches here without one is a plan no loader touched. The EFFECT
  // TYPE write is not recoverable: it refills the engine array with that type's
  // defaults, and selecting the old type back does not bring the old values with it,
  // which is what the write confirm names the affected strips for.
  // Once the section IS present the whole channel is authored, selector included: the
  // array is absolute state, and a type write would refill the slots the plan left out
  // anyway. There is no partial FX write.
  for (const node of model.nodes) {
    const fxY = fxChannelIndex(node.id);
    if (fxY === null) continue;
    const fx = plan.nodeParams[node.id]?.fxEffect;
    if (fx) pushFxEffectCommands(out, model, fxY, fx, emit.includeDeviceDriven === true);
    own(node.id);
  }

  // Insert FX (enum): mono input channels (135) and output buses (578 / 671), each through the control
  // package. When the selected effect has editable parameters (guitar amp / pitch fix / compander /
  // multi-band comp), its engine parameter array goes out too: the selector binds and populates the
  // engine, and the array writes put the plan's values over it (absolute state, like the FX-channel
  // effects). Every holder's selector goes first, then every engine's values, then every On:
  // the package checks, before each engine value, that the holder's selector names the
  // effect and that no other holder of the engine has another layout, so a selector moving an effect
  // from one holder to another has to be on the unit before the first value — the sender waits for
  // each selector's announcement (`PrerequisiteHold`). The ON/OFF (bypass) switch lands after the values:
  // the device auto-engages it on every (re)selection, so the plan's intent must land last to stick.
  // With No Effect selected the device ignores the switch, so it is not written. A MIX writes its
  // first instance only, and a linked MONO IN pair its primary only: the unit moves the other with it
  // (the package's F03-G).
  const insertHolders = model.nodes.flatMap((node) => {
    const ifx = insertFxControl(model, node.id);
    const np = plan.nodeParams[node.id] ?? {};
    if (!ifx || np.insertFx === undefined || !writesInsertFx(model, plan, node.id)) return [];
    return [{ id: node.id, ifx, np, v: effectiveInsertFx(model, plan, node.id) ?? INSERT_FX_NONE }];
  });
  for (const h of insertHolders) {
    // Read again here, immediately before the command it goes into, so the command is the read's
    // (`stampOrigin`): the list above read every holder first.
    const v = effectiveInsertFx(model, plan, h.id) ?? INSERT_FX_NONE;
    const cmd = rawCommand("INSERT_FX", h.ifx.param, "insertFx", h.ifx.instances[0]!, v);
    out.push(viaPackageRaw(cmd, insertFxHeadSetting(model, h.id, "type")));
    own(h.id);
  }
  for (const h of insertHolders) {
    const fam = insertFxFamilyOf(h.v);
    if (fam)
      pushInsertFxEffectCommands(
        out,
        model,
        h.id,
        h.ifx.isOutput,
        h.v,
        insertFxEngine(fam, h.ifx.isOutput),
        fam,
        h.np.insertFxParams,
        emit.includeDeviceDriven === true,
      );
    own(h.id);
  }
  for (const h of insertHolders) {
    if (h.np.insertFxOn !== undefined && h.v !== INSERT_FX_NONE) {
      const cmd = rawCommand("INSERT_FX_ON", h.ifx.onParam, "bool", h.ifx.instances[0]!, h.np.insertFxOn ? 1 : 0);
      out.push(viaPackageRaw(cmd, insertFxHeadSetting(model, h.id, "on")));
    }
    own(h.id);
  }

  // Output bus EQ Type (V1.5), ahead of EQ ON: switching to Flex12GEQ turns the unit's EQ ON on,
  // and the write below puts the plan's back. Above 48 kHz the unit offers no Flex12GEQ and holds
  // 4band PEQ, so a plan that still names Flex12GEQ there — a document loaded as written, where an
  // edit of the rate would have moved it (core/geq.ts `geqOffAtRate`) — writes no type at all.
  // The EQ Type, EQ ON, 1-knob and PEQ bands go out through the control package once, at the bus's
  // first instance: a MIX's second follows the first on the unit (`outputSettingAt`).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const geq = busGeq(node.id);
    const type = plan.nodeParams[node.id]?.eqType;
    if (!geq || type === undefined) continue;
    if (type === EQ_TYPE_GEQ && geqUnavailable(plan.sampleRate)) continue;
    const v = admitLeaf(menuRule(EQ_TYPE_OPTIONS, EQ_TYPE_PEQ), type);
    out.push(viaOutput(rawCommand(geq.type.name, geq.type.param, "enum", geq.typeAt[0]!, v), model, node.id));
    own(node.id);
  }

  // Output bus EQ ON: STEREO (498) and MIX (591).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const eq = busEqOn(node.id);
    const np = plan.nodeParams[node.id];
    if (!eq || np?.eqOn === undefined) continue;
    out.push(viaOutput(rawCommand(eq.name, eq.param, "bool", eq.instances[0]!, np.eqOn ? 1 : 0), model, node.id));
    own(node.id);
  }

  // Output bus EQ 1-knob (STEREO / MIX). When on, the device drives the bands.
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const ok = plan.nodeParams[node.id]?.eqOneKnob;
    const ctrl = eqOneKnob(model, node.id, COMP_EQ_COMP_FIRST);
    if (ctrl && ok) {
      const first = out.length;
      const baseCurve = plan.nodeParams[node.id]?.eqOneKnobBase;
      pushEqOneKnobCommands(out, { ...ctrl, instances: ctrl.instances.slice(0, 1) }, ok, baseCurve);
      wrapOutput(out, first, model, node.id);
    }
    own(node.id);
  }

  // Output bus 4-band PEQ band values: STEREO and MIX.
  // Skipped when 1-knob is on (the device computes the bands).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const np = plan.nodeParams[node.id];
    const oeq = outputEq(node.id);
    if (oeq && np?.eqBands && (emit.includeDeviceDriven || !np.eqOneKnob?.on)) {
      const first = out.length;
      pushEqBandCommands(out, { ...oeq, instances: oeq.instances.slice(0, 1) }, np.eqBands);
      wrapOutput(out, first, model, node.id);
    }
    own(node.id);
  }

  // Output bus Flex12GEQ: the link first (turning it on copies a side on the unit, which the plan
  // already holds), then per side the [GEQ] button, the limit (it clamps the bands) and the bands.
  // Sent only while the bus is on Flex12GEQ — that is the state a write of them is known to land
  // in — so a bus on 4band PEQ keeps the unit's own, and a switch sends the plan's after the type.
  // Left out above 48 kHz, where the unit offers no Flex12GEQ.
  // Through the control package, which reads the unit's EQ Type before each of them and its side's Limit before a
  // gain: the sender holds each behind the announcement of a Type, Limit or Link it sent first (`PrerequisiteHold`).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const geq = busGeq(node.id);
    const np = plan.nodeParams[node.id];
    if (!geq || !np?.geq || np.eqType !== EQ_TYPE_GEQ || geqUnavailable(plan.sampleRate)) continue;
    const first = out.length;
    const linkRule = menuRule(GEQ_LINK_OPTIONS, geqLinkFactory(node.id));
    if (np.geq.link !== undefined)
      out.push(rawCommand(geq.link.name, geq.link.param, "enum", geq.sides[0], admitLeaf(linkRule, np.geq.link)));
    geq.sides.forEach((inst, s) => {
      const side = np.geq?.sides?.[s];
      if (!side) return;
      if (side.on !== undefined) out.push(rawCommand(geq.on.name, geq.on.param, "bool", inst, side.on ? 1 : 0));
      if (side.limit !== undefined)
        out.push(rawCommand(geq.limit.name, geq.limit.param, "enum", inst, geqSideLimit(np, s)));
      const gainRule = geqGainRule(geqSideLimit(np, s));
      // Walked by the 31 bands rather than by the document's array: an entry past the 31 names
      // no band, and on a MIX its index would run into another parameter's id.
      for (let x = 0; x < GEQ_BAND_COUNT; x++) {
        const gain = side.bands?.[x]?.gain;
        if (gain === undefined || !geqBandWritable(node.id, x)) continue;
        const at = geq.band(x);
        out.push(rawCommand(at.name, at.param, "centiDb", inst, admitLeaf(gainRule, gain)));
      }
    });
    wrapOutput(out, first, model, node.id);
    own(node.id);
  }

  // Ducker on/off + detail (threshold/range/attack/decay): one per stereo channel,
  // stored on the ducker node and addressed at its parent channel's stereo index.
  for (const node of model.nodes) {
    if (node.kind !== "ducker") continue;
    const dc = duckerControl(model, node.id);
    const np = plan.nodeParams[node.id];
    if (!dc) continue;
    const first = out.length;
    if (np?.duckerOn !== undefined) out.push(command("DUCKER_ON", dc.y, np.duckerOn ? 1 : 0));
    if (np?.ducker) pushDynCommands(out, DUCKER_FIELDS, dc.y, np.ducker as Record<string, number | undefined>);
    // Ducker key source (259): the incoming key wire picks a channel or bus; emit
    // its port (a channel uses its L input slot, a bus its L port). No key wire
    // emits the NONE sentinel so a write clears the device's key selection.
    const key = incomingConnection(plan, ref(node.id, "in"), "key");
    if (key) {
      const p = sourcePorts(model, parseRef(key.from).nodeId);
      if (p) out.push(command("DUCKER_SRC", dc.y, p.l));
    } else {
      out.push(command("DUCKER_SRC", dc.y, PORT_REF_NONE));
    }
    // Through the control package, addressed by the stereo channel the ducker hangs under.
    wrapProcessing(out, first, model, mixerChannelOf(node.attachTo ?? node.id));
    own(node.id);
  }

  // Input source select — absolute. A source wire picks a physical input, encoded
  // as a raw port ref; no wire emits the NONE sentinel so a write clears the
  // device's selection, matching readback (NONE = no source wire). MONO CH1-4 use
  // param 22 indexed by physical input slot (a mono node fills one slot, even = L /
  // odd = R). Stereo channels use the separate 209/210 (L/R) pair indexed by stereo
  // pair index — param 22 only covers the mono slots.
  const srcStereoIdx = stereoIndexMap(model);
  for (const node of model.nodes) {
    if (node.kind !== "channel") continue;
    const conn = incomingConnection(plan, ref(node.id, "in"), "source");
    const ports = conn ? inputPorts(parseRef(conn.from).nodeId) : null;
    // A wire to a source not in the input namespace is left untouched.
    if (conn && !ports) continue;
    if (isStereoChannel(node.id)) {
      const si = srcStereoIdx.get(node.id);
      if (si === undefined) continue;
      out.push(command("STEREO_INPUT_SOURCE_L", si, ports ? ports[0] : PORT_REF_NONE));
      out.push(command("STEREO_INPUT_SOURCE_R", si, ports ? ports[1] : PORT_REF_NONE));
    } else {
      const slots = channelInputSlots(model, node.id);
      if (!slots) continue;
      for (const s of slots) out.push(command("INPUT_SOURCE", s, ports ? ports[s & 1] : PORT_REF_NONE));
    }
    own(node.id);
  }

  // The input stage, per MIC/LINE jack and per digital source — the unit keeps it there, and
  // every channel reading one applies it. Sent for the holders some channel reads, after the
  // source selects above, so a write that rewires and sets a value in one pass lands the
  // value on a jack the channel already reads. Each value is bounded to its own address's
  // range: A.Gain to -8..+70 dB, D.Gain to ±24 dB.
  const reads = emit.everyInputHolder ? null : inputStageReadSet(model, plan);
  for (const node of model.nodes) {
    const base = MIC_LINE_JACK_BASE[node.id];
    if (base === undefined) continue;
    const np = plan.nodeParams[node.id];
    if (!np) continue;
    for (const side of ["L", "R"] as const) {
      if (reads && !reads.jacks.get(node.id)?.has(side)) continue;
      const j = base + (side === "R" ? 1 : 0);
      const hasHiZ = (HI_Z_JACKS[model.id] ?? []).includes(j);
      // Whichever of +48V / HI-Z the plan holds off is sent first, so a write taking the
      // unit from one to the other never has both on in between. HI-Z always goes out
      // ahead of A.Gain. A.Gain goes out to -8..+70 dB whatever the plan's HI-Z: every edit and a
      // load keep it at +40 dB there, so a plan holding more has read it off a unit that holds it
      // (the unit takes such a value over the control link and does not apply it), and Live sync
      // records the unit's values through this function, so bounding it here would take an edit to
      // +40 dB as already sent.
      const hiZ = hasHiZ ? np[`hiZ${side}`] : undefined;
      const hiZOffFirst = hiZ === false;
      // The control package numbers the jacks from 1.
      const input = { input: j + 1 };
      const sw = (name: ParamName, id: InputSettingId, on: boolean): VdCommand =>
        viaPackage(command(name, j, on ? 1 : 0), model, id, input, on);
      if (hiZOffFirst) out.push(sw("HI_Z", "input.hi-z", false));
      const phantom = np[`phantom${side}`];
      if (phantom !== undefined) out.push(sw("PHANTOM", "input.phantom", phantom));
      if (hasHiZ && !hiZOffFirst) {
        const on = np[`hiZ${side}`];
        if (on !== undefined) out.push(sw("HI_Z", "input.hi-z", on));
      }
      const gain = np[`gain${side}`];
      if (gain !== undefined) {
        const bounded = clamp(gain, A_GAIN_MIN_DB, A_GAIN_MAX_DB);
        out.push(
          viaPackage(rawCommand("HA_GAIN", PARAMS.HA_GAIN.id, "gain", j, bounded), model, "input.gain", input, bounded),
        );
      }
      // Clip Safe goes out after A.Gain: an OFF landing together with an A.Gain write puts the
      // A.Gain back to its earlier value, so the senders hold the OFF until the unit has
      // announced the A.Gain ahead of it (input-lock.ts, `clipSafeOffAwaits`).
      const clipSafe = np[`clipSafe${side}`];
      if (clipSafe !== undefined) out.push(sw("CLIP_SAFE", "input.clip-safe", clipSafe));
    }
    own(node.id);
  }
  for (const node of model.nodes) {
    const address = D_GAIN_SOURCES[node.id];
    if (!address || (reads && !reads.sources.has(node.id))) continue;
    const gain = plan.nodeParams[node.id]?.dGain;
    if (gain === undefined) continue;
    const v = clamp(gain, D_GAIN_MIN_DB, D_GAIN_MAX_DB);
    // One write at the instance the package writes (F03-G): the unit moves the partner with it.
    const source = sourceTokenOf(node.id);
    const y = source === undefined ? undefined : SOURCE_GAIN[source].writes?.[0];
    if (source !== undefined && y !== undefined)
      out.push(viaPackage(rawCommand("D_GAIN", address.id, "gain", y, v), model, "source.gain", { source }, v));
    own(node.id);
  }

  // Streaming / USB-out / monitor / analog-patch selects — absolute. One incoming
  // wire → source port(s); the two wires of a mono pair into a USB output → L = the
  // primary's slot, R = the partner's, whatever order the wires are in. No wire emits
  // the NONE sentinel so a write clears the selection — except on a receiver the unit
  // never leaves without a source (STREAMING, whose list has no None), where no wire
  // emits nothing at all and the unit keeps the source it holds (leavesUnsourced;
  // planToFollowOnlyAddrs registers the address instead). A receiver whose wires carry
  // `lanes` emits nothing either — neither half — and the unit keeps the halves it holds
  // (`heldApart`, registered there the same way). Any other set of wires writes its first
  // wire alone. Every source a wire writes is one the routing
  // rules allow or one a device read found the unit holding. At STREAMING a read takes no
  // source outside its list (readback), and every value written there is one the unit's own
  // list offers. Skips selectors whose destination node is absent on this model. See
  // ROUTING_SELECTORS; readback consumes the same table.
  for (const [to, kind, pl, pr, yl, yr] of ROUTING_SELECTORS) {
    if (!model.nodes.some((n) => n.id === to)) continue;
    if (leavesUnsourced(model, plan, to, kind) || heldApart(plan, to, kind)) continue;
    const wires = plan.connections.filter((c) => c.to === ref(to, "in") && c.kind === kind);
    const pair =
      kind === "patch"
        ? monoPairOf(
            model,
            ref(to, "in"),
            wires.map((c) => c.from),
          )
        : null;
    const conn = wires[0];
    const p = pair
      ? { l: sourcePorts(model, pair[0])!.l, r: sourcePorts(model, pair[1])!.l }
      : conn
        ? sourcePorts(model, parseRef(conn.from).nodeId)
        : null;
    // A wire to a source that does not resolve to a port is left untouched.
    if (conn && !p) continue;
    out.push(command(pl, yl, p ? p.l : PORT_REF_NONE));
    out.push(command(pr, yr, p ? p.r : PORT_REF_NONE));
    own(to);
  }

  // microSD Rec per-track source assign (param 736) — absolute over every track-pair
  // slot. A record wire picks one source (channel pair / STEREO / MIX); its L/R port
  // refs go to the pair's two tracks. A track pair whose wires carry `lanes` emits
  // nothing — neither track — and the unit keeps the tracks it holds (`heldApart`,
  // registered by planToFollowOnlyAddrs). No wire writes the NONE sentinel to both,
  // matching readback (NONE = no record wire). Track Count (839) is never emitted —
  // the broker refuses every value above two tracks (see PARAMS.SD_REC_TRACK_COUNT).
  // Absent on models without a recorder (recordSlots is then empty).
  for (const slot of recordSlots(model)) {
    if (heldApart(plan, slot.id, "record")) continue;
    const conn = incomingConnection(plan, ref(slot.id, "in"), "record");
    const p = conn ? recordSourcePorts(model, parseRef(conn.from).nodeId) : null;
    // A wire to a source that does not resolve to a port is left untouched.
    if (conn && !p) continue;
    out.push(command("SD_REC_SOURCE", slot.trackL, p ? p.l : PORT_REF_NONE));
    out.push(command("SD_REC_SOURCE", slot.trackR, p ? p.r : PORT_REF_NONE));
    own(slot.id);
  }

  // Bus master ON/OFF: STEREO master (582, y = 0), MIX buses (675, L/R-linked per
  // MIX) and the FX channels (338, one instance per FX).
  for (const node of model.nodes) {
    if (node.kind !== "bus") continue;
    const bm = busMasterOn(node.id);
    const np = plan.nodeParams[node.id];
    if (!bm || np?.on === undefined) continue;
    const on = rawCommand(bm.name, bm.param, "bool", bm.instances[0]!, np.on ? 1 : 0);
    out.push(viaPackageRaw(on, busSetting(model, node.id, "bus.on")));
    own(node.id);
  }

  // Monitor bus ON / level / CUE interrupt / MONO: bus.mon1 → y0, bus.mon2 → y1.
  for (const [id, y] of [
    ["bus.mon1", 0],
    ["bus.mon2", 1],
  ] as const) {
    const np = plan.nodeParams[id];
    // ON and level through the control package, as the bus controls of the sends' family.
    if (np?.on !== undefined)
      out.push(viaPackageRaw(command("MONITOR_ON", y, np.on ? 1 : 0), busSetting(model, id, "bus.on")));
    if (np?.level !== undefined)
      out.push(viaPackageRaw(command("MONITOR_LEVEL", y, np.level), busSetting(model, id, "bus.fader")));
    // CUE interrupt, MONO and the PHONES level too, the outputs' family (`outputSettingAt`). PHONES
    // level shares the monitor's y axis (PHONES 1 ↔ mon1 = y0, PHONES 2 ↔ mon2 = y1).
    if (np?.cueInterrupt !== undefined)
      out.push(viaOutput(command("MONITOR_CUE_INTERRUPT", y, np.cueInterrupt ? 1 : 0), model, id));
    if (np?.mono !== undefined) out.push(viaOutput(command("MONITOR_MONO", y, np.mono ? 1 : 0), model, id));
    if (np?.phonesLevel !== undefined) out.push(viaOutput(command("PHONES_LEVEL", y, np.phonesLevel), model, id));
    own(id);
  }

  // Oscillator generator (bus.osc node): on / level / mode / frequency, through the control
  // package, each bounded to what the generator takes first.
  const osc = plan.nodeParams["bus.osc"]?.osc;
  const firstOsc = out.length;
  if (osc?.on !== undefined) out.push(command("OSC_ON", 0, osc.on ? 1 : 0));
  if (osc?.level !== undefined)
    out.push(command("OSC_LEVEL", 0, admitLeaf({ min: OSC_LEVEL_MIN_DB, max: OSC_LEVEL_MAX_DB }, osc.level)));
  if (osc?.mode !== undefined) out.push(command("OSC_MODE", 0, boundEnum(osc.mode, OSC_MODE_OPTIONS, OSC_MODE_SINE)));
  if (osc?.freq !== undefined) out.push(command("OSC_FREQ", 0, osc.freq));
  // Burst Noise width (seconds → ms ×1000) / interval (seconds, raw). Burst mode
  // only on the device, but emitted whenever present (like freq for Sine). The
  // interval is a passthrough raw (1..30 s), so it carries the emit-path firewall.
  if (osc?.width !== undefined) out.push(command("OSC_BURST_WIDTH", 0, osc.width));
  if (isRaw(osc?.interval)) out.push(command("OSC_BURST_INTERVAL", 0, boundRaw(osc.interval, 1, 30)));
  for (let i = firstOsc; i < out.length; i++) out[i] = viaOscillator(out[i]!, model, "bus.osc");
  own("bus.osc");

  // STREAMING DELAY (bus.stream node, global y = 0): on / time / frame rate, through the control
  // package. Emitted only when the plan carries delay settings, leaving the device's delay untouched
  // otherwise (like the oscillator generator above).
  const delay = plan.nodeParams["bus.stream"]?.delay;
  const firstDelay = out.length;
  if (delay?.on !== undefined) out.push(command("STREAM_DELAY_ON", 0, delay.on ? 1 : 0));
  if (delay?.time !== undefined) out.push(command("STREAM_DELAY_TIME", 0, delay.time));
  if (delay?.frameRate !== undefined)
    out.push(
      command(
        "STREAM_DELAY_FRAME_RATE",
        0,
        boundEnum(delay.frameRate, DELAY_FRAME_RATE_OPTIONS, DELAY_FRAME_RATE_DEFAULT),
      ),
    );
  wrapOutput(out, firstDelay, model, "bus.stream");
  own("bus.stream");

  // OSC → bus assign — absolute over every OSC-assignable bus. A wire turns the
  // destination's L/R channels on (oscL/oscR; absent = on); no wire turns both
  // off, matching readback (both off = no wire). FX buses are mono (R skipped).
  for (const busId of OSC_ASSIGN_BUSES) {
    const a = oscAssign(busId);
    if (!a) continue;
    const conn = plan.connections.find((c) => c.from === ref("bus.osc", "out") && c.to === ref(busId, "in"));
    // Each side's switch through the control package (`oscillatorSettingAt`).
    out.push(viaOscillator(command(a.name, a.l, conn && conn.params?.oscL !== false ? 1 : 0), model, busId));
    if (a.r !== null)
      out.push(viaOscillator(command(a.name, a.r, conn && conn.params?.oscR !== false ? 1 : 0), model, busId));
    own(busId);
  }

  // CH SETTING color (palette index): input channels (20) and MIX/STEREO buses
  // (586 / 496), written to every linked instance — a palette hex as its index and
  // `COLOR_OFF` as the Off index. A node the plan gives no color sends nothing, and a
  // value that is no plan color is skipped rather than guessed; the load completes an
  // absent color and drops an off-palette one, so neither reaches here from a document.
  for (const node of model.nodes) {
    const cc = colorControl(model, node.id);
    if (!cc) continue;
    const index = planColorIndex(plan.nodeColors[node.id]);
    if (index === null) continue;
    if (channelOf(node.id) !== undefined)
      for (const inst of cc.instances)
        out.push(viaChannelRaw(rawCommand(cc.name, cc.param, "raw", inst, index), model, "channel.color", node.id));
    else if (PAIRED_IDENTITY.has(node.id)) {
      // Read back as the package reads the colour, at its first instance through the package.
      const setting = busSetting(model, node.id, "bus.color");
      cc.instances.forEach((inst, i) =>
        out.push({ ...rawCommand(cc.name, cc.param, "raw", inst, index), readAs: { setting, readsThrough: i === 0 } }),
      );
    }
    // Any other bus's colour through the control package, once at its first instance: STREAMING's
    // second follows on the unit.
    else
      out.push(
        viaPackageRaw(
          rawCommand(cc.name, cc.param, "raw", cc.instances[0]!, index),
          busSetting(model, node.id, "bus.color"),
        ),
      );
    own(node.id);
  }
  return out;
}

/** Whether the emit leaves a ROUTING_SELECTORS row out: a receiver the unit never leaves
 *  without a source that the plan gives no wire of the selector's kind. Read by the emit's
 *  skip and by the follow-only registration that stands in for it. */
function leavesUnsourced(model: DeviceModel, plan: Plan, to: string, kind: ConnectionKind): boolean {
  return (
    requiresSource(model, ref(to, "in")) && !plan.connections.some((c) => c.to === ref(to, "in") && c.kind === kind)
  );
}

/** One address the app READS but never writes, for the device-follow registration. */
export interface FollowOnlyAddr {
  param: number;
  x: number;
  y: number;
  /** Catalog name, for the follow's per-control accounting. Same convention the
   *  emitted send commands use: the PARAMS entry names the command and its encoding,
   *  while the address is computed per instance. */
  name: ParamName;
  /** Owner node whose scoped read repairs it. Undefined would mean "device-wide", which
   *  routes the notify to a full read — nothing needs that today, and an address that
   *  did would also have to be readable on a scoped read to be worth indexing. */
  node: string;
  /** Take the owner's scoped read for a notify here, even for a param that is otherwise
   *  followed directly: the address is one the emit does not carry. */
  scoped?: true;
}

/**
 * Addresses the unit announces, the app reads, and nothing emits — so `planToCommands`
 * does not carry them and they would be in no notify registration. Registering them is
 * what lets a front-panel change reach the plan instead of waiting for the next full
 * read. Both families announce a change; the addresses that stay silent when the front
 * panel moves them (D.Gain, the insert-FX engine array, and every FX array slot but the one
 * below) are not here, because a registration would do nothing for them.
 *
 * The routing selectors here are the ones the emit leaves out: STREAMING's source while the
 * plan gives it no wire (`leavesUnsourced`), and both halves of every receiver — both tracks of
 * every microSD Rec track pair — whose halves the plan holds apart (`heldApart`). The unit
 * announces a source picked on its own panel there, one notify per address, as it announces a
 * write there.
 *
 * This lives beside `planToCommands` on purpose: the tap half is the exact complement of
 * the `sendTapWritable` test that suppresses the write there, and the two were written as
 * separate walks over the same (channel, bus) pairs long enough to disagree about which
 * sources count.
 *
 * `scope` is applied with the same `sceneExternal` predicate `planToCommands` uses, for a
 * reason stronger than symmetry: under "scene" a whole-device read RESTORES the plan's
 * scene-external values afterwards (`main.ts` applyDeviceStateScoped → scene-scope.ts), so
 * a follow that pulled one in would be the one path in the app where *Scene only* does not
 * hold — the notify-driven read and the full read would disagree about the same value
 * under the same preference. Track Count, MONITOR's source and the record tracks are
 * `sceneExternal`; STREAMING's source, the other selectors and the send taps are not.
 */
export function planToFollowOnlyAddrs(model: DeviceModel, plan: Plan, scope: WriteScope = "all"): FollowOnlyAddr[] {
  const out: FollowOnlyAddr[] = [];
  // A receiver the unit never leaves without a source, while the plan holds no wire into
  // it, and a receiver whose halves the plan holds apart: the emit sends nothing there, and
  // this registers the address in its place.
  for (const [to, kind, pl, pr, yl, yr] of ROUTING_SELECTORS) {
    if (!model.nodes.some((n) => n.id === to)) continue;
    if (!leavesUnsourced(model, plan, to, kind) && !heldApart(plan, to, kind)) continue;
    out.push({ param: PARAMS[pl].id, x: 0, y: yl, name: pl, node: to });
    out.push({ param: PARAMS[pr].id, x: 0, y: yr, name: pr, node: to });
  }
  for (const slot of recordSlots(model)) {
    if (!heldApart(plan, slot.id, "record")) continue;
    out.push({ param: PARAMS.SD_REC_SOURCE.id, x: 0, y: slot.trackL, name: "SD_REC_SOURCE", node: slot.id });
    out.push({ param: PARAMS.SD_REC_SOURCE.id, x: 0, y: slot.trackR, name: "SD_REC_SOURCE", node: slot.id });
  }
  // CH → FX send taps: the broker publishes max_value 0 on 193/197/320/324, so PRE is
  // unwritable and the emit loop above skips SEND_TAP for them. Same source filter as
  // that loop — an FX-channel source cannot reach an unwritable tap today (its sends go
  // to MIX, whose taps are writable), and stating that through `sendTapWritable` rather
  // than by narrowing the walk is what keeps this correct if that ever changes.
  for (const node of model.nodes) {
    if (node.kind !== "channel" && fxChannelIndex(node.id) === null) continue;
    for (const bus of model.nodes) {
      if (bus.kind !== "bus") continue;
      const sc = sendControl(model, node.id, bus.id);
      if (!sc || sendTapWritable(model, ref(node.id, "out"), ref(bus.id, "in"))) continue;
      out.push({ param: sc.tap, x: 0, y: sc.y, name: "SEND_TAP", node: node.id });
    }
  }
  // STEREO's Flex12GEQ bands above 20 Hz: the link refuses a write there, so the emit leaves them
  // out and the unit's own changes reach the plan through this registration.
  for (const node of model.nodes) {
    const geq = busGeq(node.id);
    if (!geq) continue;
    for (const inst of geq.sides)
      for (let x = 0; x < GEQ_BAND_COUNT; x++) {
        if (geqBandWritable(node.id, x)) continue;
        const at = geq.band(x);
        out.push({ param: at.param, x: at.x, y: inst, name: at.name, node: node.id });
      }
  }
  // An HPF frequency the plan holds outside the link's write window: the emit leaves it out
  // (`hpfFreqSent`), and the unit announces a move of its own knob there.
  for (const { node, y } of hpfFreqLeftOut(model, plan))
    out.push({ param: PARAMS.HPF_FREQ.id, x: 0, y, name: "HPF_FREQ", node });
  // The COMP gain Auto Makeup is computing right now. The writer leaves it out
  // (`compDeviceDriven`) and the unit announces each recompute there, so it is registered
  // here or nothing hears it. The 1-knob's values need no entry: its level is a refetch head.
  for (const node of model.nodes) {
    const np = plan.nodeParams[node.id];
    const dyn = channelDynamics(model, node.id, np?.compEqType ?? COMP_EQ_COMP_FIRST);
    if (!dyn?.comp || compDeviceDriven(np?.comp) !== COMP_AUTO_MAKEUP_DRIVEN) continue;
    for (const f of dyn.comp) {
      if (COMP_AUTO_MAKEUP_DRIVEN.has(f.key))
        out.push({ param: PARAMS[f.name].id, x: 0, y: dyn.y, name: f.name, node: node.id });
    }
  }
  // The jacks no channel reads. The unit keeps their input stage and announces a panel move
  // there, while the emit carries only the jacks some channel reads — so these are
  // registered here, and a notify takes the MIC/LINE node's scoped read, which keeps the
  // plan's copy current for when a channel is routed there. D.Gain sources are not here: a
  // panel move of one announces nothing.
  const reads = inputStageReadSet(model, plan);
  for (const node of model.nodes) {
    const base = MIC_LINE_JACK_BASE[node.id];
    if (base === undefined) continue;
    for (const side of ["L", "R"] as const) {
      if (reads.jacks.get(node.id)?.has(side)) continue;
      const j = base + (side === "R" ? 1 : 0);
      const names: ParamName[] = ["PHANTOM", "HA_GAIN", "CLIP_SAFE"];
      if ((HI_Z_JACKS[model.id] ?? []).includes(j)) names.push("HI_Z");
      for (const name of names) out.push({ param: PARAMS[name].id, x: 0, y: j, name, node: node.id, scoped: true });
    }
  }
  // microSD Rec Track Count: the broker caps it at 1, so the only values software can
  // reach are "two tracks" and one the unit has no meaning for. Read onto out.sdrec's
  // node params, which is the node whose scoped read repairs it.
  if (model.nodes.some((n) => n.id === "out.sdrec")) {
    out.push({ param: PARAMS.SD_REC_TRACK_COUNT.id, x: 0, y: 0, name: "SD_REC_TRACK_COUNT", node: "out.sdrec" });
  }
  // The FX slots the unit is computing right now. `pushFxEffectCommands` leaves a `computed`
  // slot out of what it sends, and the registration the live layer builds is the emitted set
  // — so without this entry the address is subscribed by nobody while the unit is the one
  // moving it. The unit ANNOUNCES each recompute there, so the value would be announced into
  // silence: the plan would keep the number it had, the screen would print it, and the
  // writer would send it back the moment Sync went off. Plan-dependent, unlike everything above it — which slot this is, and whether there
  // is one at all, is a function of the effect type and of the Sync switch.
  for (const node of model.nodes) {
    const fxIndex = fxChannelIndex(node.id);
    if (fxIndex === null) continue;
    const fx = plan.nodeParams[node.id]?.fxEffect;
    const type = resolveFxEffectType(fxIndex, fx?.type);
    const owners = fxRowOwners(type, fx?.params);
    if (!owners.size) continue;
    for (const desc of fxParams(type)) {
      if (!owners.has(desc.key)) continue;
      out.push({ param: FX_EFFECT_ARRAY_PARAM[fxIndex], x: 0, y: desc.slot, name: "FX_EFFECT_PARAM", node: node.id });
    }
  }
  if (scope === "all") return out;
  return out.filter((f) => (PARAMS[f.name] as ParamSpec).sceneExternal !== true);
}

/** One string write: a node's CH SETTING name, or the SSMCS preset index. */
export interface NameWrite {
  param: number;
  y: number;
  value: string;
  /** The catalog entry this write is, for the string writes that ARE one. A node's name
   *  is not — its address comes from `nameControl` and it has no `PARAMS` row — so it
   *  carries no entry, and the live flush sends it as an ordinary write.
   *  Present so a string write can be a `sideEffect` head at all: the flush reads the
   *  flag off this rather than reverse-mapping a param id back to a catalog row. */
  name?: ParamName;
  /** The node that owns the write — a name and a preset alike — for the reason
   *  `VdCommand.node` exists: a `"refetch"` head is repaired by re-reading its owner, and a
   *  read scoped to some nodes carries the names of those nodes and no others. */
  node: string;
  /** The control package's setting a mixer channel's name, a bus's the package writes and the SSMCS
   *  preset are written and read as. */
  setting?: PackageSetting;
}

/**
 * The CH SETTING name writes a plan implies. Names are strings (outside the
 * numeric VdCommand path), sent via the string IPC. Emitted only for nodes the
 * plan gives an explicit name; an unnamed node is left as the device has it
 * (mirrors how an uncolored node is not written). A mixer channel's every address is set, and a
 * MIX's both instances; any other bus's name goes once, to its first instance, the unit moving the
 * second.
 *
 * Normalized here, which is where `boundRaw` sits for the numeric leaves — the load
 * funnel and the rename bound their own inputs, but a name also reaches the plan from
 * a device read and from the unit's own rename, and this is the one place all of them
 * pass through on the way to the wire. It is what `diffNames` compares the device's
 * value against, so a value that is not normalized here can never match one.
 */
/** The nameable nodes the plan gives no name, which `planToNameWrites` sends nothing for — the
 *  unit keeps whatever name it holds there. In the model's order. */
export function unnamedNodes(model: DeviceModel, plan: Plan): string[] {
  return model.nodes.filter((n) => !plan.nodeNames[n.id] && nameControl(model, n.id) !== null).map((n) => n.id);
}

/** The receivers whose halves the plan holds apart — an output patch, a USB output, MONITOR,
 *  STREAMING or a microSD Rec track pair whose wires carry `lanes` — which `planToCommands`
 *  sends nothing for under `scope`: the unit keeps the halves it holds there. In the model's
 *  order. */
export function splitReceivers(model: DeviceModel, plan: Plan, scope: WriteScope = "all"): string[] {
  const written = (name: ParamName): boolean => scope === "all" || (PARAMS[name] as ParamSpec).sceneExternal !== true;
  const split = new Set<string>();
  for (const [to, kind, pl] of ROUTING_SELECTORS) if (written(pl) && heldApart(plan, to, kind)) split.add(to);
  if (written("SD_REC_SOURCE"))
    for (const slot of recordSlots(model)) if (heldApart(plan, slot.id, "record")) split.add(slot.id);
  return model.nodes.filter((n) => split.has(n.id)).map((n) => n.id);
}

/** The receivers `after` holds apart (`splitReceivers`) whose wires differ from `before`'s: a change
 *  from `before` to `after` would leave the plan holding them, while no write sends them and the
 *  unit keeps what it holds there. In the model's order. */
export function splitReceiversMoved(
  model: DeviceModel,
  before: Plan,
  after: Plan,
  scope: WriteScope = "all",
): string[] {
  const wiresInto = (plan: Plan, id: string): string =>
    plan.connections
      .filter((c) => c.to === ref(id, "in"))
      .map((c) => `${c.from} ${c.kind} ${c.lanes?.L ?? "-"}${c.lanes?.R ?? "-"}`)
      .sort()
      .join(",");
  return splitReceivers(model, after, scope).filter((id) => wiresInto(before, id) !== wiresInto(after, id));
}

export function planToNameWrites(model: DeviceModel, plan: Plan): NameWrite[] {
  const out: NameWrite[] = [];
  for (const node of model.nodes) {
    const name = plan.nodeNames[node.id];
    if (!name) continue;
    const nc = nameControl(model, node.id);
    if (!nc) continue;
    // The router shapes the name — cut to the unit's length, trailing spaces dropped, without the
    // control characters the package refuses — and a mixer channel's, or a bus's the package
    // addresses, goes to the control package as it is then: once, at the bus's first instance,
    // STREAMING's second following on the unit. A MIX's name is the router's at both instances.
    const channel = channelOf(node.id);
    const setting: PackageSetting | undefined =
      channel !== undefined
        ? { model: model.id, id: "channel.name", target: { channel } }
        : BUS_TOKEN[node.id] && !PAIRED_IDENTITY.has(node.id)
          ? busSetting(model, node.id, "bus.name")
          : undefined;
    const value = nameForUnit(name);
    const instances = setting && channel === undefined ? nc.instances.slice(0, 1) : nc.instances;
    for (const y of instances) out.push({ param: nc.param, y, value, node: node.id, ...(setting ? { setting } : {}) });
  }
  // SSMCS Sweet Spot Data preset (param 91): a 4-digit zero-padded string, so it
  // rides this string-write path. MONO IN channels in SSMCS mode that carry an
  // explicit preset index only; the device drives the rest of the strip from it.
  for (const node of model.nodes) {
    const np = plan.nodeParams[node.id];
    const idx = np?.ssmcs?.sweetSpotData;
    if (idx === undefined) continue;
    if ((np?.compEqType ?? COMP_EQ_COMP_FIRST) !== COMP_EQ_SSMCS) continue;
    const cc = channelControl(model, node.id);
    if (!cc?.hasMicStrip) continue;
    // The router bounds the index to the unit's presets, and the package writes it.
    out.push({
      param: PARAMS.SWEET_SPOT_DATA.id,
      y: cc.y,
      value: sweetSpotDataToStr(idx),
      name: "SWEET_SPOT_DATA",
      node: node.id,
      setting: { model: model.id, id: "channel.ssmcs.preset", target: { channel: mixerChannelOf(node.id) } },
    });
  }
  return out;
}

// --- [CUE] flags ------------------------------------------------------------
// The address of each cuable strip's [CUE] flag. The flags themselves are live-session
// state outside the plan; cue.ts holds them and applies the unit's rules.

export type CueGroup = "input" | "output";

/** One cuable strip's flag. `mirrors` are the instances the unit sets together with `y` —
 *  read and announced beside it, never written. */
export interface CueAddr {
  node: string;
  param: number;
  y: number;
  group: CueGroup;
  mirrors: readonly number[];
}

const BUS_CUES: readonly CueAddr[] = [
  { node: "bus.fx1", param: PARAMS.CUE_FX.id, y: 0, group: "input", mirrors: [] },
  { node: "bus.fx2", param: PARAMS.CUE_FX.id, y: 1, group: "input", mirrors: [] },
  { node: "bus.mix1", param: PARAMS.CUE_MIX.id, y: 0, group: "output", mirrors: [1] },
  { node: "bus.mix2", param: PARAMS.CUE_MIX.id, y: 2, group: "output", mirrors: [3] },
  { node: "bus.stream", param: PARAMS.CUE_STREAMING.id, y: 0, group: "output", mirrors: [1] },
  { node: "bus.stereo", param: PARAMS.CUE_STEREO.id, y: 0, group: "output", mirrors: [] },
];

const cueAddrCache = new WeakMap<DeviceModel, readonly CueAddr[]>();

/** Every cuable strip of the model, channels first in board order, then the FX channels and
 *  the output group. */
export function cueAddrs(model: DeviceModel): readonly CueAddr[] {
  let list = cueAddrCache.get(model);
  if (list) return list;
  const ids = new Set(model.nodes.map((n) => n.id));
  const out: CueAddr[] = [];
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const cc = channelControl(model, n.id);
    if (!cc) continue;
    const param = isStereoChannel(n.id) ? PARAMS.CUE_STEREO_CH.id : PARAMS.CUE_MONO.id;
    out.push({ node: n.id, param, y: cc.y, group: "input", mirrors: [] });
  }
  for (const c of BUS_CUES) if (ids.has(c.node)) out.push(c);
  list = out;
  cueAddrCache.set(model, list);
  return list;
}

/** The control package's setting of a strip's [CUE] flag: a mixer channel's by its number, an FX channel's or an
 *  output bus's by the bus, at the representative the address names (a MIX's and STREAMING's mirrors are the unit's). */
export function cueSetting(model: Pick<DeviceModel, "id">, addr: CueAddr): PackageSetting {
  const bus = BUS_TOKEN[addr.node];
  if (bus) return { model: model.id, id: "bus.cue", target: { bus } };
  return { model: model.id, id: "channel.cue", target: { channel: mixerChannelOf(addr.node) } };
}

/** The control package's setting of the unit's [CUE Mode], which is device-wide. */
export const cueModeSetting = (model: Pick<DeviceModel, "id">): PackageSetting => ({
  model: model.id,
  id: "cue.mode",
  target: {},
});

export function cueAddrOf(model: DeviceModel, node: string): CueAddr | undefined {
  return cueAddrs(model).find((a) => a.node === node);
}

/** The addresses a session registers for notifies: each flag and the instances it mirrors. */
export function cueNotifyAddrs(model: DeviceModel): Array<[number, number, number]> {
  return cueAddrs(model).flatMap((a) => [a.y, ...a.mirrors].map((y): [number, number, number] => [a.param, 0, y]));
}

/** The strip a notify address belongs to, and whether it is one of that flag's mirrors. */
export function cueAt(
  model: DeviceModel,
  paramId: number,
  x: number,
  y: number,
): { addr: CueAddr; mirror: boolean } | undefined {
  if (x !== 0) return undefined;
  for (const a of cueAddrs(model)) {
    if (a.param !== paramId) continue;
    if (a.y === y) return { addr: a, mirror: false };
    if (a.mirrors.includes(y)) return { addr: a, mirror: true };
  }
  return undefined;
}

// --- RECALL SAFE rows -------------------------------------------------------
// The addresses of each row of SCENE > [Recall Safe]'s Input and Output tabs (System firmware
// V1.5): the row's [Safe] and its selection of parameters, both at the instance the row's strip
// takes. The rows are live-session state outside the plan; recall-safe.ts holds them.

/** Which bit layout a row's selection uses (recall-safe.ts). */
export type RecallSafeKind = "mono" | "stereoCh" | "fx" | "mix" | "stereo" | "streaming";

/** One row of the RECALL SAFE screen. */
export interface RecallSafeRow {
  node: string;
  kind: RecallSafeKind;
  /** The row as the control package addresses it: a channel by its number, or a bus. */
  target: ChannelTarget | BusTarget;
  /** The row's [Safe], which the unit takes from its own panel alone. */
  safe: number;
  /** The row's selection of parameters. */
  select: number;
  y: number;
}

const safeRow = (node: string, kind: RecallSafeKind, safe: ParamName, select: ParamName, y: number): RecallSafeRow => ({
  node,
  kind,
  target: node.startsWith("bus.") ? { bus: BUS_TOKEN[node]! } : { channel: mixerChannelOf(node) },
  safe: PARAMS[safe].id,
  select: PARAMS[select].id,
  y,
});

const BUS_SAFE_ROWS: readonly RecallSafeRow[] = [
  safeRow("bus.fx1", "fx", "RECALL_SAFE_FX", "RECALL_SAFE_FX_SELECT", 0),
  safeRow("bus.fx2", "fx", "RECALL_SAFE_FX", "RECALL_SAFE_FX_SELECT", 1),
  safeRow("bus.mix1", "mix", "RECALL_SAFE_MIX", "RECALL_SAFE_MIX_SELECT", 0),
  safeRow("bus.mix2", "mix", "RECALL_SAFE_MIX", "RECALL_SAFE_MIX_SELECT", 2),
  safeRow("bus.stereo", "stereo", "RECALL_SAFE_STEREO", "RECALL_SAFE_STEREO_SELECT", 0),
  safeRow("bus.stream", "streaming", "RECALL_SAFE_STREAMING", "RECALL_SAFE_STREAMING_SELECT", 0),
];

const recallSafeCache = new WeakMap<DeviceModel, readonly RecallSafeRow[]>();

/** Every row of the model's RECALL SAFE screen: the channels in board order, the FX channels, then
 *  the Output tab's MIX 1, MIX 2, STEREO and STREAMING. */
export function recallSafeRows(model: DeviceModel): readonly RecallSafeRow[] {
  let list = recallSafeCache.get(model);
  if (list) return list;
  const ids = new Set(model.nodes.map((n) => n.id));
  const out: RecallSafeRow[] = [];
  for (const n of model.nodes) {
    if (n.kind !== "channel") continue;
    const cc = channelControl(model, n.id);
    if (!cc) continue;
    out.push(
      isStereoChannel(n.id)
        ? safeRow(n.id, "stereoCh", "RECALL_SAFE_STEREO_CH", "RECALL_SAFE_STEREO_CH_SELECT", cc.y)
        : safeRow(n.id, "mono", "RECALL_SAFE_MONO", "RECALL_SAFE_MONO_SELECT", cc.y),
    );
  }
  for (const r of BUS_SAFE_ROWS) if (ids.has(r.node)) out.push(r);
  list = out;
  recallSafeCache.set(model, list);
  return list;
}

/** The package setting `id` of the RECALL SAFE row `row`. */
export function recallSafeSetting(
  model: Pick<DeviceModel, "id">,
  row: RecallSafeRow,
  id: RecallSafeSettingId,
): PackageSetting {
  return { model: model.id, id, target: row.target };
}

// --- Unverified-mapping registry -------------------------------------------
// Device mappings confirmed on URX44V and URX22 that remain educated guesses on
// URX44, pending confirmation by an owner: through
// the device self-test where a round trip answers the guess's question, and by
// reading the unit's own screen where it does not (`roundTripSettles`). Each entry
// is self-contained: it resolves the device
// addresses it writes on a model (so the self-test can tag a finding with the
// guess it confirms or refutes), names the param ids it invents (so the static
// collision audit can vet them), and — when it invents a colliding id — knows how
// to drop its own plan field. Adding a guess is one entry here, no switch to keep
// in sync. Lives in translate.ts because address resolution needs the model
// helpers below (channelControl / stereoIndexMap / channelInputSlots).

/** One device address a guess writes: [paramId, y] (the address x field is 0). */
export type GuessAddress = [paramId: number, y: number];

export interface UnverifiedMapping {
  /** Stable key, also used to tag self-test findings. */
  key: string;
  /** Human-readable description for the self-test report. */
  label: string;
  /** Models on which it is still a guess (confirmed models omitted). */
  models: ModelId[];
  /** Device addresses this guess writes on the model (empty if absent on it). */
  addresses(model: DeviceModel): GuessAddress[];
  /** Whether a round trip answers the guess's question. False where the question is which
   *  instance an address reaches or what a value means there: a unit stores the value the
   *  same way whether the guess is right or wrong, so a run where every address held what
   *  was written reports `roundTripped` rather than `confirmed`. Stated per entry, with no
   *  default, so a new guess has to say which kind it is. */
  roundTripSettles: boolean;
  /** For a guess a round trip does not settle, the observation that does — printed by the
   *  self-test beside the entry, since its run cannot reach a verdict there. */
  howToSettle?: string;
  /** Param ids this guess INVENTS — subject to the collision audit. A guess that
   *  only reuses a confirmed param's id (value/instance guess) leaves this empty. */
  guessedIds: number[];
  /** Strip the plan field a colliding guess would misaddress (omitted = nothing). */
  suppress?(plan: Plan): void;
}

export const UNVERIFIED_MAPPINGS: UnverifiedMapping[] = [
  {
    // The D.Gain address of each digital source on URX44: the URX44V's table, by source. Its
    // sources are a subset of the URX44V's, so the table invents no id; what is unverified is
    // that each address reaches that source's gain on this unit, and that the unit carries a
    // write at the one instance the app writes to the source's other instance, as the URX44V
    // and the URX22 do. A value stored and read back says the address keeps one, not which
    // source it feeds.
    key: "dgain-source",
    label: "D.Gain address of each digital input source (the URX44V table: AUX 9, USB MAIN A/B/C 13/14/15, …)",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "write a distinct D.Gain to one source at a time, read the source's other instance back, and read which channel's D.Gain the unit's LCD shows for a channel routed to it",
    addresses: (model) =>
      model.nodes.flatMap((node) => {
        const a = D_GAIN_SOURCES[node.id];
        return a ? a.instances.map((y) => [a.id, y] as GuessAddress) : [];
      }),
    suppress: (plan) => {
      for (const id of Object.keys(D_GAIN_SOURCES)) if (plan.nodeParams[id]) delete plan.nodeParams[id].dGain;
    },
  },
  {
    // The analog input stage addressed by jack: +48V, A.Gain and Clip Safe at y = the jack's
    // index, and HI-Z at its HI-Z jacks. Off the factory wiring (CH n reads jack n) the jack
    // and the channel number part, and a wrong axis puts a value on the other physical input.
    key: "jack-axis",
    label: "MIC/LINE input stage addressed by jack (+48V / A.Gain / Clip Safe / HI-Z at y = jack index)",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "route a channel to a MIC/LINE jack other than its own number, write a distinct A.Gain to that jack, and read the value the unit's LCD shows for that channel",
    addresses: (model) => {
      const hiZ = HI_Z_JACKS[model.id] ?? [];
      return model.nodes.flatMap((node) => {
        const base = MIC_LINE_JACK_BASE[node.id];
        if (base === undefined) return [];
        return [base, base + 1].flatMap((j) => [
          [PARAMS.PHANTOM.id, j] as GuessAddress,
          [PARAMS.HA_GAIN.id, j] as GuessAddress,
          [PARAMS.CLIP_SAFE.id, j] as GuessAddress,
          ...(hiZ.includes(j) ? [[PARAMS.HI_Z.id, j] as GuessAddress] : []),
        ]);
      });
    },
  },
  {
    // Two guesses in one, and the round trip only settles the first: whether the
    // invented ids take values at all, and WHICH stereo pair a `y` reaches. The y here
    // is stereoIndexMap's, the same map the ducker block rode, so a faithful device
    // answers CONFIRMED by writing y and reading y back whichever pair y points at.
    // Pair 0 is `ch_5_6` on a URX44/URX44V and `ch_3_4` on a URX22; a sentinel write and
    // an LCD read settle the other half, for this and for the ducker block alike.
    key: "stereo-block",
    label: "Stereo channel fader/on/pan block (266/267/268)",
    models: ["URX44"],
    guessedIds: [STEREO_FADER, STEREO_ON, STEREO_PAN],
    roundTripSettles: false,
    howToSettle:
      "write a distinct fader level to one stereo index at a time and read on the unit's LCD which stereo channel's fader moved",
    addresses: (model) => {
      const ys = [...stereoIndexMap(model).values()];
      return [STEREO_FADER, STEREO_ON, STEREO_PAN].flatMap((id) => ys.map((y) => [id, y] as GuessAddress));
    },
  },
  {
    // Which physical port each value of param 22 names. A permuted numbering stores and
    // reads back the same, so the round trip says the values are kept, not that each one
    // names the port the plan means. Param 22 carries the MONO IN channels' sources only —
    // a stereo channel's go out as STEREO_INPUT_SOURCE_L/R — so those slots are its
    // addresses.
    key: "input-ports",
    label: "Physical input source port map (param 22 values)",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "point a mono channel at each port value in turn with a signal on one physical input, and read which value moves that channel's input meter",
    addresses: (model) =>
      model.nodes.flatMap((node) =>
        node.kind === "channel" && !isStereoChannel(node.id)
          ? (channelInputSlots(model, node.id) ?? []).map((s) => [PARAMS.INPUT_SOURCE.id, s] as GuessAddress)
          : [],
      ),
  },
  {
    // Which element each value of the LCD selection names on URX44 (lcd-selection.ts): every
    // element numbered as on the URX44V and the URX22. The unit keeps any value written there, so
    // a round trip says nothing about where its LCD moved.
    key: "lcd-selection",
    label: "LCD selection: 762 = (block << 8) | index, the URX44V's numbering",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "select each strip on the SIM view's HOME while Live sync is on, and read which strip and side the unit's LCD selects",
    addresses: () => [[PARAMS.LCD_SELECTION.id, 0]],
  },
  {
    // Which strip each [CUE] flag reaches on URX44: the URX44V's addresses, with a channel's
    // flag at the instance its fader takes. The unit keeps any value written there, so a round
    // trip says nothing about which strip's [CUE] lit.
    key: "cue-flags",
    label: "[CUE] flag of each strip (mono CH 138 / stereo CH 265 / FX 336 / STEREO 580 / MIX 673 / STREAMING 709)",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "cue one strip at a time from the app while Live sync is on, and read which strip's [CUE] lights on the unit",
    addresses: (model) => cueAddrs(model).map((a) => [a.param, a.y] as GuessAddress),
  },
  {
    // Which RECALL SAFE row each selection address reaches on URX44: the URX44V's addresses, with
    // a channel's row at the instance its fader takes. The unit keeps any value written there, so
    // a round trip says nothing about which row's button lit.
    key: "recall-safe-rows",
    label:
      "RECALL SAFE selection of each row (mono CH 745 / stereo CH 747 / FX 749 / STEREO 753 / MIX 755 / STREAMING 757)",
    models: ["URX44"],
    guessedIds: [],
    roundTripSettles: false,
    howToSettle:
      "select one parameter of one row at a time on the SIM view's RECALL SAFE screen while Live sync is on, and read which row's button lights on the unit's RECALL SAFE screen",
    addresses: (model) => recallSafeRows(model).map((r) => [r.select, r.y] as GuessAddress),
  },
];

/** A guessed param id that a confirmed catalog param already owns. */
export interface UnverifiedCollision {
  key: string;
  label: string;
  paramId: number;
  /** The confirmed param the guessed id would actually address. */
  confirmed: ParamName;
}

/**
 * Audit a model's unverified guesses statically (no device needed): a guessed id
 * that a confirmed catalog param already owns is almost certainly wrong — a write
 * meant for the guess would land on that confirmed param instead — so the
 * self-test must not exercise it. Returns one collision per offending id.
 */
export function auditUnverified(model: ModelId): UnverifiedCollision[] {
  const out: UnverifiedCollision[] = [];
  for (const mapping of UNVERIFIED_MAPPINGS) {
    if (!mapping.models.includes(model)) continue;
    for (const id of mapping.guessedIds) {
      const confirmed = paramNameForId(id);
      if (confirmed) out.push({ key: mapping.key, label: mapping.label, paramId: id, confirmed });
    }
  }
  return out;
}

/**
 * Device addresses each still-unverified mapping writes on a model, as
 * "paramId:y" → mapping key (x is always 0 for these). The self-test uses it to
 * tag a residual finding with the guess it confirms or refutes.
 */
export function unverifiedAddresses(model: DeviceModel): Map<string, string> {
  const out = new Map<string, string>();
  for (const mapping of UNVERIFIED_MAPPINGS) {
    if (!mapping.models.includes(model.id)) continue;
    for (const [paramId, y] of mapping.addresses(model)) out.set(`${paramId}:${y}`, mapping.key);
  }
  return out;
}

/** The unverified mapping an address rests on, on this model, or undefined for an address no
 *  guess names. A read or write that fails there is reported against it. */
export function unverifiedGuessAt(model: DeviceModel, paramId: number, y: number): string | undefined {
  return unverifiedAddresses(model).get(`${paramId}:${y}`);
}

/** " (unverified mapping <key>)" for an address a guess names, "" otherwise — the suffix a
 *  failure line in a report carries. */
export function unverifiedGuessNote(model: DeviceModel, paramId: number, y: number): string {
  const key = unverifiedGuessAt(model, paramId, y);
  return key === undefined ? "" : ` (unverified mapping ${key})`;
}
