// Read the device's current settings back into the plan: the reverse of
// translate.ts. For each confirmed parameter we can both read and show in the
// UI, fetch the live value, decode it to plan units, and write it onto the plan.

import type { ConnectionKind, DeviceModel } from "../../models/types";
import { isSingleInput, parseRef, ref } from "../../models/types";
import type {
  ConnParams,
  EqBand,
  EqOneKnobBase,
  EqOneKnobParams,
  FxEffectParams,
  GeqBand,
  GeqParams,
  GeqSide,
  Lanes,
  NodeParams,
  Plan,
  PlanConnection,
  SsmcsBand,
  SsmcsCompParams,
  SsmcsParams,
} from "../plan";
import {
  clearIncoming,
  ensureFixedConnections,
  jackKey,
  normalizeNodeName,
  removeConnection,
  setExclusiveConnection,
  setPlanSampleRate,
} from "../plan";
import {
  applyPatch,
  applyPatchInContext,
  clonePlanState,
  connectionContestKey,
  isConnectionLabel,
  diffPlans,
  dropAuthored,
  nodeParamContestKey,
  patchContestNames,
  patchLabels,
  readableContestKey,
} from "../plan-history";
import type { PlanPatch, PlanWriteWitness } from "../plan-history";
import { carriedByOn, readRefusedSwitches, unsentRefusedSwitches } from "../input-lock";
import type { SwitchSession } from "../input-lock";
import { vdGet as vdGetLive, vdGetStr as vdGetStrLive } from "../platform";
import { decodedRaw, deviceRead, deviceReadHeldName, RefusedReadingError, type HeldNameValue } from "./device-read";
import { deviceSetting } from "./device-settings";
import { nameTick } from "./name-clock";
import { channelOf, sourceTokenOf } from "./input-targets";
import type { SourceToken } from "@urx/device-control/catalog";
import {
  decodeInput,
  decodeSetting,
  encodeSetting,
  valueOfText,
  type BusSettingId,
  type SendSettingId,
  type ChannelSettingId,
  type PackageSetting,
  type PackageValue,
} from "./package-setting";
import { silentKey } from "./params";
import type { SilentFamily } from "./params";
import {
  colorIndexToPlan,
  COMP_EQ_SSMCS,
  D_GAIN_SOURCES,
  FX_STEREO_ASSIGN_ON,
  HI_Z_JACKS,
  MIC_LINE_JACK_BASE,
  insertFxAvailable,
  insertFxSelected,
  normalizeInsertFx,
  PARAMS,
} from "./params";
import type { ParamName } from "./params";
import { writeSettle } from "./settle";
import type { PendingWrites } from "./settle";
import { FX_EFFECT_ARRAY_PARAM, FX_EFFECT_TYPE_PARAM, fxParams } from "./fx-effect";
import { fxContextSlot, fxEffectOf, fxParameterAt } from "./effect-setting";
import {
  insertFxEngine,
  insertFxFamilyOf,
  insertFxReadableSlots,
  mergeReadInsertFxParams,
  qualifyInsertFxParams,
} from "./insert-fx-effect";
import {
  alignLinkedSendPans,
  collapseLanes,
  laneWireKind,
  pairPrimary,
  requiresSource,
  ruleKind,
  sendPansToSources,
} from "../routing";
import { isSceneExternalConnection } from "../scene-scope";
import { GEQ_BAND_COUNT } from "../geq";
import {
  addrKey,
  cmdAddr,
  busBalance,
  busEqOn,
  busGeq,
  busFader,
  busMasterOn,
  channelControl,
  channelDynamics,
  channelSections,
  colorControl,
  nameControl,
  planToCommands,
  processingSettingAt,
  outputSettingAt,
  recorderSetting,
  phonesLevelSetting,
  nameSettingAt,
  busSetting,
  packageBus,
  sendSetting,
  DUCKER_FIELDS,
  duckerControl,
  channelInputSlots,
  EQ_BAND_NAMES,
  eqOneKnob,
  fxChannelIndex,
  inputEq,
  inputStageReadSet,
  unverifiedGuessNote,
  inputNodeForPort,
  insertFxControl,
  insertFxHeadSetting,
  insertFxParameterSetting,
  fxParameterSetting,
  fxTypeSetting,
  isStereoChannel,
  laneAtPort,
  MIX_FADER_INSTANCES,
  nodeForPort,
  OSC_ASSIGN_BUSES,
  oscAssign,
  oscillatorSettingAt,
  outputEq,
  recordSlots,
  ROUTING_SELECTORS,
  sendControl,
  SSMCS_INTERNAL_SETTINGS,
  ssmcsInternalReadRefusal,
  ssmcsInternalTarget,
  stereoIndexMap,
} from "./translate";
import type { EmittedDynField, EqControl, EqOneKnobControl, GeqControl, SsmcsInternalSetting } from "./translate";
import type { ParamEncoding } from "./params";
import {
  vdToAttack,
  vdToBool,
  vdToBurstWidth,
  vdToCentiDb,
  vdToGateRange,
  vdToDelayTime,
  vdToPhonesLevel,
  vdToEqFreq,
  vdToEqGain,
  vdToFreq,
  vdToHold,
  vdToLevel,
  vdToPan,
  vdToPortRef,
  vdToQ,
  vdToRatio,
  vdToRelease,
  LEVEL_OFF_DB,
} from "./vd";

/**
 * Where one readback pass reads parameters from. The live device is the default;
 * an offline source (a parsed .urxf settings file) serves the same broker address
 * space from memory, so the whole device→plan inverse below is reused verbatim
 * instead of growing a second, drifting copy of it.
 */
export interface ParamSource {
  get(paramId: number, x: number, y: number): Promise<number>;
  getStr(paramId: number, x: number, y: number): Promise<string>;
  /** True for an address the source does not carry and the unit keeps through a load of the
   *  source: a read of it keeps the plan's value. Absent on the live device. */
  keeps?(paramId: number, x: number, y: number): boolean;
  /** A setting the control package owns (the input stage, a channel's basic controls and its
   *  processing, the sends and the bus controls, the Insert FX and the FX returns, the outputs, the
   *  oscillator and the microSD recorder's Track Count), at the address given: read from the unit with the
   *  package's `readSetting` where the source reads the unit. Absent where the source answers raws of its own (a settings file), which
   *  `readSettingFrom` then decodes with the package's codec. */
  setting?(setting: PackageSetting, paramId: number, x: number, y: number): Promise<PackageValue>;
  /** A mixer channel's name, or a bus's at its first address, read from the unit with the package's
   *  `readSetting`: its text, or the preset the unit names it with. Absent where the source holds
   *  names as strings. */
  name?(setting: PackageSetting, paramId: number, y: number): Promise<HeldNameValue>;
  /** True where a channel has never loaded a Sweet Spot preset: the unit answers its Sweet Spot Data with an empty
   *  string, which names no preset, and the read leaves the preset out. Only the self-test's read of the side a strip
   *  is not using reaches such a channel: a strip switched to SSMCS loads a preset. */
  presetUnloaded?(paramId: number, y: number): Promise<boolean>;
  /** Under an overlay that answers the plan's value where the unit holds what was sent (`sentOverlay`): the
   *  source the unit's own values come from. A value read in another one's (REV-X Reverb Time, in its Room
   *  Size) is read by the control package in the unit's, so that is the one it is taken in. */
  held?: ParamSource;
}

/** `setting` at its address from `source`: through the source's own package read where it has
 *  one, otherwise its raw decoded with the package's codec. */
async function readSettingFrom(
  source: ParamSource,
  setting: PackageSetting,
  paramId: number,
  x: number,
  y: number,
): Promise<PackageValue> {
  if (source.setting) return source.setting(setting, paramId, x, y);
  return decodedRaw(setting, await source.get(paramId, x, y), paramId, x, y);
}

/**
 * `source` for the processing of `nodeId` — a mixer channel, or a ducker node — read through the
 * control package (K35 "Channel processing"): each address the family holds is read as the
 * package's setting (`readSettingFrom`) and handed on as the raw the package sends for that value,
 * so every decode below keeps the plan's representation, while a raw the package reads as an
 * invalid response fails the read. Every other address, the SSMCS internal values included, is the
 * source's own.
 */
function processingSource(source: ParamSource, model: DeviceModel, nodeId: string): ParamSource {
  return throughPackage(source, (paramId) => processingSettingAt(model, nodeId, paramId));
}

/**
 * `source` for the outputs of the bus node `nodeId`, read through the control package (K35 "Outputs
 * and monitoring") as `processingSource` reads a channel's processing: an output bus's EQ Type, EQ
 * ON, PEQ bands and 1-knob, its Flex12GEQ bank, the STREAMING delay, and a MONITOR's MONO, CUE
 * interrupt and PHONES level (`outputSettingAt`). Every other address is the source's own.
 */
function outputSource(source: ParamSource, model: DeviceModel, nodeId: string): ParamSource {
  return throughPackage(source, (paramId, y, x) => outputSettingAt(model, nodeId, paramId, y, x));
}

/** `source`, with each address `settingAt` names a setting for read as that setting
 *  (`readSettingFrom`) and handed on as the raw the package sends for its value. */
function throughPackage(
  source: ParamSource,
  settingAt: (paramId: number, y: number, x: number) => PackageSetting | undefined,
): ParamSource {
  return {
    ...source,
    get: async (paramId, x, y) => {
      const setting = settingAt(paramId, y, x);
      if (!setting) return source.get(paramId, x, y);
      return encodeSetting(setting, await readSettingFrom(source, setting, paramId, x, y));
    },
  };
}

/** The SSMCS Sweet Spot preset `setting` names, at its address: through the source's own package
 *  read where it has one, otherwise its text decoded with the package's codec. */
async function readPresetFrom(
  source: ParamSource,
  setting: PackageSetting,
  paramId: number,
  y: number,
): Promise<number | undefined> {
  if (await source.presetUnloaded?.(paramId, y)) return undefined;
  if (source.setting) return Number(await source.setting(setting, paramId, 0, y));
  return Number(valueOfText(setting, await source.getStr(paramId, 0, y)));
}

/** `setting` read through the control package at `paramId`/`y` (`readSettingFrom`), handed on as the
 *  raw the package sends for its value, so the decode after it keeps the plan's form; a raw the
 *  package reads as an invalid response fails the read. */
async function readRawFrom(source: ParamSource, setting: PackageSetting, paramId: number, y: number): Promise<number> {
  return encodeSetting(setting, await readSettingFrom(source, setting, paramId, 0, y));
}

// Delegating rather than referencing the imports directly: the binding is resolved
// per call, so a group that never reads a string never touches vdGetStr — which is
// what lets a test stub only the accessor its path uses (several control tests mock
// ../platform with vdGet alone).
const LIVE_SOURCE: ParamSource = {
  get: (paramId, x, y) => vdGetLive(paramId, x, y),
  getStr: (paramId, x, y) => vdGetStrLive(paramId, x, y),
  setting: (setting, paramId, x, y) => deviceRead(setting, paramId, x, y),
  name: (setting, paramId, y) => deviceReadHeldName(setting, paramId, y),
};

/** A source answering `answer`'s raw where it has one and `source` otherwise, the package's
 *  settings included: an answered raw decodes with the package's codec. */
function answering(
  source: ParamSource,
  answer: (paramId: number, x: number, y: number) => number | undefined,
): Pick<ParamSource, "setting"> {
  return {
    setting: async (setting, paramId, x, y) => {
      const raw = answer(paramId, x, y);
      if (raw === undefined) return readSettingFrom(source, setting, paramId, x, y);
      return decodedRaw(setting, raw, paramId, x, y);
    },
  };
}

// The source travels as a parameter, not module state: each pass and each reading
// helper binds its own vdGet / vdGetStr from it, so overlapping passes (a device
// follow reconcile while a file import runs) cannot read each other's source and
// need no guard against doing so. The call sites below stay unchanged either way.
type Readers = {
  vdGet: (paramId: number, x: number, y: number) => Promise<number>;
  vdGetStr: (paramId: number, x: number, y: number) => Promise<string>;
};

function readers(source: ParamSource): Readers {
  return {
    vdGet: (paramId, x, y) => source.get(paramId, x, y),
    vdGetStr: (paramId, x, y) => source.getStr(paramId, x, y),
  };
}

/**
 * A source that answers an address out of what the DEVICE ANNOUNCED about it, and
 * reads everything else.
 *
 * The unit acks a write before the value is readable: a GET of a just-written address
 * answers the PRE-write value until that write's own change notify arrives. The caller
 * settles first (see settle.ts), so every entry here is a value the unit itself has
 * spoken. What that adds over reading the address is a statement of a different kind:
 * an announcement names what the unit took, where a read anywhere near the boundary can
 * still name the value it replaced.
 *
 * What is never here is the value the caller SENT. An acked write the unit silently
 * discarded is indistinguishable from one it took, and answering that address from the
 * send would put a value on the unit's behalf that the unit does not hold — with plan
 * and snapshot then agreeing, no diff left to retry, and the unit never speaking about
 * it again. An address the unit has said nothing about is simply absent, and comes off
 * the device like any other: that is the blind read this path has always taken, for that
 * address alone, and the one answer that cannot enshrine a divergence. It is also why a
 * quantised or clamped write needs no case of its own — its notify carries the unit's
 * value, and that value is the answer.
 *
 * It lands one step ahead of the merge, which is what makes it complete: the value
 * goes into the read's private clone before diffPlans measures it, so the patch
 * carries no entry for the address, nothing is absorbed into the history baseline,
 * and `deviceView` — the same clone — agrees with the plan when live.ts re-bases its
 * snapshot from it. readIntoPlan, dropAuthored and the write witness need no part in
 * it.
 *
 * Keyed by translate.addrKey, the key live.ts's snapshot and follow index already
 * use: a second spelling of a device address is how a collapsed command misses its
 * entry.
 */
function writeOverlay(source: ParamSource, announced?: ReadonlyMap<number, number>): ParamSource {
  if (!announced?.size) return source;
  return {
    // What the overlay does not answer is the source's own — the names included, which a
    // mixer channel's source reads through the control package.
    ...source,
    get: (paramId, x, y) => {
      const said = announced.get(addrKey(paramId, x, y));
      return said === undefined ? source.get(paramId, x, y) : Promise.resolve(said);
    },
    // Numeric only: the flush's name writes go out through a separate string path
    // and are not in `written`.
    getStr: (paramId, x, y) => source.getStr(paramId, x, y),
    ...answering(source, (paramId, x, y) => announced.get(addrKey(paramId, x, y))),
  };
}

/**
 * What the unit announced, less every layout head on the model — each FX channel's EFFECT
 * TYPE and each node's insert-FX selector, every instance. A family read checks its head
 * against the unit a second time behind the values the head lays out (`readWithStableHead`),
 * and an answer taken from the announcement makes that check a constant: a selector moved
 * on the panel while the values were being read would file the other layout's raws under the
 * announced one's keys. The settle has already waited for these addresses, so a read of
 * them is the unit's value after the write.
 */
function withoutLayoutHeads(
  model: DeviceModel,
  announced?: ReadonlyMap<number, number>,
): ReadonlyMap<number, number> | undefined {
  if (!announced?.size) return announced;
  const heads = new Set<number>(FX_EFFECT_TYPE_PARAM.map((id) => addrKey(id, 0, 0)));
  for (const node of model.nodes) {
    const ifx = insertFxControl(model, node.id);
    if (ifx) for (const y of ifx.instances) heads.add(addrKey(ifx.param, 0, y));
  }
  return new Map([...announced].filter(([addr]) => !heads.has(addr)));
}

export interface ReadbackResult {
  /**
   * Count of node/parameter groups successfully read and applied to the plan
   * across every section (channels, sends, bus faders, insert FX, EQ, duckers,
   * STEREO master, monitor, OSC, routing selectors) — not just channels.
   */
  applied: number;
  /** Per-group read failures (e.g. timeout, unknown source port), if any. */
  errors: string[];
  /**
   * Ids of nodes a read attempted but failed on, so the UI can flag a node still
   * showing its plan value as not read from the device. Body groups (a node's own
   * settings) take part, and so do the exclusive selectors — source, routing
   * receivers, record-track slots and ducker key — whose failed or undecodable read
   * leaves the plan's own wire in place (see applyDeviceState). Physical input
   * nodes are never attempted and so never appear here. Transient: not serialized
   * into the plan.
   */
  unreadNodes: Set<string>;
  /**
   * The sample rate this read established at its source, when it read one at all: a
   * scoped read never asks (the address has no owner node), and a full read whose
   * `766` failed leaves it unset. Separate from the plan's own `sampleRate` because
   * the two are not the same number — under the "Scene only" device scope the read's
   * rate is discarded from the plan again (`main.ts` applyDeviceStateScoped), and a
   * merge deciding anything from the plan's copy would be reading its own input.
   *
   * "Its source" rather than "the unit" because `applySourceState` is a full pass too and
   * its source is a `.urxf` file. That path reaches no merge and passes no hold, so no
   * consumer reads a file's rate as the unit's — but the field is the wrong one to answer
   * a question about the hardware from without checking which read filled it.
   */
  deviceSampleRate?: number;
  /**
   * Receivers the unit never leaves without a source (`DeviceModel.requiredSources`) that this
   * read found holding NONE, a state their own source list does not offer. The read reflects it
   * as no wire, so the plan it wrote into holds the unit's own state; what the plan on screen
   * holds instead is the caller's to decide. Absent when the read found none.
   */
  unsourced?: string[];
  /**
   * The same receivers, where this read did not establish the source at all: a read that
   * failed, a port it could not decode, a source outside the receiver's list. The plan's own
   * wire stands there, and the receiver is in `unreadNodes` as well — which cannot say the
   * source was what went unread, since the node carries other reads (STREAMING's DELAY).
   * Absent when there was none.
   */
  sourceUnread?: string[];
  /**
   * Each name this read took as the unit held it, by address (`<param>:<y>`; a bus's name has two,
   * and each is read) — the string exactly, or the preset the unit names a channel with, which the
   * plan holds as no name: before the bound the plan stores a name under, which cuts it to the
   * unit's length and drops its trailing blanks. What Live sync records as the unit's is this, not
   * the plan's copy. Absent when the read took no name.
   */
  heldNames?: ReadonlyMap<string, HeldNameValue>;
  /**
   * Nodes whose colour this read could not take because the setting refused the unit's answer — an
   * index outside the palette (`RefusedReadingError`). A colour is an annotation, so the node is not in
   * `unreadNodes` for it; a caller that must not go on from such a colour reads it here. Absent when
   * there was none.
   */
  refusedColors?: string[];
  /** The name ordering's tick (`name-clock.ts`) just before this read asked for each name in
   *  `heldNames`, by the same address: what tells a rename the unit announced after the read asked
   *  from one it announced before. Absent when the read took no name. */
  heldNameTicks?: ReadonlyMap<string, number>;
}

/** A node's fixed main path into STEREO — the send connection carrying its
 *  CH_FADER / CH_PAN (or FX channel fader / balance). The canonical lookup shared
 *  by the channel and FX readback groups and the direct-apply fader/pan placement. */
function mainSendConn(plan: Plan, nodeId: string): PlanConnection | undefined {
  return plan.connections.find((c) => c.from === ref(nodeId, "out") && c.to === ref("bus.stereo", "in"));
}

/**
 * Pull the connected device's settings into the plan, mutating it in place. The
 * caller must have connected first (platform.vdConnect) and should re-render
 * afterwards. Read failures are collected, not thrown, so one bad channel does not
 * abort the rest.
 *
 * Provenance tracks body-parameter groups (a node's own settings): each marks a
 * node `attempted` before reading and, if any of its body groups throws, the node
 * lands in `unread`. A send or an OSC assign does not — those carry routing rather
 * than a node's own state, and a successful send must not mask a channel whose body
 * read failed.
 *
 * The EXCLUSIVE selectors are the deliberate exception, and every one of them takes
 * it: source, routing, record slot and ducker key. Each of those leaves the plan's
 * OWN wire in place when the read fails or names a port this build cannot decode —
 * clearing it would be worse — so the node is still showing a plan value rather than
 * the device's, which is exactly what the flag means. Without it the badge and the
 * report's "nodes left at plan default" section said the node had been read in full,
 * and a converge would be built on that.
 *
 * The returned unreadNodes set is `attempted ∩ failed`, so the UI flags exactly
 * the nodes still showing a plan default rather than the live value.
 */
export async function applyDeviceState(
  model: DeviceModel,
  plan: Plan,
  signal?: AbortSignal,
  only?: ReadonlySet<string>,
  /** Writes the caller made immediately before this read (see settle.PendingWrites).
   *  The pass holds until the unit has spoken for the addresses it is about to ask
   *  about, and answers each of those from WHAT THE UNIT ANNOUNCED — reading the rest as
   *  usual. Live sync's sideEffect refetch is the one caller; every other path (the
   *  Fetch button, the self-test, prepare, compare) reads nothing it just wrote and
   *  passes nothing.
   *
   *  Waited HERE rather than before the call, because readIntoPlan clones the plan at
   *  the call: a wait taken outside is a window in which an operator edit lands in
   *  neither the clone the read diffs from nor the witness that protects an edit made
   *  during the read, and the merge would revert it. Inside, both cover it — at the
   *  cost of holding the undo refusal (main.ts's followReads) open for the wait as well
   *  as the read. Kept that way deliberately: the refusal exists because a device read
   *  holds the plan, the clone and the witness are already open here, and committing an
   *  entry against them would freeze this read's own writes into it. It is a deferral,
   *  not a discard, and it is bounded by the settle's own window. */
  pending?: PendingWrites,
  /** Read every group EXCEPT the node names. The live-sync refetch sets it, for the
   *  reason the name section in readPass gives; nothing else does.
   *
   *  Explicit rather than inferred from `pending`, which is what it was until a follow
   *  reconcile started carrying pending writes of its own. `recentPending()` returns an
   *  object whether or not the session has written anything, so "pending was supplied"
   *  became true for both reconciles and the names stopped being read AT ALL — a rename
   *  made on the unit never reached the plan again, with no error and no diff, since the
   *  skip also removes the read that would have disagreed. Caught by the race harness's
   *  group count (T5 concentration: 8 groups per mono channel where the pin says 9),
   *  which is the only thing that counts them. */
  skipNames = false,
  /** Skip the exclusive selectors the device keeps OUTSIDE its scenes — the microSD
   *  record assigns and the monitor source selects, named by
   *  `isSceneExternalConnection`. Set by the scene device scope, and by nothing else.
   *
   *  Under that scope the caller restores the plan's own values for exactly these
   *  wires after the read (`main.ts` applyDeviceStateScoped → scene-scope.ts), so
   *  reading them cannot change the plan — it can only return a VERDICT about routing
   *  the session does not sync. That verdict is not inert: a selector the unit holds
   *  in a shape the plan cannot express lands in `errors`, and an incomplete read is
   *  what stops a live session from starting and ends a running one — so a monitor
   *  source held in a shape the unit's own list does not offer would stop Live sync for
   *  a session that does not sync the monitors at all. */
  skipSceneExternal = false,
): Promise<ReadbackResult> {
  // Only `mustSettle` — the addresses inside this read's scope — may hold it open, and
  // it holds for all of them: a changed write ends its own wait at its notify, one that
  // may be a no-op can only end at the bound, and neither may be read before then. A
  // write to some node this read does not touch names no boundary it needs and would
  // cost the drag that produced it a window; the settle judges it anyway, and reports a
  // changed one the unit never announced so the follow side can repair it. See
  // settle.ts.
  const announced = pending
    ? await writeSettle.settle(pending.written, {
        mustSettle: pending.mustSettle,
        mustAnnounce: pending.mustAnnounce,
        boundaryMarks: pending.boundaryMarks,
        // Without this the obligations here are value-less, and a value-less obligation
        // cannot tell the two one-notify cases apart: it takes an EARLIER write's
        // announcement as the answer to the write that superseded it, which is the reading
        // that is wrong exactly when the later write was acked and silently discarded.
        expected: pending.expected,
        signal,
      })
    : undefined;
  return readPass(
    writeOverlay(LIVE_SOURCE, withoutLayoutHeads(model, announced)),
    model,
    plan,
    signal,
    only,
    skipNames,
    skipSceneExternal,
  );
}

/**
 * A source that answers with the PLAN's own value wherever the unit is still holding what
 * this session last sent there — see `applySilentState`'s `sent`.
 *
 * The plan's side is the emit, which is the one thing that can say what raw the plan means
 * at an address: taken from `planToCommands`, so the comparison is between two values of
 * the same encoding rather than between a raw and a plan unit.
 *
 * `heads` is what makes that emit comparable at all. An emit is LAID OUT by the plan's own
 * layout heads — an FX channel's EFFECT TYPE, a node's insert-FX selector — so where the
 * plan holds a head the unit has not been given, every address behind it means one
 * parameter on the unit and a different one in the plan, and answering there hands the
 * reader a value of the wrong parameter. The plan handed in therefore wears the unit's
 * heads, and each head address answers from this map: the unit's own value, read once
 * (`applySilentState`) ahead of everything it lays out.
 */
function sentOverlay(
  source: ParamSource,
  model: DeviceModel,
  plan: Plan,
  sent?: (paramId: number, x: number, y: number, raw: number) => boolean,
  heads?: ReadonlyMap<number, number>,
): ParamSource {
  if (!sent && !heads?.size) return source;
  const mine = new Map<number, number>();
  if (sent) for (const c of planToCommands(model, plan)) mine.set(cmdAddr(c), c.vdValue);
  return {
    // What the overlay does not answer — a raw value, a name — is the source's own: every value the park reads
    // (`applySilentState`) is one of the package's settings.
    ...source,
    held: source.held ?? source,
    // The unit's value, or the plan's where the unit still holds what was last sent. A layout head (an Insert-FX
    // selector, an FX type) answers from `heads`.
    setting: async (setting, paramId, x, y) => {
      const head = heads?.get(addrKey(paramId, x, y));
      if (head !== undefined) return decodedRaw(setting, head, paramId, x, y);
      const value = await readSettingFrom(source, setting, paramId, x, y);
      const ours = sent?.(paramId, x, y, encodeSetting(setting, value)) ? mine.get(addrKey(paramId, x, y)) : undefined;
      return ours === undefined ? value : decodedRaw(setting, ours, paramId, x, y);
    },
  };
}

/** What a family read produced: the head it was read under, everything it saw, and the change
 *  it would make to the plan. Held rather than made, so an attempt the unit moved a head under
 *  can be discarded whole — see `readWithStableHead`. The merge inside `apply` reads the plan
 *  as it stands when it runs, so an edit that arrived while the head was being confirmed
 *  stands. `seen` is what two attempts are compared by, and carries every raw the read took. */
interface FamilyRead {
  head: number;
  seen: string;
  apply: (plan: Plan) => void;
}

/** How many attempts a family gets before its node is failed. Three is the shortest run that
 *  absorbs one excursion — the attempt it lands in, and the two clean ones that agree. */
const FAMILY_READ_ATTEMPTS = 4;

/**
 * Read a family whose layout a HEAD decides, and apply it only once two readings agree.
 *
 * The values behind such a head mean nothing without it: read while the unit was on one type
 * and filed under another's keys, they are a parameter set the unit never had. So the head is
 * read again once the values are in — and that alone is not enough. A head at the same value
 * either side of a read says nothing about the middle: taken to another effect and back while
 * the raws were being read, it leaves both readings equal and the values between them off the
 * OTHER layout. What closes that is a second full reading: the attempt is applied only when
 * it MATCHES the one before it, head and every raw alike, so a set that landed in the plan
 * was observed twice with nothing moving in between.
 *
 * An attempt whose head moved under it is discarded outright and stops being a candidate for
 * the pair — the next one is read against the head the unit holds now, and with no plan
 * substitution for the addresses that head lays out, since the emit that guard answers from
 * was laid out by the head this started on. A family that never produces a matching pair
 * inside its budget fails the node, which is what every other read here does with values it
 * could not complete.
 *
 * NOTHING reaches the plan until a pair agrees: the attempts return what they WOULD write.
 * Written straight into the plan instead, a discarded attempt left the layout it was read in
 * behind — under the keys that layout owns, which is some dormant family's own namespace —
 * and a node that failed every attempt arrived at its caller already carrying half the values
 * the failure is about.
 *
 * `onMoved` hands the fresh head back to whatever cached it.
 */
async function readWithStableHead(
  recheck: ParamSource,
  head: readonly [number, number, number],
  what: string,
  read: () => Promise<FamilyRead>,
  onMoved?: (now: number) => void,
): Promise<FamilyRead> {
  let prev: FamilyRead | null = null;
  for (let attempt = 0; attempt < FAMILY_READ_ATTEMPTS; attempt++) {
    let got: FamilyRead;
    try {
      got = await read();
    } catch (e) {
      // A value read strictly under a head that moved during the attempt can be one the moved head's
      // layout refuses — through the control package, a value read while the head names another effect
      // is refused outright — so an attempt that failed after its head is discarded like one the head
      // moved under, where the head has moved since; under the same head the failure is the node's own.
      if (!(e instanceof HeadedReadError)) throw e;
      const now = await recheck.get(head[0], head[1], head[2]);
      if (now === e.head) throw e.cause;
      onMoved?.(now);
      continue;
    }
    const now = await recheck.get(head[0], head[1], head[2]);
    // An attempt the head moved under is no candidate, and it needs no bookkeeping of its
    // own: `seen` opens with the head, so nothing read under another one can pair with it.
    if (now !== got.head) {
      onMoved?.(now);
      continue;
    }
    if (prev && prev.seen === got.seen) return got;
    prev = got;
  }
  throw new Error(`the ${what} did not hold still while the values behind it were read`);
}

/** A family read's failure after its head was read: the head it read the values under, and the failure. */
class HeadedReadError extends Error {
  constructor(
    readonly head: number,
    override readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** `values`, with a failure of it carrying `head` (`HeadedReadError`). */
async function underHead<T>(head: number, values: () => Promise<T>): Promise<T> {
  try {
    return await values();
  } catch (e) {
    throw new HeadedReadError(head, e);
  }
}

/** Read one layout head through the control package (`setting`: an Insert-FX selector, an FX
 *  type) and record it, so the family read behind it takes this answer rather than asking the
 *  link for the same address a second time. */
async function readHead(
  source: ParamSource,
  heads: Map<number, number>,
  setting: PackageSetting,
  paramId: number,
  y: number,
): Promise<number> {
  const raw = await readRawFrom(source, setting, paramId, y);
  heads.set(addrKey(paramId, 0, y), raw);
  return raw;
}

/**
 * Read the addresses the unit does NOT announce, and apply them to the plan.
 *
 * Three families emit nothing when the unit's own panel moves them (architecture.md,
 * "Live sync"): the FX channels' effect arrays, the insert-FX engine arrays, and D.Gain.
 * Device follow is a push mechanism, so nothing arms a read for them — the plan can hold
 * a value the unit stopped having, with no event anywhere to say so, until something
 * pushes the plan back over the unit. This is the park that runs in front of such a push.
 *
 * It reads THROUGH the same per-family readers the full pass uses rather than decoding
 * the same addresses a second time: a park and a full read that disagreed about one of
 * these would both look right on their own.
 *
 * Deliberately narrow. The owner nodes' bodies carry far more than these three families,
 * and reading a whole node would make the park device-wins on everything it touches —
 * which is the full reconcile's job, on its own trigger, and not this one's.
 */
export async function applySilentState(
  model: DeviceModel,
  plan: Plan,
  signal?: AbortSignal,
  /** See applyDeviceState: writes the caller made immediately before this read. The park
   *  runs in front of a write rather than behind the change it is reading, so it can land
   *  inside the window in which the unit still answers a just-written address with the
   *  value it replaced. */
  pending?: PendingWrites,
  /**
   * Whether the unit is still holding the value this session last sent to that address
   * (`live.holdsSent`). What it guards is an edit sitting in the plan waiting for the next
   * flush: every other read here answers a device-side event, and this one answers a write
   * the app is about to make — so it arrives with that edit unsent, and reading then puts
   * the unit's PRE-edit value over it. The merge cannot help: it protects an edit made
   * DURING a read, and this one was made before it.
   *
   * Where the two agree the unit has nothing to say, so the read answers with the plan's
   * own current value and that address changes nothing. Where they disagree, something
   * that is not this session moved it, which is exactly what the park exists to find.
   *
   * Absent = adopt everything, which is right for a caller with a warrant of its own.
   */
  sent?: (paramId: number, x: number, y: number, raw: number) => boolean,
  /**
   * Which of the three families, on which nodes, this pass covers — `silentKey` entries.
   *
   * `exclude` is what a converge's own heads reset (`ParamSpec.resets`): the head write is
   * what made the unit hold that value, and the converge is what puts the operator's back,
   * so a read there would adopt the reset and the restore would never go out. Per FAMILY
   * rather than per node, since a channel carries a COMP/EQ type and an insert effect at
   * once and only one of them is ever the head's.
   *
   * `only` narrows the pass to what its caller is about to write over — the park in front
   * of a head write names the families that head resets and nothing else. Absent = every
   * family on every node.
   *
   * `keepHeads` leaves the plan's own layout heads standing, and belongs to that same
   * caller: the plan is holding the selection the write is about to carry while the unit is
   * still on the outgoing one, so the values are read under the UNIT's head and filed under
   * the keys that head owns, and the head itself stays the operator's. Adopting it there
   * would put the outgoing selection back and the write would never go out.
   *
   * `keepFx` names, per FX channel, the parameter keys whose plan value the read leaves standing:
   * the keys an EFFECT TYPE selection put at the incoming type's factory values, which is what
   * the unit holds there once the type write refills them. The outgoing effect's value for a key
   * the two types share has no slot left to belong to on the unit.
   */
  scope?: {
    exclude?: ReadonlySet<string>;
    only?: ReadonlySet<string>;
    keepHeads?: boolean;
    keepFx?: ReadonlyMap<string, ReadonlySet<string>>;
  },
): Promise<ReadbackResult> {
  const covers = (family: SilentFamily, nodeId: string): boolean => {
    const key = silentKey(family, nodeId);
    return !scope?.exclude?.has(key) && (scope?.only === undefined || scope.only.has(key));
  };
  const announced = pending
    ? await writeSettle.settle(pending.written, {
        mustSettle: pending.mustSettle,
        mustAnnounce: pending.mustAnnounce,
        boundaryMarks: pending.boundaryMarks,
        expected: pending.expected,
        signal,
      })
    : undefined;
  const base = writeOverlay(LIVE_SOURCE, withoutLayoutHeads(model, announced));
  const errors: string[] = [];
  const attempted = new Set<string>();
  const failed = new Set<string>();
  let applied = 0;

  // Every layout head this pass will read through, taken FIRST: each covered FX channel's
  // EFFECT TYPE and each covered node's insert-FX selector. What a head decides is which
  // parameter each slot behind it is, so the emit `sentOverlay` compares against is built
  // from a plan wearing the UNIT's heads rather than the plan's own — a type the operator
  // has chosen and no flush has carried yet otherwise has the outgoing array read as the
  // incoming type's, filed under keys the outgoing effect never had and sent back to the
  // unit as that type's factory values.
  //
  // A head that cannot be read fails its node the way the family read below does, and that
  // node is then left alone: with no head there is nothing to say how to read it.
  const heads = new Map<number, number>();
  const asUnit: Plan = { ...plan, nodeParams: { ...plan.nodeParams } };
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const fxY = fxChannelIndex(node.id);
    const ifx = insertFxControl(model, node.id);
    const fxHead = fxY !== null && covers("fx", node.id) ? FX_EFFECT_TYPE_PARAM[fxY] : null;
    const insertHead = ifx && covers("insertFx", node.id) ? ifx : null;
    if (fxHead === null && insertHead === null) continue;
    attempted.add(node.id);
    try {
      if (fxHead !== null) {
        const type = await readHead(base, heads, fxTypeSetting(model, fxY!), fxHead, 0);
        asUnit.nodeParams[node.id] = {
          ...asUnit.nodeParams[node.id],
          fxEffect: { ...asUnit.nodeParams[node.id]?.fxEffect, type },
        };
      }
      if (insertHead) {
        const raw = await readHead(
          base,
          heads,
          insertFxHeadSetting(model, node.id, "type"),
          insertHead.param,
          insertHead.instances[0]!,
        );
        asUnit.nodeParams[node.id] = { ...asUnit.nodeParams[node.id], insertFx: normalizeInsertFx(raw) };
      }
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const source = sentOverlay(base, model, asUnit, sent, heads);
  // The same source with the guard off. What the guard answers with is the plan's emit, and
  // an emit is comparable to the unit only while the unit's head is the one this session
  // last sent there: moved on the panel, the SNAPSHOT it is judged against holds the
  // previous layout's raws, so a slot whose two layouts happen to agree on a number reads
  // as "still what we sent" and the unit's own value is replaced by the plan's.
  const plain = sentOverlay(base, model, asUnit, undefined, heads);
  const agrees = (head: readonly [number, number, number]): boolean =>
    sent !== undefined && sent(head[0], head[1], head[2], heads.get(addrKey(head[0], head[1], head[2])) ?? Number.NaN);
  const staged = async (
    head: readonly [number, number, number],
    what: string,
    read: (laidOut: ParamSource) => Promise<FamilyRead>,
  ): Promise<FamilyRead> => {
    // The head `source`'s emit was laid out by: the one read ahead of the pass.
    const laidOutBy = heads.get(addrKey(head[0], head[1], head[2]));
    return readWithStableHead(
      base,
      head,
      what,
      // The guard is kept for everything the head does NOT lay out — an insert effect's
      // bypass — since a type says nothing about what that means. It is the addresses
      // BEHIND the head that a moved one makes incomparable, and `agrees`
      // asks that of the head the unit holds NOW, which is what an attempt whose head moved
      // leaves behind for the next one. The emit is only comparable while that head is
      // also the one it was laid out by: a head that moved and came back to the sent one
      // agrees with the snapshot while the emit still describes the other layout.
      () => read(agrees(head) && heads.get(addrKey(head[0], head[1], head[2])) === laidOutBy ? source : plain),
      (now) => heads.set(addrKey(head[0], head[1], head[2]), now),
    );
  };

  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const fxY = fxChannelIndex(node.id);
    if (fxY === null || !covers("fx", node.id) || failed.has(node.id)) continue;
    attempted.add(node.id);
    try {
      const got = await staged([FX_EFFECT_TYPE_PARAM[fxY], 0, 0], "EFFECT TYPE", (laidOut) =>
        readFxEffectInto(source, model, node.id, fxY, scope?.keepHeads, laidOut, scope?.keepFx?.get(node.id)),
      );
      got.apply(plan);
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const ifx = insertFxControl(model, node.id);
    if (!ifx || !covers("insertFx", node.id) || failed.has(node.id)) continue;
    attempted.add(node.id);
    try {
      const got = await staged([ifx.param, 0, ifx.instances[0]], "insert-FX selector", (laidOut) =>
        readInsertFxInto(source, model, node.id, ifx, scope?.keepHeads, laidOut),
      );
      got.apply(plan);
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // D.Gain, per digital source some channel of this plan reads — the ones a write would send.
  // A jack's A.Gain is announced, so reading it here would put a second read on an address
  // device follow already covers, and adopt it on a trigger the operator's own gesture does
  // not share.
  const read = inputStageReadSet(model, plan).sources;
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const address = D_GAIN_SOURCES[node.id];
    const token = sourceTokenOf(node.id);
    if (!address || !token || !read.has(node.id) || !covers("dGain", node.id)) continue;
    attempted.add(node.id);
    try {
      plan.nodeParams[node.id] = {
        ...plan.nodeParams[node.id],
        dGain: await readInputGain(source, model, token, address.id, address.instances[0]!),
      };
      applied++;
    } catch (e) {
      failed.add(node.id);
      const note = unverifiedGuessNote(model, address.id, address.instances[0]);
      errors.push(`${node.label}${note}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { applied, errors, unreadNodes: new Set([...attempted].filter((id) => failed.has(id))) };
}

/**
 * Apply a parsed settings file (.urxf) to the plan, through the same inverse the
 * device read uses. The file cannot supply the model (its header names no variant)
 * or the editing layer (positions / hidden / notes have no parameter), so the
 * caller picks the model and the values land on the plan already open.
 */
export async function applySourceState(
  model: DeviceModel,
  plan: Plan,
  from: ParamSource,
  signal?: AbortSignal,
): Promise<ReadbackResult> {
  return readPass(from, model, plan, signal);
}

async function readPass(
  source: ParamSource,
  model: DeviceModel,
  plan: Plan,
  signal?: AbortSignal,
  only?: ReadonlySet<string>,
  /** Skip the name pass. Only Live sync's `sideEffect` refetch sets it — see the
   *  name section below for why that read must not happen at all rather than
   *  being made to wait. */
  skipNames = false,
  /** Skip the exclusive selectors the device keeps outside its scenes — applyDeviceState's
   *  own parameter carries why. */
  skipSceneExternal = false,
): Promise<ReadbackResult> {
  const { vdGet, vdGetStr } = readers(source);
  ensureFixedConnections(model, plan);
  // Scoped readback: when `only` is given, every per-node group whose owner id is
  // not in the set is skipped, so a settled device-side change re-reads just the
  // touched node(s) rather than the whole device. want() gates each group by the
  // same owner id that planToCommands stamps onto VdCommand.node (see follow.ts).
  // Global, non-node groups (sample rate, SD Rec track count) run on a full read
  // only. The decode logic is shared with the full read verbatim — no second
  // inverse — so a scoped read can never drift from applyDeviceState.
  const want = (id: string): boolean => only === undefined || only.has(id);
  const errors: string[] = [];
  // Body-parameter provenance: nodes whose own settings a group tried to read,
  // and the subset whose read failed. unreadNodes = attempted ∩ failed.
  const attempted = new Set<string>();
  const failed = new Set<string>();
  let applied = 0;
  let deviceSampleRate: number | undefined;
  const unsourced: string[] = [];
  const sourceUnread: string[] = [];
  const refusedColors: string[] = [];
  const heldNames = new Map<string, HeldNameValue>();
  const heldNameTicks = new Map<string, number>();

  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "channel") continue;
    if (!want(node.id)) continue;
    // Mono → 139/140/141 at input index; stereo → 266/267/268 at stereo index.
    const cc = channelControl(model, node.id);
    if (!cc) continue;
    const conn = mainSendConn(plan, node.id);
    if (!conn) continue;
    attempted.add(node.id);
    // The basic channel controls, read through the control package from the unit (or decoded
    // with its codec from a file): a raw the package reads as an invalid response fails the read,
    // and the channel is one the read could not take.
    const channel = channelOf(node.id)!;
    const setting = (id: ChannelSettingId, side?: "left" | "right"): PackageSetting => ({
      model: model.id,
      id,
      target: side ? { channel, side } : { channel },
    });
    const read = (id: ChannelSettingId, paramId: number, y: number, side?: "left" | "right"): Promise<PackageValue> =>
      readSettingFrom(source, setting(id, side), paramId, 0, y);
    /** A choice the plan keeps as the unit's raw value (Rec Point, PAN/BAL). */
    const readRaw = async (id: ChannelSettingId, paramId: number, y: number): Promise<number> =>
      encodeSetting(setting(id), await read(id, paramId, y));
    // The channel's processing, read through the control package the same way.
    const proc = processingSource(source, model, node.id);
    const { vdGet: procGet } = readers(proc);
    try {
      const fader = await read("channel.fader", cc.fader, cc.y);
      const level = fader === "-inf" ? LEVEL_OFF_DB : Number(fader);
      const pan = Number(await read("channel.pan", cc.pan, cc.y));
      const on = (await read("channel.on", cc.on, cc.y)) === true;
      const update: NodeParams = { on };
      if (cc.hasHpf) {
        update.hpf = vdToBool(await procGet(PARAMS.HPF_ON.id, 0, cc.y));
        update.hpfFreq = vdToFreq(await procGet(PARAMS.HPF_FREQ.id, 0, cc.y));
      }
      if (cc.hasMicStrip) update.compEqType = await procGet(PARAMS.COMP_EQ_TYPE.id, 0, cc.y);
      // Rec Point: per-channel record / direct-out tap (cc.recPoint = mono 137 / stereo 264).
      update.recPoint = await readRaw("channel.rec-point", cc.recPoint, cc.y);
      // Signal Type (stereo link, 23) + PAN/BAL (891): pair-level CH SETTING held on
      // the pair's primary (odd) channel. Read at the primary's input index only.
      if (model.channelPairs.some(([a]) => a === node.id)) {
        update.stereoLink = (await read("channel.stereo-link", PARAMS.SIGNAL_TYPE.id, cc.y)) === true;
        update.panBal = await readRaw("channel.pan-mode", PARAMS.PAN_BAL.id, cc.y);
      }
      // Polarity invert: one (mono) or two independent L/R (stereo).
      for (const ph of cc.phases) {
        const side = ph.side === "L" ? "left" : ph.side === "R" ? "right" : undefined;
        update[ph.key] = (await read("channel.polarity", ph.param, ph.y, side)) === "inverted";
      }
      // Channel-strip section ON (GATE/COMP/EQ). The active COMP/EQ bank follows
      // the type just read; each toggle decodes against its own onValue polarity.
      for (const sec of channelSections(model, node.id, update.compEqType ?? 0)) {
        update[sec.key] = (await procGet(sec.param, 0, sec.y)) === sec.onValue;
      }
      // Input 4-band PEQ band values (mono COMP->EQ mode / stereo channels).
      const ieq = inputEq(model, node.id, update.compEqType ?? 0);
      if (ieq) update.eqBands = await readEqBands(proc, ieq);
      // Input EQ 1-knob (ON / TYPE / LEVEL).
      const iok = eqOneKnob(model, node.id, update.compEqType ?? 0);
      if (iok) {
        update.eqOneKnob = await readEqOneKnob(proc, iok);
        update.eqOneKnobBase = await readEqOneKnobBase(proc, iok, update.eqOneKnob);
      }
      // Input GATE / COMP detail values (MONO IN channels; COMP only in COMP->EQ).
      const dyn = channelDynamics(model, node.id, update.compEqType ?? 0);
      if (dyn) {
        update.gate = await readDyn(proc, dyn.gate, dyn.y);
        if (dyn.comp) {
          update.comp = {
            ...(await readDyn(proc, dyn.comp, dyn.y)),
            knee: await procGet(PARAMS.COMP_KNEE.id, 0, dyn.y),
            autoMakeup: vdToBool(await procGet(PARAMS.COMP_AUTO_MAKEUP.id, 0, dyn.y)),
            oneKnob: vdToBool(await procGet(PARAMS.COMP_ONE_KNOB.id, 0, dyn.y)),
            oneKnobLevel: await procGet(PARAMS.COMP_ONE_KNOB_LEVEL.id, 0, dyn.y),
          };
        } else if ((update.compEqType ?? 0) === COMP_EQ_SSMCS) {
          // SSMCS mode: read the morphing strip's raw values (mirrors emission).
          // Comp/EQ section ON were read above via channelSections (compOn/eqOn).
          // Sweet Spot Data is a string param (91), read through the package as the preset's index.
          const sweetSpotData = await readPresetFrom(
            source,
            { model: model.id, id: "channel.ssmcs.preset", target: { channel } },
            PARAMS.SWEET_SPOT_DATA.id,
            dyn.y,
          );
          update.ssmcs = {
            ...(await readSsmcs(proc, model, node.id, dyn.y)),
            ...(sweetSpotData === undefined ? {} : { sweetSpotData }),
          };
        }
      }
      // → STEREO bus assign ON (post-fader, V1.3) onto the main path connection's on.
      const stereoOn = (await read("channel.stereo-assign", cc.stereoOn, cc.y)) === true;
      conn.params = { ...conn.params, level, pan, on: stereoOn };
      plan.nodeParams[node.id] = { ...plan.nodeParams[node.id], ...update };
      // A knob read off holds no base: the key leaves the node rather than being held as undefined.
      if (iok && update.eqOneKnobBase === undefined) delete plan.nodeParams[node.id].eqOneKnobBase;
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The input stage, on the node that holds it: every jack of each MIC/LINE node (+48V,
  // A.Gain, Clip Safe, and HI-Z where the jack has it) and every digital source's D.Gain. Read
  // whatever the routing — the unit keeps them all, and a channel routed to one later shows
  // and writes the value the unit holds.
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (!want(node.id)) continue;
    const base = MIC_LINE_JACK_BASE[node.id];
    const address = D_GAIN_SOURCES[node.id];
    if (base === undefined && !address) continue;
    attempted.add(node.id);
    // The address being read, so a failure names the unverified mapping it rests on.
    let at: [number, number] = [0, 0];
    // The control package's settings, read through it from the unit (`readSettingFrom`).
    const read = async (setting: PackageSetting, paramId: number, y: number): Promise<number | boolean> => {
      at = [paramId, y];
      return (await readSettingFrom(source, setting, paramId, 0, y)) as number | boolean;
    };
    try {
      const update: Record<string, number | boolean> = {};
      if (base !== undefined) {
        for (const side of ["L", "R"] as const) {
          const j = base + (side === "R" ? 1 : 0);
          const jack = (id: PackageSetting["id"]): PackageSetting => ({
            model: model.id,
            id,
            target: { input: j + 1 },
          });
          update[jackKey("phantom", side)] = await read(jack("input.phantom"), PARAMS.PHANTOM.id, j);
          update[jackKey("gain", side)] = await read(jack("input.gain"), PARAMS.HA_GAIN.id, j);
          update[jackKey("clipSafe", side)] = await read(jack("input.clip-safe"), PARAMS.CLIP_SAFE.id, j);
          if ((HI_Z_JACKS[model.id] ?? []).includes(j))
            update[jackKey("hiZ", side)] = await read(jack("input.hi-z"), PARAMS.HI_Z.id, j);
        }
      }
      const token = sourceTokenOf(node.id);
      if (address && token)
        update.dGain = await read(
          { model: model.id, id: "source.gain", target: { source: token } },
          address.id,
          address.instances[0]!,
        );
      plan.nodeParams[node.id] = { ...plan.nodeParams[node.id], ...update };
      applied++;
    } catch (e) {
      failed.add(node.id);
      const note = unverifiedGuessNote(model, at[0], at[1]);
      errors.push(`${node.label}${note}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // CH / FX-channel → MIX/FX sends. Every send is fixed (always wired), so its wire
  // is kept and the device's ON/OFF is stored in params.on alongside level / pan /
  // tap; readback never adds or removes a send wire. ensureFixedConnections (above)
  // has already materialized any missing fixed wire, so an entry exists here.
  const sendsRead = new Set<string>();
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "channel" && fxChannelIndex(node.id) === null) continue;
    if (!want(node.id)) continue;
    sendsRead.add(node.id);
    for (const bus of model.nodes) {
      if (bus.kind !== "bus") continue;
      const sc = sendControl(model, node.id, bus.id);
      if (!sc) continue;
      const from = ref(node.id, "out");
      const to = ref(bus.id, "in");
      // Through the control package, at the send's L slot: a raw it refuses fails the read, and the
      // source is a node the read could not take.
      const read = (id: SendSettingId, paramId: number): Promise<number> =>
        readRawFrom(source, sendSetting(model, node.id, bus.id, id), paramId, sc.y);
      try {
        const on = vdToBool(await read("send.on", sc.on[0]!));
        const idx = plan.connections.findIndex((c) => c.from === from && c.to === to);
        const params: ConnParams = { level: vdToLevel(await read("send.level", sc.level[0]!)), on };
        if (sc.pan.length) params.pan = vdToPan(await read("send.pan", sc.pan[0]!));
        params.tap = vdToBool(await read("send.tap", sc.tap)) ? "pre" : "post";
        if (idx >= 0) plan.connections[idx].params = { ...plan.connections[idx].params, ...params };
        else plan.connections.push({ from, to, kind: "send", params });
        applied++;
      } catch (e) {
        attempted.add(node.id);
        failed.add(node.id);
        errors.push(`${node.label} → ${bus.label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // MIX 1/2 → STEREO "TO ST" switch (677, MIX L instance) onto the fixed MIX →
  // STEREO connection's params.on (mirror of the TO_ST emit in translate.ts).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const mix = MIX_FADER_INSTANCES[node.id];
    if (!mix) continue;
    if (!want(node.id)) continue;
    const conn = mainSendConn(plan, node.id);
    if (!conn) continue;
    try {
      const toSt = await readRawFrom(source, busSetting(model, node.id, "bus.stereo-assign"), PARAMS.TO_ST.id, mix[0]);
      conn.params = { ...conn.params, on: vdToBool(toSt) };
      applied++;
    } catch (e) {
      // The MIX is a node the read could not take, as for a send.
      attempted.add(node.id);
      failed.add(node.id);
      errors.push(`${node.label} → STEREO (TO ST): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // FX channel → STEREO main path: the FX channel master fader (337) / balance
  // (339) carry the fixed FX-channel → STEREO send's level / pan (mirrors the
  // channel main path above; the FX channel ON toggle is read via busMasterOn).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    const fxY = fxChannelIndex(node.id);
    if (fxY === null) continue;
    if (!want(node.id)) continue;
    // FX-channel effect (EFFECT TYPE + parameter array): a node-level attribute,
    // read whether or not the FX → STEREO main path is wired.
    attempted.add(node.id);
    try {
      const got = await readWithStableHead(source, [FX_EFFECT_TYPE_PARAM[fxY], 0, 0], "EFFECT TYPE", () =>
        readFxEffectInto(source, model, node.id, fxY),
      );
      got.apply(plan);
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const conn = mainSendConn(plan, node.id);
    if (!conn) continue;
    try {
      // The FX return's own bus controls, through the control package.
      const read = (id: BusSettingId, paramId: number): Promise<number> =>
        readRawFrom(source, busSetting(model, node.id, id), paramId, fxY);
      const level = vdToLevel(await read("bus.fader", PARAMS.FX_CHANNEL_FADER.id));
      const pan = vdToPan(await read("bus.balance", PARAMS.FX_CHANNEL_BAL.id));
      const on = vdToBool(await read("bus.stereo-assign", FX_STEREO_ASSIGN_ON));
      conn.params = { ...conn.params, level, pan, on };
      applied++;
    } catch (e) {
      // Mirror the channel main path: a failed main-path read flags the FX node as
      // unread, so a partial fetch never shows it at plan defaults with no badge.
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Bus output faders: STEREO master (581) and MIX (674); read the first instance.
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "bus") continue;
    if (!want(node.id)) continue;
    const bf = busFader(node.id);
    if (!bf) continue;
    attempted.add(node.id);
    try {
      // Through the control package, at the first instance.
      const fader = await readRawFrom(source, busSetting(model, node.id, "bus.fader"), bf.param, bf.instances[0]!);
      const next: NodeParams = { ...plan.nodeParams[node.id], level: vdToLevel(fader) };
      // Master balance (STEREO 583 / MIX 676): same instance layout as the fader.
      const bb = busBalance(node.id);
      if (bb)
        next.pan = vdToPan(
          await readRawFrom(source, busSetting(model, node.id, "bus.balance"), bb.param, bb.instances[0]!),
        );
      plan.nodeParams[node.id] = next;
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // CH SETTING color (palette index → swatch hex): input channels (20) and the
  // MIX/STEREO buses (586 / 496). Off clears the override. Read through the control package
  // at the first instance, which fails the read on an index outside its palette.
  // Kept out of the body-read provenance (attempted/failed) — a color is an
  // annotation, not a node's settings, so a color read failure must not flag the
  // node's body as unread.
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (!want(node.id)) continue;
    const cc = colorControl(model, node.id);
    if (!cc) continue;
    try {
      const channel = channelOf(node.id);
      const colorSetting: PackageSetting =
        channel === undefined
          ? busSetting(model, node.id, "bus.color")
          : { model: model.id, id: "channel.color", target: { channel } };
      const index = await readRawFrom(source, colorSetting, cc.param, cc.instances[0]!);
      const color = colorIndexToPlan(index);
      if (color) plan.nodeColors[node.id] = color;
      else delete plan.nodeColors[node.id];
      applied++;
    } catch (e) {
      if (e instanceof RefusedReadingError) refusedColors.push(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // CH SETTING name (string param via the string IPC): same node set as color.
  // A non-empty device name becomes the node-name override; an empty one clears
  // it so the canvas falls back to the model's default label. Like color, kept
  // out of the body-read provenance.
  //
  // Live sync's `sideEffect` refetch skips this entirely, and the reason is not
  // cost. **The name path has the same post-write staleness window as every
  // numeric one**: a just-written name still answers as the PREVIOUS name for a
  // while. But the numeric repair does not reach here. `writeOverlay` answers an
  // address out of what the unit ANNOUNCED for it, and no name announcement can
  // get into it: a name is written on the string path (`vdSetStr`), and that loop
  // in `live.ts` records nothing in the flush's write ledger, so a name address is
  // never in the `PendingWrites` the overlay is built from. The unit's notify
  // itself does arrive — name addresses are registered, which is what carries a
  // rename made on the unit — but it arrives at the follow layer, not here. A
  // settle would therefore always spend its whole bound, and answering from the
  // send is what D1 forbids.
  //
  // Not reading is the right answer rather than the cheap one. The refetch exists
  // to collect what the unit RECOMPUTED because of a write, and no parameter
  // write makes the unit recompute a name. What the read could only do here is
  // harm: a rename flushed in the same window comes back as the name it
  // replaced, and `live.ts` puts that into the plan AND `nameSnapshot` together
  // — they agree, no diff remains, and the operator's rename is reverted with
  // nothing left to retry. Unlike a numeric revert it does not even oscillate,
  // so nothing draws attention to it.
  //
  // A rename made on the unit still arrives, because every other caller reads names:
  // device follow's two reconciles, Fetch, compare and the self-test. That used to be
  // stated as "they pass no `pending`", the flag being inferred from it — and then the
  // scoped reconcile started carrying the session's recent writes, both reconciles
  // began skipping names, and a rename made on the unit stopped arriving anywhere. The
  // flag is now the caller's own word, so a second caller acquiring pending writes
  // cannot silently take this branch with it.
  if (!skipNames) {
    for (const node of model.nodes) {
      signal?.throwIfAborted();
      if (!want(node.id)) continue;
      const nc = nameControl(model, node.id);
      if (!nc) continue;
      try {
        // Normalized on the way IN as well as on the way out. The unit's name screen
        // takes 8 characters but the wire does not enforce that (a 20-character name
        // is storable and reads back whole), and an unbounded one in the plan draws a
        // node label across its neighbours; normalizing here also lets the next
        // converge settle it on the device instead of diffing against a name emit
        // would cut. Trailing padding goes with it — trimEnd and not trim, because the
        // device right-aligns numbers in the stereo pair labels, so the factory name
        // really is " 5/ 6" and a leading-space strip would write the shortened form
        // back on the next sync. An all-blank name reads as empty and clears the key.
        // A mixer channel's name, and a bus's at its first address, is read through the control
        // package where the source reads the unit (`nameSettingAt`).
        const readAt = (y: number): Promise<HeldNameValue> => {
          const at = nameSettingAt(model, node.id, y);
          return at && source.name ? source.name(at.read, nc.param, y) : vdGetStr(nc.param, 0, y);
        };
        // The plan's name is the first address's. A source that reads the unit (one with `name`)
        // reads every address and keeps each as the unit held it; a settings file names a node once.
        const addresses = source.name ? nc.instances : nc.instances.slice(0, 1);
        let held: HeldNameValue = "";
        for (const [i, y] of addresses.entries()) {
          heldNameTicks.set(`${nc.param}:${y}`, nameTick());
          const at = await readAt(y);
          if (i === 0) held = at;
          heldNames.set(`${nc.param}:${y}`, at);
        }
        const name = normalizeNodeName(typeof held === "string" ? held : "");
        if (name) plan.nodeNames[node.id] = name;
        else delete plan.nodeNames[node.id];
        applied++;
      } catch (e) {
        errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // Insert FX (enum): mono input channels (135) and output buses (578 / 671),
  // plus the ON/OFF (bypass) switch (134 / 577 / 670) so a captured "selected
  // but bypassed" effect round-trips.
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (!want(node.id)) continue;
    const ifx = insertFxControl(model, node.id);
    if (!ifx) continue;
    attempted.add(node.id);
    try {
      const got = await readWithStableHead(source, [ifx.param, 0, ifx.instances[0]], "insert-FX selector", () =>
        readInsertFxInto(source, model, node.id, ifx),
      );
      got.apply(plan);
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Output bus EQ ON: STEREO (498) and MIX (591); read the first instance, through the control
  // package. So are the PEQ bands, the 1-knob and the EQ Type below (`outputSource`).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "bus") continue;
    if (!want(node.id)) continue;
    const eq = busEqOn(node.id);
    if (!eq) continue;
    attempted.add(node.id);
    try {
      const { vdGet: outGet } = readers(outputSource(source, model, node.id));
      plan.nodeParams[node.id] = {
        ...plan.nodeParams[node.id],
        eqOn: vdToBool(await outGet(eq.param, 0, eq.instances[0]!)),
      };
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Output bus 4-band PEQ band values: STEREO (single) and MIX (L/R-linked).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "bus") continue;
    if (!want(node.id)) continue;
    const oeq = outputEq(node.id);
    if (!oeq) continue;
    attempted.add(node.id);
    try {
      const out = outputSource(source, model, node.id);
      const np = { ...plan.nodeParams[node.id], eqBands: await readEqBands(out, oeq) };
      const ok = eqOneKnob(model, node.id, 0);
      if (ok) {
        np.eqOneKnob = await readEqOneKnob(out, ok);
        np.eqOneKnobBase = await readEqOneKnobBase(out, ok, np.eqOneKnob);
        if (np.eqOneKnobBase === undefined) delete np.eqOneKnobBase;
      }
      plan.nodeParams[node.id] = np;
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Output bus Flex12GEQ (V1.5): the EQ Type and the link at the L instance (both move together),
  // then each side's [GEQ] button, limit and 31 bands. STEREO's bands above 20 Hz are read here
  // like the rest, although the write never sends them (`geqBandWritable`).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "bus") continue;
    if (!want(node.id)) continue;
    const geq = busGeq(node.id);
    if (!geq) continue;
    attempted.add(node.id);
    try {
      plan.nodeParams[node.id] = {
        ...plan.nodeParams[node.id],
        ...(await readGeq(outputSource(source, model, node.id), geq, plan.nodeParams[node.id]?.geq)),
      };
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Ducker on/off: one per stereo channel, read onto the ducker node.
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "ducker") continue;
    if (!want(node.id)) continue;
    const dc = duckerControl(model, node.id);
    if (!dc) continue;
    attempted.add(node.id);
    try {
      // Read through the control package, as the stereo channel the ducker hangs under.
      const proc = processingSource(source, model, node.id);
      const { vdGet: procGet } = readers(proc);
      const duckerOn = vdToBool(await procGet(PARAMS.DUCKER_ON.id, 0, dc.y));
      const ducker = await readDyn(proc, DUCKER_FIELDS, dc.y);
      plan.nodeParams[node.id] = { ...plan.nodeParams[node.id], duckerOn, ducker };
      applied++;
      // Ducker key source (259): decode the port to its channel/bus node. A port the
      // control package does not offer fails this read, leaving the plan's wire; one
      // it offers that maps to no node here is left untouched (logged) the same way, so a
      // value we cannot map does not wrongly clear the existing wire; only the none
      // sentinel clears it.
      const port = vdToPortRef(await procGet(PARAMS.DUCKER_SRC.id, 0, dc.y));
      const src = port === null ? null : nodeForPort(model, port);
      if (src) setExclusiveConnection(plan, ref(src, "out"), ref(node.id, "in"), "key");
      else if (port === null) clearIncoming(plan, ref(node.id, "in"), "key");
      else {
        // Same rule as the input-source loop: an unmappable port leaves the plan's own
        // wire in place, so the node has NOT been fully read and the provenance has to
        // carry that.
        failed.add(node.id);
        errors.push(`${node.label} key: unknown source port ${port}`);
      }
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Bus master ON/OFF: STEREO master (582), MIX buses (675, L/R-linked — the L
  // instance is read) and the FX channels (338, per FX).
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "bus") continue;
    if (!want(node.id)) continue;
    const bm = busMasterOn(node.id);
    if (!bm) continue;
    attempted.add(node.id);
    try {
      // Through the control package, at the first instance.
      const read = (id: BusSettingId, paramId: number, y: number): Promise<number> =>
        readRawFrom(source, busSetting(model, node.id, id), paramId, y);
      const on = vdToBool(await read("bus.on", bm.param, bm.instances[0]!));
      // BUS Type (VARI/FIXED) is a MIX-only attribute (587, L instance read).
      // MIX buses are identified by the same map the emit side uses, so the two
      // directions cannot drift (mirror of the BUS_TYPE loop in translate.ts).
      const mix = MIX_FADER_INSTANCES[node.id];
      const busType = mix ? await read("bus.type", PARAMS.BUS_TYPE.id, mix[0]) : undefined;
      // Pan Link (589, MIX only, L instance) — sends' pan follows the source PAN.
      const panLink = mix ? vdToBool(await read("bus.pan-link", PARAMS.PAN_LINK.id, mix[0])) : undefined;
      const wasLinked = plan.nodeParams[node.id]?.panLink === true;
      plan.nodeParams[node.id] = {
        ...plan.nodeParams[node.id],
        on,
        ...(busType !== undefined ? { busType } : {}),
        ...(panLink !== undefined ? { panLink } : {}),
      };
      // Pan Link read on or off where the plan held the other (the unit turns it off without a
      // notify when BUS Type goes to FIXED): the send pans this pass did not read take their
      // sources' pans, where the unit sets them on the one edge and leaves them on the other.
      if (panLink !== undefined && panLink !== wasLinked) sendPansToSources(plan, node.id, sendsRead);
      applied++;
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Monitor bus levels: bus.mon1 → y0, bus.mon2 → y1.
  for (const [id, y] of [
    ["bus.mon1", 0],
    ["bus.mon2", 1],
  ] as const) {
    if (!want(id)) continue;
    attempted.add(id);
    try {
      // Every value through the control package — ON and level as the sends' family's bus controls,
      // CUE interrupt, MONO and the PHONES level as the outputs' (`outputSource`); a value it refuses
      // leaves the whole monitor unread.
      const on = vdToBool(await readRawFrom(source, busSetting(model, id, "bus.on"), PARAMS.MONITOR_ON.id, y));
      const level = vdToLevel(
        await readRawFrom(source, busSetting(model, id, "bus.fader"), PARAMS.MONITOR_LEVEL.id, y),
      );
      const { vdGet: outGet } = readers(outputSource(source, model, id));
      const cueInterrupt = vdToBool(await outGet(PARAMS.MONITOR_CUE_INTERRUPT.id, 0, y));
      const mono = vdToBool(await outGet(PARAMS.MONITOR_MONO.id, 0, y));
      const phonesLevel = vdToPhonesLevel(await outGet(PARAMS.PHONES_LEVEL.id, 0, y));
      plan.nodeParams[id] = { ...plan.nodeParams[id], on, level, cueInterrupt, mono, phonesLevel };
      applied++;
    } catch (e) {
      failed.add(id);
      errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Oscillator generator (bus.osc): on / level / mode / frequency / burst width /
  // burst interval, through the control package: a value it refuses leaves the oscillator unread.
  if (want("bus.osc")) {
    attempted.add("bus.osc");
    try {
      const read = (name: ParamName): Promise<number> =>
        readRawFrom(source, oscillatorSettingAt(model, "bus.osc", PARAMS[name].id, 0)!, PARAMS[name].id, 0);
      const osc = {
        on: vdToBool(await read("OSC_ON")),
        level: vdToCentiDb(await read("OSC_LEVEL")),
        mode: await read("OSC_MODE"),
        freq: vdToEqFreq(await read("OSC_FREQ")),
        width: vdToBurstWidth(await read("OSC_BURST_WIDTH")),
        interval: await read("OSC_BURST_INTERVAL"),
      };
      plan.nodeParams["bus.osc"] = { ...plan.nodeParams["bus.osc"], osc };
      applied++;
    } catch (e) {
      failed.add("bus.osc");
      errors.push(`OSC: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // STREAMING DELAY (bus.stream): on / time / frame rate, through the control package.
  if (want("bus.stream")) {
    attempted.add("bus.stream");
    try {
      const { vdGet: outGet } = readers(outputSource(source, model, "bus.stream"));
      const delay = {
        on: vdToBool(await outGet(PARAMS.STREAM_DELAY_ON.id, 0, 0)),
        time: vdToDelayTime(await outGet(PARAMS.STREAM_DELAY_TIME.id, 0, 0)),
        frameRate: await outGet(PARAMS.STREAM_DELAY_FRAME_RATE.id, 0, 0),
      };
      plan.nodeParams["bus.stream"] = { ...plan.nodeParams["bus.stream"], delay };
      applied++;
    } catch (e) {
      failed.add("bus.stream");
      errors.push(`STREAMING DELAY: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Sample rate (global, raw Hz) onto the plan-level scalar. Not a node setting,
  // so it stays out of the body-read provenance (attempted/failed). 766 is the
  // control; 843 mirrors it. A read failure leaves the plan's rate untouched.
  // Global (no owner node), so it runs on a full read only — a scoped read never
  // touches it (a sample-rate change escalates to a full read in follow.ts).
  if (only === undefined) {
    try {
      // Through the transition, not by assignment: a scoped read that brings the rate back
      // without reaching the recorder node would otherwise leave the plan holding a count
      // the rate cannot carry. Where 839 IS read (below) the unit's own value lands after
      // this and wins, and the two agree — the unit applies the same ceiling. Read through the
      // control package: a rate outside the unit's set fails the read, and the plan's rate stays.
      setPlanSampleRate(
        plan,
        await readRawFrom(source, deviceSetting(model.id, "device.sample-rate"), PARAMS.SAMPLE_RATE.id, 0),
      );
      deviceSampleRate = plan.sampleRate;
      applied++;
    } catch (e) {
      errors.push(`sample rate: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // OSC → bus assign: read each bus's L/R channel toggles and reflect the wire
  // (present with oscL/oscR when on, removed when both off), through the control package.
  for (const busId of OSC_ASSIGN_BUSES) {
    if (!want(busId)) continue;
    const a = oscAssign(busId);
    if (!a) continue;
    try {
      const param = PARAMS[a.name].id;
      const read = (y: number): Promise<number> =>
        readRawFrom(source, oscillatorSettingAt(model, busId, param, y)!, param, y);
      const l = vdToBool(await read(a.l));
      const r = a.r !== null ? vdToBool(await read(a.r)) : l;
      const from = ref("bus.osc", "out");
      const to = ref(busId, "in");
      removeConnection(plan, from, to);
      if (l || r) plan.connections.push({ from, to, kind: "sendSwitch", params: { oscL: l, oscR: r } });
      applied++;
    } catch (e) {
      errors.push(`OSC→${busId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Input source select: decode the channel's source port to its input node and
  // reflect inputNode → channel as a source wire (NONE clears it). MONO CH1-4 read
  // param 22 at the physical slot; stereo channels read param 209 (L) at the stereo
  // pair index — param 22 only covers the mono slots.
  const srcStereoIdx = stereoIndexMap(model);
  for (const node of model.nodes) {
    signal?.throwIfAborted();
    if (node.kind !== "channel") continue;
    if (!want(node.id)) continue;
    let srcParam: number, srcY: number;
    if (isStereoChannel(node.id)) {
      const si = srcStereoIdx.get(node.id);
      if (si === undefined) continue;
      srcParam = PARAMS.STEREO_INPUT_SOURCE_L.id;
      srcY = si;
    } else {
      const slots = channelInputSlots(model, node.id);
      if (!slots) continue;
      srcParam = PARAMS.INPUT_SOURCE.id;
      srcY = slots[0];
    }
    try {
      const port = vdToPortRef(await vdGet(srcParam, 0, srcY));
      const src = port === null ? null : inputNodeForPort(port);
      if (src) {
        setExclusiveConnection(plan, ref(src, "out"), ref(node.id, "in"), "source");
        applied++;
      } else if (port === null) {
        clearIncoming(plan, ref(node.id, "in"), "source");
        applied++;
      } else {
        // Unknown port: leave the existing wire untouched rather than clearing it —
        // and say so in the provenance, not only in `errors`. The wire the operator
        // ends up looking at is the plan's own, unconfirmed, and the report's "nodes
        // left at plan default" section is where that is stated. The routing-selector
        // and record-slot loops below already flag theirs, with a comment saying the
        // flag exists so a converge is not built on it; this loop kept the older
        // errors-only shape and claimed the channel had been read in full.
        failed.add(node.id);
        errors.push(`${node.label}: unknown source port ${port}`);
      }
    } catch (e) {
      failed.add(node.id);
      errors.push(`${node.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Streaming / USB-out / monitor / analog-patch selects (same ROUTING_SELECTORS
  // table that drives emit): decode BOTH halves and reflect the wires they stand for
  // (`wiresFromHalves`): the ordinary wire where they name one source's L and R in order,
  // the two wires of a mono pair into a USB output where L names its primary and R its
  // partner, and wires carrying `lanes` for every other pair of halves — a swap, two
  // sources, one half clear. NONE on both clears it. Skips selectors whose destination
  // node is absent on this model (e.g. out.line without a line output).
  //
  // Both halves, because the unit stores them apart and holds any combination a write
  // over the control link gives it. Its own list offers a mono PAIR (`CH 1/2`) at a USB
  // output beside the single mono channels, written as two different slots — L = the
  // first channel's, R = the second's — while a single mono channel is the same slot
  // twice. The L half alone reads a pair as its first channel, and the next absolute
  // write then sends that channel twice, moving the unit off the selection the operator
  // made on it.
  for (const [to, kind, pl, pr, yl, yr] of ROUTING_SELECTORS) {
    if (!model.nodes.some((n) => n.id === to)) continue;
    if (!want(to)) continue;
    if (skipSceneExternal && isSceneExternalConnection({ from: "", to: ref(to, "in"), kind })) continue;
    attempted.add(to);
    // A receiver the unit never leaves without a source offers exactly the sources its rules
    // name, and NONE is not one of them.
    const required = requiresSource(model, ref(to, "in"));
    // Every way this selector's read fails: said in `errors`, the receiver flagged unread, and
    // a required receiver named in `sourceUnread` too, since its node carries other reads.
    const refuse = (message: string): void => {
      errors.push(message);
      failed.add(to);
      if (required) sourceUnread.push(to);
    };
    try {
      const portL = vdToPortRef(await vdGet(PARAMS[pl].id, 0, yl));
      const portR = vdToPortRef(await vdGet(PARAMS[pr].id, 0, yr));
      const read = wiresFromHalves(model, to, kind, portL, portR);
      // A source that receiver's list does not offer is not one to take into the plan, nor to
      // write back: the plan's own wire stays, flagged as a value this read did not get.
      const outside = required
        ? read.wires?.find((w) => ruleKind(model, w.from, ref(to, "in")) === undefined)
        : undefined;
      if (portL === null && portR === null) {
        // Taken as the unit holds it — no wire — and named in `unsourced`, since NONE on such a
        // receiver is a state its own list does not offer. The caller decides what the plan
        // then holds; this read's own view stays the unit's.
        clearIncoming(plan, ref(to, "in"), kind);
        if (required) unsourced.push(to);
        applied++;
      } else if (!read.wires) {
        // A port no node owns, so the device's real routing stays unknown. The plan's own
        // wire is kept rather than replaced by a guess, which makes it a value we did not
        // read: flagged like any other failed read, so the node carries its unread badge and
        // a converge is not built on it.
        refuse(`${to}: unknown source port ${read.undecoded}`);
      } else if (outside) {
        const node = parseRef(outside.from).nodeId;
        refuse(`${to}: source port ${read.ports.get(node)} names ${node}, which is not in its source list`);
      } else {
        clearIncoming(plan, ref(to, "in"), kind);
        plan.connections.push(...read.wires);
        applied++;
      }
    } catch (e) {
      refuse(`${to}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // microSD Rec per-track source assign: decode BOTH tracks of each track-pair slot
  // (param 736, one port per track) and reflect the record wires they stand for, as
  // the selects above do (`wiresFromHalves`): the ordinary wire where the two tracks are
  // one source's L and R in order, wires carrying `lanes` for any other pair of tracks.
  // NONE on both clears it. Both tracks, because the unit stores a source per track and
  // holds the two tracks of one pair on two different sources — a write to one track
  // does not move the other. Empty on models without a recorder. A record assign is
  // scene-external, so the scene scope skips it for the reason the parameter's own
  // comment gives.
  for (const slot of recordSlots(model)) {
    signal?.throwIfAborted();
    if (!want(slot.id)) continue;
    if (skipSceneExternal) continue;
    attempted.add(slot.id);
    try {
      const portL = vdToPortRef(await vdGet(PARAMS.SD_REC_SOURCE.id, 0, slot.trackL));
      const portR = vdToPortRef(await vdGet(PARAMS.SD_REC_SOURCE.id, 0, slot.trackR));
      const read = wiresFromHalves(model, slot.id, "record", portL, portR);
      if (read.wires) {
        clearIncoming(plan, ref(slot.id, "in"), "record");
        plan.connections.push(...read.wires);
        applied++;
      } else {
        // Undecodable source, same as the routing loop above: the plan's wire is
        // kept but it is not what was read, so the slot counts as unread.
        errors.push(`${slot.id}: unknown record source port ${read.undecoded}`);
        failed.add(slot.id);
      }
    } catch (e) {
      errors.push(`${slot.id}: ${e instanceof Error ? e.message : String(e)}`);
      failed.add(slot.id);
    }
  }
  // microSD Rec Track Count (839, never emitted): tracks = raw × 2, onto the SD Rec
  // header. Kept out of body provenance like sample rate, but NOT full-read-only like
  // it: 839 lands on a node the model has (`out.sdrec`), so a scoped read can repair
  // it, and `want` keeps the full-read behaviour identical. Sample rate stays on
  // `only === undefined` because `plan.sampleRate` is a plan-level scalar owned by no
  // node — a resemblance between the two, not a shared reason.
  //
  // This gate is what makes the address followable at all. Nothing writes 839, so it is
  // registered for notifies by hand (live.ts) and indexed to `out.sdrec`; were it read
  // here on a full read only, that index entry would send every front-panel Track Count
  // change into a scoped read that never touches the address — the follow would run, the
  // read would succeed, and the value would not change.
  // Outside a scene, so the Scene only scope reads none of it and keeps the plan's.
  if (want("out.sdrec") && !skipSceneExternal && model.nodes.some((n) => n.id === "out.sdrec")) {
    attempted.add("out.sdrec");
    try {
      // Stored AS REPORTED. Clamping it to the plan's rate looked like a way to keep the
      // pair consistent and is a way to invent a reading: with the rate read failing and
      // this one succeeding, a unit holding 16 was written into the plan as 2 and counted
      // as applied, so the plan claimed a device value the device never gave. What the
      // ceiling governs is what the PLAN may author (setPlanSampleRate); what a read owes
      // is the unit's own answer. Read through the control package, which refuses a raw
      // outside the unit's counts: the SD Rec header is then a node the read could not take.
      const raw = await readRawFrom(
        source,
        recorderSetting(model, "recorder.track-count"),
        PARAMS.SD_REC_TRACK_COUNT.id,
        0,
      );
      plan.nodeParams["out.sdrec"] = { ...plan.nodeParams["out.sdrec"], sdRecTrackCount: raw * 2 };
      applied++;
    } catch (e) {
      failed.add("out.sdrec");
      errors.push(`SD Rec track count: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // A node is unread when a body group or an exclusive selector tried it and at
  // least one read failed; nodes never attempted (physical inputs) and fully-read
  // nodes stay out.
  const unreadNodes = new Set<string>();
  for (const id of attempted) if (failed.has(id)) unreadNodes.add(id);
  return {
    applied,
    errors,
    unreadNodes,
    deviceSampleRate,
    ...(unsourced.length ? { unsourced } : {}),
    ...(sourceUnread.length ? { sourceUnread } : {}),
    ...(refusedColors.length ? { refusedColors } : {}),
    ...(heldNames.size ? { heldNames, heldNameTicks } : {}),
  };
}

/**
 * Scoped device readback: re-read only the groups owned by `nodeIds` and apply
 * them to the plan. The decode path is shared verbatim with applyDeviceState (it
 * is the same function, gated by the owner-id set), so a scoped read can never
 * drift from a full one. Used by device-follow to reconcile just the node(s) a
 * settled device-side change touched, instead of re-reading the whole device.
 * `nodeIds` are the VdCommand.node owners resolved from the changed addresses.
 */
export async function applyNodeState(
  model: DeviceModel,
  plan: Plan,
  nodeIds: ReadonlySet<string>,
  signal?: AbortSignal,
  /** See applyDeviceState — writes the caller made immediately before this read. Both
   *  of this function's callers have them: the live-sync refetch's own, and device
   *  follow's scoped reconcile carrying whatever the session wrote recently. */
  pending?: PendingWrites,
  /** See applyDeviceState. The refetch passes it; the reconcile does not. */
  skipNames = false,
): Promise<ReadbackResult> {
  return applyDeviceState(model, plan, signal, nodeIds, pending, skipNames);
}

/** What a merged device read produced. */
export interface MergedRead extends ReadbackResult {
  /** The private copy the read ran against: the plan as it stood when the read was
   *  issued, carrying the read's own values and nothing the operator did meanwhile.
   *  This is what the device holds as far as this read established it, so it — not the
   *  plan on screen — is the baseline a live-sync snapshot must measure from. */
  deviceView: Plan;
  /** The keys this read authored: `diffPlans(before, deviceView)`, the patch that went
   *  onto the plan before the operator's own edits went over it. The history baseline
   *  absorbs exactly this (`ui/history.ts` `absorb`), which is what lets a gesture that
   *  straddled the read still commit as one entry. Detached from both plans — diffPlans
   *  clones into its slots and applyPatch clones on the way out. */
  devicePatch: PlanPatch;
  /** The keys a `hold` kept the plan's own value for, in `dropAuthored`'s label
   *  spelling. Separate from `unplaced` because the two mean opposite things: an
   *  unplaced key had nowhere to land, while a held one landed nowhere ON PURPOSE and
   *  still differs from `deviceView` — which is what the next outgoing diff writes back.
   *  Empty for every read that passes no hold. */
  held: string[];
  /** Everything the device patch did not write: an entry with nowhere to land (a wire
   *  removed while the read was in flight), and every key the operator moved meanwhile,
   *  which the merge deliberately leaves standing. Skipped rather than forced.
   *
   *  WHICH callers report it, and which do not, is a decision rather than an oversight.
   *  The Fetch flow does, through `formatReadbackReport`'s own section — that read is a
   *  deliberate whole-device pull and a key it declined to write is worth a line. The
   *  four live-sync callers do NOT: during a follow read this list is non-empty exactly
   *  when the operator was editing while it ran, which is the merge working, and
   *  surfacing it per reconcile would be a notification per gesture. They keep the
   *  `console.warn`, which is a development aid and reaches nobody in a packaged build
   *  (no `devtools` feature) — so for those paths this really is silent, on purpose. */
  unplaced: string[];
  /** The +48V / HI-Z ONs this read refused (`readRefusedSwitches`): an ON of one switch made
   *  while the read was in flight, on a channel where the read found the other one on and the
   *  plan had not yet heard it — and, for a read in a live session, an ON made before it that
   *  the unit never received (`unsentRefusedSwitches`). The plan holds the unit's OFF for each.
   *  Empty for a read that refused nothing. */
  refusedOn: Array<{ nodeId: string; key: string }>;
  /** The patch that took them back, from the operator's values to the unit's: each refused
   *  switch, and the keys the same edit carried with it (`carriedByOn`). Kept apart from
   *  `devicePatch` because the history treats the two oppositely — the read's own keys go
   *  into the baseline, while these take the refused edit out of the entries
   *  (`PlanHistory.retract`). */
  refused: PlanPatch;
  /** How many keys an edit funnel authored while the read was in flight — `witness`'s own
   *  answer, asked before the merge wrote anything so that the merge's writes are not
   *  counted as the app's. Zero for a read that carries no witness.
   *
   *  It is the count of edits the read CONTESTED, whether it lost them (`unplaced`), held
   *  them (`held`) or found them holding what the unit already had. A caller with nothing
   *  else to flush those values through reads it: none of the three lists is the plan's
   *  disagreement with `deviceView`, and each is empty for edits of the third kind. */
  authored: number;
}

/**
 * The insert-FX keys a device-follow read must keep the plan's own value for.
 *
 * Crossing a selected effect's sample-rate ceiling makes the unit clear the selector,
 * the pointer and the bypass, and coming back to a supported rate restores none of them.
 * The unit announces none of that — the rate is the only address it reports — so the
 * first thing that sees the cleared values is the full read the rate notify escalated to.
 * Adopting them ends the effect: the plan would agree with the unit, and nothing would be
 * left to put back.
 *
 * The rate decides which clearing this is. A No Effect the unit's CURRENT rate can run is
 * the operator's own, made on the unit, and is adopted like any other device-side edit.
 * That rate is the one the read established (`ReadbackResult.deviceSampleRate`) and never
 * the plan's own: under the "Scene only" device scope the plan keeps its rate across a
 * read, so the plan's copy can name a rate the unit left long ago.
 *
 * A node whose read failed keeps its plan value in `deviceView` and so reads as still
 * selected, which takes it out of scope here: there is nothing to hold against.
 *
 * The rate is not the only thing that clears an insert effect. A Signal Type transition
 * clears the selector and the ON on BOTH members of a pair, in either direction, and
 * `applyPairTransition` follows that rather than resisting it — a selection left standing
 * would make the next converge re-select an effect the unit has just dropped. So a pair
 * whose Signal Type moved in this same read is out of scope here whatever the rate says:
 * that clearing has an owner already.
 */
export function insertFxHoldKeys(model: DeviceModel, ctx: HoldContext): Set<string> {
  const held = new Set<string>();
  // Every rate this read has evidence of: the one it established, and the ones the unit
  // announced. A read that has NEITHER decides nothing — the plan's own rate is not
  // evidence, and deciding from it would let a stale number overwrite an operator who
  // cleared the effect on the unit by hand.
  //
  // A scoped read has no rate of its own (the address has no owner node) and is not
  // therefore blind: it reads a node's insert FX like any other body value, so one
  // already running when the unit clears an effect is the FIRST to see the cleared
  // selector — before the full read the rate notify escalates to. Without the announced
  // rate to decide from, that scoped read adopts the clearing, and the full read behind
  // it then has nothing left to hold.
  const rates = [...(ctx.deviceSampleRate === undefined ? [] : [ctx.deviceSampleRate]), ...(ctx.ratesSeen ?? [])];
  if (!rates.length) return held;
  for (const node of model.nodes) {
    const ifx = insertFxControl(model, node.id);
    if (!ifx) continue;
    const was = ctx.before.nodeParams[node.id];
    if (!insertFxSelected(was) || insertFxSelected(ctx.deviceView.nodeParams[node.id])) continue;
    // The unit said so itself, on this route's own addresses. Ahead of the read-value
    // comparison below, which is the same question asked of two values that may have
    // been read on either side of the change.
    if (ctx.announced?.has(node.id)) continue;
    const primary = pairPrimary(model, node.id);
    if (
      primary !== null &&
      ctx.before.nodeParams[primary]?.stereoLink !== ctx.deviceView.nodeParams[primary]?.stereoLink
    )
      continue;
    // The operator re-selected this route's effect while the read was in flight: the
    // selector is already the merge's to leave standing, and holding the other two keys
    // beside it would put the OLD effect's bypass and engine values under the new
    // selection. The keys move together or not at all.
    if (ctx.authored.has(nodeParamContestKey(node.id, "insertFx"))) continue;
    const option = ifx.options.find((o) => o.value === was?.insertFx);
    // A selector this model's control does not offer — a plan carried across models.
    // Adopted rather than held: translate will not emit it either, so holding it would
    // keep a value in the plan that has no way of ever reaching the unit.
    if (!option) continue;
    // Unavailable at the read's rate, or at any the unit announced on the way here.
    if (rates.every((rate) => insertFxAvailable(option, rate))) continue;
    for (const key of INSERT_FX_KEYS) held.add(nodeParamContestKey(node.id, key));
  }
  return held;
}

/**
 * The wires a device read must leave alone: every wire into a single-input receiver whose
 * incoming wires an edit funnel authored while the read was in flight.
 *
 * Such a receiver takes ONE choice — one wire, or the two channels of a MONO IN pair on a
 * USB output — while the rest of the merge arbitrates per WIRE. A replacing drop records
 * the removal of the wire it took the place of and the addition of its own, so the removal
 * is the operator's and leaves the patch with them, and the read's own addition into the
 * same receiver has nothing left to stop it. Both sources then stand in the plan: the emit
 * sends the first of them, which is the one nobody chose, and the document a save writes
 * is one the loader refuses (`singleInput`).
 *
 * The receiver is the unit of arbitration, so the read writes NOTHING about the wires into
 * one the operator chose for. An addition of the unit's own source and a removal of a wire
 * the operator drew are the two halves of one replacement, and a removal taken on its own
 * leaves a mono pair half drawn.
 *
 * What the read established stays in `deviceView`, which is what the next outgoing diff
 * measures from, so the operator's choice is what a session then writes to the unit.
 */
export function sourceChoiceHoldKeys(model: DeviceModel, ctx: HoldContext): Set<string> {
  const held = new Set<string>();
  // Which receivers take one choice is read off the MODEL's own rules rather than off the
  // wires either plan holds: the kind belongs to the route, and a receiver the operator
  // emptied carries no wire to read one from.
  const chosen = new Set<string>();
  const receivers = new Set<string>();
  for (const rule of model.rules) {
    if (!isSingleInput(rule.kind)) continue;
    receivers.add(rule.to);
    if (ctx.authored.has(connectionContestKey(rule.from, rule.to))) chosen.add(rule.to);
  }
  // A route only a lane takes (a MONO IN pair's second channel into a record track pair) has no rule of its
  // own, so a wire the operator drew or removed along one is found by the route's kind instead.
  for (const to of receivers) {
    if (chosen.has(to)) continue;
    for (const node of model.nodes) {
      const from = ref(node.id, "out");
      if (ctx.authored.has(connectionContestKey(from, to)) && laneWireKind(model, from, to) !== undefined) {
        chosen.add(to);
        break;
      }
    }
  }
  if (!chosen.size) return held;
  for (const conn of [...ctx.before.connections, ...ctx.deviceView.connections]) {
    if (chosen.has(conn.to)) held.add(connectionContestKey(conn.from, conn.to));
  }
  return held;
}

/** How many of a read's held keys each hold accounts for. `sourceChoiceHoldKeys` is the
 *  only one that names a wire, so a wire key is a source the operator chose while the read
 *  ran and every other key is an effect the unit's own rate cannot run
 *  (`insertFxHoldKeys`). The two are told apart because they are held for opposite reasons
 *  — one keeps the operator's gesture, the other undoes the unit's — and a reader told
 *  only a count cannot act on either. */
export function heldByHold(held: readonly string[]): { source: number; unrunnable: number } {
  let source = 0;
  for (const label of held) if (isConnectionLabel(label)) source += 1;
  return { source, unrunnable: held.length - source };
}

/** What a hold is decided from: the plan as the read found it, what the read wrote into
 *  its private copy, the rate the read established on the unit (absent when it read none),
 *  and the keys an edit funnel authored while it was in flight — which the merge has
 *  already taken out of the patch, and which a hold must therefore not put back. */
export interface HoldContext {
  before: Plan;
  deviceView: Plan;
  deviceSampleRate?: number;
  authored: ReadonlySet<string>;
  /** Nodes whose insert FX the UNIT announced a change to while the read was running.
   *  A read is not a snapshot — its addresses are answered hundreds of milliseconds
   *  apart — so a change landing inside it can be caught on one address and missed on
   *  another, and two values compared across that gap say nothing about what happened
   *  between them. The notify stream is what carries the order, and it separates the two
   *  clearings by hand: a Signal Type transition announces the insert-FX addresses it
   *  clears on both members, while the sample-rate excursion announces only the rate.
   *  A route named here is therefore one whose clearing has a cause of its own, and the
   *  hold — which exists for the announced-nothing case — leaves it alone. */
  announced?: ReadonlySet<string>;
  /** Every sample rate the UNIT announced since the previous read that established one
   *  finished — the session's own starting read included, so an announcement a session
   *  that has ended was told about is not in it — in notify order. The read's own rate is one moment out of a sweep that takes hundreds of
   *  milliseconds, and the excursion that clears an effect can be over before the rate
   *  address is even asked: 48 → 96 → 48 leaves the read holding 48, at which the effect
   *  runs, and the clearing then reads exactly like an operator's own No Effect. The
   *  notify that escalated to this read carries the rate that did it, which is why this
   *  is NOT sliced to the read's own window the way `announced` is — it reaches back to
   *  the coalescing window that produced the read. */
  ratesSeen?: readonly number[];
}

/** What one insert-FX route stores: the selector, the bypass intent and the engine
 *  values the selector applies to. Held together — a selector kept without its values
 *  would be re-applied against whatever defaults the device refilled the engine with. */
const INSERT_FX_KEYS = ["insertFx", "insertFxOn", "insertFxParams"] as const;

/**
 * Run a device read against a private copy of the plan and merge the result back, so
 * an edit made while the read was in flight is not overwritten by it.
 *
 * readPass assigns whole nodes, and a read spans hundreds of milliseconds (a node) to
 * tens of seconds (the whole device). Pointed at the live plan, every value the
 * operator moves inside that window is replaced by what the device held before the
 * gesture — silently, since the value is on screen and the plan then asserts a state
 * the unit does not hold. The copy turns the read's writes into a diff instead of an
 * assignment, and the diff is applied IN CONTEXT: a key the plan still holds the
 * pre-read value of takes device truth, and a key the operator moved meanwhile is left
 * standing. That settles the contest in one pass — measuring the operator's edits as a
 * second diff and re-applying them over the device patch reaches the same result the
 * long way round, and only after writing values it is about to overwrite.
 *
 * The value contest has one blind spot, and `witness` is what covers it: an edit that
 * goes A -> B -> A inside the read's window leaves the plan holding the read's own
 * `before` value, so it is indistinguishable from a key nobody touched — and a read that
 * sampled the device at B (both writes went out, the read caught the middle one) would
 * write B back in silence. The witness names the keys an edit funnel authored while the
 * read was in flight, and those are skipped whatever they now hold. A caller whose read
 * answers values it took earlier hands over a watch it opened then, and the read skips
 * what was authored since that instant instead.
 *
 * `current` is re-read after the await, and must resolve the caller's live plan rather
 * than a captured object — a read whose plan has been replaced (File > New, a model
 * switch) has nothing to merge into, since its node ids may not exist in the document
 * that replaced it and diffPlans across two models is empty by contract. It returns
 * null and writes nothing.
 *
 * A read that throws propagates with the live plan untouched: the copy is discarded,
 * so an aborted or link-lost read really is "nothing happened".
 *
 * `hold` names keys the plan keeps whatever the device said: a device-side change the app
 * is about to undo rather than adopt (insertFxHoldKeys), or a choice the operator made
 * that the device's own answer may not join rather than replace (sourceChoiceHoldKeys).
 * It is deliberately NOT a change to `deviceView`: the live snapshot re-bases from that,
 * so the device's own value has to stay in it — the difference between it and the plan is
 * what the next outgoing diff writes back, and a `deviceView` edited to agree with the
 * plan would leave the app holding an intent it had no way left to send.
 *
 * `accept` is asked once the read has returned, before anything is merged. A read it
 * refuses writes nothing into the plan, the same as a read that threw, and still returns
 * what it read — its errors and its private copy — with an empty patch: nothing unplaced
 * and nothing held.
 *
 * Every merge then asks the +48V / HI-Z rule of what it left (`readRefusedSwitches`), with
 * no caller to opt in: an ON of one switch made while the read was in flight, on a channel
 * where the read found the other one on, is taken back to the unit's OFF together with the
 * keys the same edit carried, and reported as `refusedOn` / `refused`. What the unit holds is
 * not touched — `deviceView` keeps it, and the plan now agrees with it on those keys, so the
 * next outgoing diff has nothing to send for them. `session` is what a live session knows
 * beyond what the read found: a switch it holds on is not refused — an ON its flush sent after
 * the read had sampled the address is on the unit — and an ON the plan held when the read was
 * issued and the unit never received, which the merge itself took back, is reported with the
 * rest.
 */
export async function readIntoPlan(
  current: () => Plan,
  read: (into: Plan) => Promise<ReadbackResult>,
  witness?: Pick<PlanWriteWitness, "watch">,
  hold?: (ctx: HoldContext) => ReadonlySet<string>,
  accept?: (result: ReadbackResult) => boolean,
  session?: SwitchSession,
): Promise<MergedRead | null> {
  const plan = current();
  const before = clonePlanState(plan);
  const target = clonePlanState(plan);
  const watch = witness?.watch();
  try {
    const result = await read(target);
    if (current() !== plan) return null;
    // Taken before anything is written, so the merge's own writes are not read back as
    // the app's authorship by a read still in flight beside this one.
    const authored = watch?.authored();
    if (accept && !accept(result))
      return {
        ...result,
        deviceView: target,
        devicePatch: [],
        unplaced: [],
        held: [],
        refusedOn: [],
        refused: [],
        authored: authored?.size ?? 0,
      };
    // The patch is filtered rather than the apply, so what this read is allowed to
    // author is one list: the history baseline absorbs the same devicePatch, and a key
    // absorbed but not applied would put a value the app never wrote into the next
    // undo entry.
    const { patch: contested, dropped } = dropAuthored(diffPlans(before, target), authored ?? new Set());
    // Held keys go through the same filter and stay a SEPARATE list. Folding them into
    // `dropped` would put a deliberate repair into the list whose whole meaning is
    // "this had nowhere to land", which one caller prints and another warns on.
    const holdKeys =
      hold?.({
        before,
        deviceView: target,
        deviceSampleRate: result.deviceSampleRate,
        authored: authored ?? new Set(),
      }) ?? new Set<string>();
    const { patch: devicePatch, dropped: held } = dropAuthored(contested, holdKeys);
    const unplaced = [...applyPatchInContext(plan, devicePatch), ...dropped];
    // The +48V / HI-Z rule, asked where the read lands: an ON the operator made while it was
    // in flight stood in the merge above like any other edit, and on a channel where the unit
    // holds the other switch on it is refused as a plan that knew would have refused it. In a
    // live session, an ON made before the read that the unit never received, which the merge
    // above has already replaced with the read's OFF, is refused with it.
    const kept = readRefusedSwitches(target, plan, session && ((nodeId, key) => session.holdsOn(nodeId, key)));
    const taken = session ? unsentRefusedSwitches(before, target, plan, session, authored ?? new Set()) : [];
    const refusedOn = [...kept, ...taken];
    const refused = [
      ...(kept.length ? takeBackRefused(plan, target, kept, watch?.edits()) : []),
      ...(taken.length ? takenByMerge(devicePatch, taken) : []),
    ];
    // A key taken back holds the unit's value now, so it is no longer one the merge left alone.
    const placed = new Set(patchLabels(refused));
    return {
      ...result,
      deviceView: target,
      devicePatch,
      unplaced: unplaced.filter((label) => !placed.has(label)),
      held,
      refusedOn,
      refused,
      authored: authored?.size ?? 0,
    };
  } finally {
    watch?.close();
  }
}

/**
 * Write the unit's value over each refused switch in `plan`, and over the keys the same edit
 * carried with it, and return the patch that did it (from the plan's values to the unit's).
 *
 * The edit is the one the witness saw write the switch last: a carried key (`carriedByOn`)
 * goes back with it only when that same sample wrote it too, so a key the operator moved
 * again in a later edit is theirs and stays. With no witness nothing is carried.
 */
function takeBackRefused(
  plan: Plan,
  unit: Plan,
  refusedOn: ReadonlyArray<{ nodeId: string; key: string }>,
  edits: ReadonlyMap<string, number> | undefined,
): PlanPatch {
  const names = new Set<string>();
  for (const { nodeId, key } of refusedOn) {
    const name = nodeParamContestKey(nodeId, key);
    names.add(name);
    const at = edits?.get(name);
    if (at === undefined) continue;
    for (const carried of carriedByOn(key)) {
      const other = nodeParamContestKey(nodeId, carried);
      if (edits?.get(other) === at) names.add(other);
    }
  }
  const back = diffPlans(plan, unit);
  const { patch } = dropAuthored(back, new Set(patchContestNames(back).filter((n) => !names.has(n))));
  applyPatch(plan, patch);
  return patch;
}

/** The part of a read's own patch that took each switch in `taken` back, and the keys an ON of
 *  it carries (`carriedByOn`) where the patch moved them too — the refused ON's edit, as the
 *  history has to take it out. */
function takenByMerge(devicePatch: PlanPatch, taken: ReadonlyArray<{ nodeId: string; key: string }>): PlanPatch {
  const names = new Set<string>();
  for (const { nodeId, key } of taken) {
    names.add(nodeParamContestKey(nodeId, key));
    for (const carried of carriedByOn(key)) names.add(nodeParamContestKey(nodeId, carried));
  }
  return dropAuthored(devicePatch, new Set(patchContestNames(devicePatch).filter((n) => !names.has(n)))).patch;
}

/**
 * Apply a single device-side parameter change straight into the plan, with no
 * read-back. Only the node-local scalar params flagged follow: "direct" in the
 * catalog are handled here (fixed placement, no mode coupling, no dependent
 * reset); their incoming raw value is decoded and written to the owner node's
 * plan slot. Returns true when applied; false for any param not in the direct
 * set, so the caller falls back to a scoped readback. `node` is the address's
 * owner (VdCommand.node), `name` its catalog ParamName, `y` the address's instance.
 */
export function applyDirect(plan: Plan, node: string, name: ParamName, raw: number, y = 0): boolean {
  const setNp = (patch: Partial<NodeParams>): void => {
    plan.nodeParams[node] = { ...plan.nodeParams[node], ...patch };
  };
  // Level / pan / on land on the node's fixed main path into STEREO (a send
  // connection): CH/FX channels carry level + pan, a MIX bus carries the TO ST on.
  const setMain = (patch: { level?: number; pan?: number; on?: boolean }): void => {
    const conn = mainSendConn(plan, node);
    if (conn) conn.params = { ...conn.params, ...patch };
  };
  // A mixer channel's basic controls are decoded as the control package reads them; a raw it
  // refuses is left to the node's read, as the input stage's is.
  const channel = channelOf(node);
  const channelValue = (id: ChannelSettingId): PackageValue | undefined =>
    decodeSetting({ model: plan.modelId, id, target: { channel: channel! } }, raw);
  // A bus's value, by the package's codec: undefined for a raw it reads as an invalid response, and
  // for a node it addresses no bus for, either of which leaves the value to the node's read.
  const busValue = (id: BusSettingId): PackageValue | undefined =>
    packageBus(node) ? decodeSetting(busSetting({ id: plan.modelId }, node, id), raw) : undefined;
  const level = (fader: PackageValue): number => (fader === "-inf" ? LEVEL_OFF_DB : Number(fader));
  switch (name) {
    case "CH_FADER": {
      if (channel === undefined) return false;
      const fader = channelValue("channel.fader");
      if (fader === undefined) return false;
      setMain({ level: fader === "-inf" ? LEVEL_OFF_DB : Number(fader) });
      return true;
    }
    case "CH_PAN": {
      if (channel === undefined) return false;
      const pan = channelValue("channel.pan");
      if (pan === undefined) return false;
      setMain({ pan: Number(pan) });
      alignLinkedSendPans(plan, new Set([node]));
      return true;
    }
    case "FX_CHANNEL_FADER": {
      const fader = busValue("bus.fader");
      if (fader === undefined) return false;
      setMain({ level: level(fader) });
      return true;
    }
    case "FX_CHANNEL_BAL": {
      const bal = busValue("bus.balance");
      if (bal === undefined) return false;
      // A linked MIX's send pans from this source move with it on the unit, unannounced.
      setMain({ pan: Number(bal) });
      alignLinkedSendPans(plan, new Set([node]));
      return true;
    }
    case "CH_ON": {
      if (channel === undefined) return false;
      const on = channelValue("channel.on");
      if (on === undefined) return false;
      setNp({ on: on === true });
      return true;
    }
    case "OUT_MASTER_ON":
    case "STEREO_MASTER_ON":
    case "FX_CHANNEL_ON":
    case "MONITOR_ON": {
      const on = busValue("bus.on");
      if (on === undefined) return false;
      setNp({ on: on === true });
      return true;
    }
    case "HA_GAIN": {
      // A jack's A.Gain, on the MIC/LINE node that owns the address: the instance names the jack.
      const base = MIC_LINE_JACK_BASE[node];
      if (base === undefined || (y !== base && y !== base + 1)) return false;
      // Decoded as the control package reads the address; a raw it refuses is left to the
      // node's read.
      const gain = decodeInput("input.gain", raw);
      if (gain === undefined) return false;
      setNp({ [jackKey("gain", y === base ? "L" : "R")]: gain });
      return true;
    }
    case "OUT_FADER":
    case "STEREO_MASTER_FADER":
    case "MONITOR_LEVEL": {
      const fader = busValue("bus.fader");
      if (fader === undefined) return false;
      setNp({ level: level(fader) });
      return true;
    }
    case "OUT_MASTER_BAL":
    case "STEREO_MASTER_BAL": {
      const bal = busValue("bus.balance");
      if (bal === undefined) return false;
      setNp({ pan: Number(bal) });
      return true;
    }
    case "PAN_LINK": {
      // Turned on on the unit, it sets the send pans to the sources' pans; turned off, it leaves
      // them there (sendPansToSources).
      const value = busValue("bus.pan-link");
      if (value === undefined) return false;
      const was = plan.nodeParams[node]?.panLink === true;
      const panLink = value === true;
      setNp({ panLink });
      if (was !== panLink) sendPansToSources(plan, node);
      return true;
    }
    case "STEREO_ASSIGN_ON": {
      // CH/FX → STEREO assign ON → that node's main-path connection's on.
      if (channel === undefined) {
        const assign = busValue("bus.stereo-assign");
        if (assign === undefined) return false;
        setMain({ on: assign === true });
        return true;
      }
      const assign = channelValue("channel.stereo-assign");
      if (assign === undefined) return false;
      setMain({ on: assign === true });
      return true;
    }
    case "TO_ST": {
      // MIX → STEREO "TO ST" switch → the MIX → STEREO connection's on
      const toSt = busValue("bus.stereo-assign");
      if (toSt === undefined) return false;
      setMain({ on: toSt === true });
      return true;
    }
    case "PHONES_LEVEL": {
      // By the package's codec, as the MONITOR's ON and level above.
      const setting = phonesLevelSetting({ id: plan.modelId }, node);
      const level = setting && decodeSetting(setting, raw);
      if (level === undefined) return false;
      setNp({ phonesLevel: Number(level) });
      return true;
    }
    case "OSC_ON":
    case "OSC_LEVEL": {
      // By the package's codec: a raw it refuses is left to the oscillator's read.
      const setting = oscillatorSettingAt({ id: plan.modelId }, node, PARAMS[name].id, 0);
      const value = setting && decodeSetting(setting, raw);
      if (value === undefined) return false;
      setNp({
        osc: {
          ...plan.nodeParams[node]?.osc,
          ...(name === "OSC_ON" ? { on: value === true } : { level: Number(value) }),
        },
      });
      return true;
    }
    default:
      return false;
  }
}

/**
 * The wires the two halves a selector holds stand for, or the port that stops the read from
 * placing them. Each half that is not NONE decodes to a node and a part of it (`laneAtPort`): a
 * mono channel is that channel, at a record track as anywhere. The halves become one wire per node
 * carrying the lanes it feeds, and those collapse to ordinary wires where they spell one source's L
 * and R in order, a mono channel on both halves of an output, or a MONO IN pair in order — two
 * wires at a USB output, the primary's one wire at a record track pair (`collapseLanes`). `ports`
 * names the first port each node was decoded from, for a refusal's message. Both halves NONE is no
 * wires.
 */
function wiresFromHalves(
  model: DeviceModel,
  to: string,
  kind: ConnectionKind,
  portL: number | null,
  portR: number | null,
): { wires: PlanConnection[]; ports: Map<string, number> } | { wires?: undefined; undecoded: number } {
  const lanes = new Map<string, Lanes>();
  const ports = new Map<string, number>();
  for (const [side, port] of [
    ["L", portL],
    ["R", portR],
  ] as const) {
    if (port === null) continue;
    const lane = laneAtPort(model, port);
    if (!lane) return { undecoded: port };
    lanes.set(lane.node, { ...lanes.get(lane.node), [side]: lane.side });
    if (!ports.has(lane.node)) ports.set(lane.node, port);
  }
  const into = ref(to, "in");
  const laned = [...lanes].map(([node, l]): PlanConnection => ({ from: ref(node, "out"), to: into, kind, lanes: l }));
  return { wires: collapseLanes(model, into, laned) ?? laned, ports };
}

// Read a 4-band PEQ's band values from the device (first instance; linked L/R
// stay in sync). A fixed-peaking mid band (type null) has no filter type to read.
async function readEqBands(source: ParamSource, ctrl: EqControl): Promise<EqBand[]> {
  const { vdGet } = readers(source);
  const inst = ctrl.instances[0];
  const eqBands: EqBand[] = [];
  for (const band of ctrl.bands) {
    const v: EqBand = {
      on: vdToBool(await vdGet(band.on, 0, inst)),
      q: vdToQ(await vdGet(band.q, 0, inst)),
      freq: vdToEqFreq(await vdGet(band.freq, 0, inst)),
      gain: vdToEqGain(await vdGet(band.gain, 0, inst)),
    };
    if (band.type !== null) v.type = await vdGet(band.type, 0, inst);
    eqBands[band.index] = v;
  }
  return eqBands;
}

// Read a bus's Flex12GEQ: the EQ Type and the link at the L instance, and each side in full.
// A side's limit the source keeps (a settings file written before System 1.5) stays as `held` has it.
async function readGeq(
  source: ParamSource,
  ctrl: GeqControl,
  held: GeqParams | undefined,
): Promise<Pick<NodeParams, "eqType" | "geq">> {
  const { vdGet } = readers(source);
  const [l] = ctrl.sides;
  const eqType = await vdGet(ctrl.type.param, 0, ctrl.typeAt[0]);
  const link = await vdGet(ctrl.link.param, 0, l);
  const sides: GeqSide[] = [];
  for (const [s, inst] of ctrl.sides.entries()) {
    const bands: GeqBand[] = [];
    for (let x = 0; x < GEQ_BAND_COUNT; x++) {
      const at = ctrl.band(x);
      bands.push({ gain: vdToCentiDb(await vdGet(at.param, at.x, inst)) });
    }
    const side: GeqSide = { on: vdToBool(await vdGet(ctrl.on.param, 0, inst)) };
    const limit = source.keeps?.(ctrl.limit.param, 0, inst)
      ? held?.sides?.[s]?.limit
      : await vdGet(ctrl.limit.param, 0, inst);
    if (limit !== undefined) side.limit = limit;
    side.bands = bands;
    sides.push(side);
  }
  return { eqType, geq: { link, sides } };
}

// Read an EQ 1-knob's ON / TYPE / LEVEL from the device (first instance; linked
// L/R stay in sync). Level is raw 0..100 %, type the shared preset enum.
async function readEqOneKnob(source: ParamSource, ctrl: EqOneKnobControl): Promise<EqOneKnobParams> {
  const { vdGet } = readers(source);
  const inst = ctrl.instances[0];
  return {
    on: vdToBool(await vdGet(ctrl.on, 0, inst)),
    type: await vdGet(ctrl.type, 0, inst),
    level: await vdGet(ctrl.level, 0, inst),
  };
}

// Read an EQ 1-knob's base curve while the knob is on (`ok`, just read): it is what the next Level
// computes from. While the knob is off it is nothing the unit uses, and the ON that brings it back
// into use replaces it, so the read gives none and the node holds none.
async function readEqOneKnobBase(
  source: ParamSource,
  ctrl: EqOneKnobControl,
  ok: EqOneKnobParams,
): Promise<EqOneKnobBase | undefined> {
  if (!ok.on) return undefined;
  const { vdGet } = readers(source);
  const base: EqOneKnobBase = {};
  for (const [i, name] of EQ_BAND_NAMES.entries()) {
    base[name] = vdToEqGain(await vdGet(ctrl.base[i], 0, ctrl.instances[0]));
  }
  return base;
}

// Decode a GATE/COMP detail value from the broker to plan units by its encoding.
function decodeDyn(encoding: ParamEncoding, raw: number): number {
  switch (encoding) {
    case "centiDb":
      return vdToCentiDb(raw);
    case "gateRange":
      return vdToGateRange(raw);
    case "attackTime":
      return vdToAttack(raw);
    case "holdTime":
      return vdToHold(raw);
    case "releaseTime":
      return vdToRelease(raw);
    case "ratio":
      return vdToRatio(raw);
    default:
      return raw;
  }
}

// Read a GATE/COMP detail section's slider values from the device (mono channel).
async function readDyn(source: ParamSource, fields: EmittedDynField[], y: number): Promise<Record<string, number>> {
  const { vdGet } = readers(source);
  const vals: Record<string, number> = {};
  for (const f of fields) {
    const spec = PARAMS[f.name];
    vals[f.key] = decodeDyn(spec.encoding, await vdGet(spec.id, 0, y));
  }
  return vals;
}

// Read one SSMCS EQ band's raw values (Low/High have no Q → q omitted).
async function readSsmcsBand(
  source: ParamSource,
  onId: number,
  qId: number | null,
  freqId: number,
  gainId: number,
  y: number,
): Promise<SsmcsBand> {
  const { vdGet } = readers(source);
  const b: SsmcsBand = {
    on: vdToBool(await vdGet(onId, 0, y)),
    freq: await vdGet(freqId, 0, y),
    gain: await vdGet(gainId, 0, y),
  };
  if (qId !== null) b.q = await vdGet(qId, 0, y);
  return b;
}

// Read an FX channel's EFFECT TYPE + parameter array (mirrors pushFxEffectCommands).
// The type picks the family, then each family slot is read raw. fxIndex 0 / 1.
async function readFxEffect(
  source: ParamSource,
  model: DeviceModel,
  fxIndex: number,
  slots: ParamSource = source,
): Promise<FxEffectParams & { type: number }> {
  const laidOut = readers(slots).vdGet;
  const arrId = FX_EFFECT_ARRAY_PARAM[fxIndex];
  // Through the control package, strictly: a type off this return's menu fails the read.
  const type = await readRawFrom(source, fxTypeSetting(model, fxIndex), FX_EFFECT_TYPE_PARAM[fxIndex], 0);
  const params: Record<string, number> = {};
  // The type's own descriptors are what the head lays out, so they come from `slots`; the
  // head itself stays on the caller's ordinary source. Slots 1 and 2 are not read: nothing
  // writes them, so a value carried back would be plan state no surface shows and no command
  // sends. A slot another one's value is read in (REV-X's Room Size, for Reverb Time) is read
  // first, and the value read in it carries it.
  const effect = fxEffectOf(fxIndex === 0 ? "fx-1" : "fx-2", type);
  const descs = fxParams(type);
  const contextSlots = new Set(
    descs.flatMap((desc) => {
      const at = effect === undefined ? undefined : fxParameterAt(effect, desc.slot);
      const slot = at === undefined ? undefined : fxContextSlot(effect!, at.parameter);
      return slot === undefined ? [] : [slot];
    }),
  );
  let context: number | undefined;
  await underHead(type, async () => {
    for (const desc of [
      ...descs.filter((d) => contextSlots.has(d.slot)),
      ...descs.filter((d) => !contextSlots.has(d.slot)),
    ]) {
      const setting = fxParameterSetting(model, fxIndex, type, desc.slot, context);
      params[desc.key] = setting
        ? await readRawFrom(slots, setting, arrId, desc.slot)
        : await laidOut(arrId, 0, desc.slot);
      // The unit's own, under an overlay that may have answered the plan's: the control package reads the
      // value it lays out (Reverb Time) in the unit's.
      if (contextSlots.has(desc.slot))
        context = slots.held && setting ? await readRawFrom(slots.held, setting, arrId, desc.slot) : params[desc.key];
    }
  });
  return { type, params };
}

/**
 * An FX channel's effect — the type and the selected type's parameter array — applied to the
 * plan. Shared by the full read and the silent-address park for the reason `readInsertFxInto`
 * is, and MERGED into what the node already holds for the same reason: the params map carries
 * one key per FAMILY, so a channel that has held several effects keeps each one's values and a
 * read answers for the family the type names. Replacing the map dropped the dormant families
 * with it, and selecting one of them back then sent the incoming type's factory values rather
 * than what the operator had set.
 *
 * Throws on a read failure so the caller keeps the provenance it already tracks.
 */
async function readFxEffectInto(
  source: ParamSource,
  model: DeviceModel,
  nodeId: string,
  fxIndex: number,
  keepHead = false,
  slots: ParamSource = source,
  keep?: ReadonlySet<string>,
): Promise<FamilyRead> {
  const read = await readFxEffect(source, model, fxIndex, slots);
  return {
    head: read.type,
    seen: JSON.stringify([read.type, read.params]),
    apply: (plan) => {
      const was = plan.nodeParams[nodeId];
      const type = keepHead ? (was?.fxEffect?.type ?? read.type) : read.type;
      const taken = keep
        ? Object.fromEntries(Object.entries(read.params ?? {}).filter(([k]) => !keep.has(k)))
        : read.params;
      plan.nodeParams[nodeId] = {
        ...was,
        fxEffect: { ...read, type, params: { ...was?.fxEffect?.params, ...taken } },
      };
    },
  };
}

/** A source's D.Gain, at the instance that answers for its linked L/R pair, for the silent-address
 *  park: read through `readSettingFrom` as the full read reads it, so the two decode the address
 *  alike — a second decode there could differ from the full read's and neither would be wrong
 *  on its own. */
async function readInputGain(
  source: ParamSource,
  model: DeviceModel,
  token: SourceToken,
  param: number,
  y: number,
): Promise<number> {
  const setting: PackageSetting = { model: model.id, id: "source.gain", target: { source: token } };
  return Number(await readSettingFrom(source, setting, param, 0, y));
}

/**
 * A node's insert FX — the selector, the bypass and the engine array — applied to the
 * plan. Shared by the full read and the silent-address park for the reason
 * `readInputGain` is: the engine array is the silent half, and the selector is what
 * says which family's slots those raws belong to.
 *
 * Throws on a read failure so the caller keeps the provenance it already tracks.
 */
async function readInsertFxInto(
  source: ParamSource,
  model: DeviceModel,
  nodeId: string,
  ifx: NonNullable<ReturnType<typeof insertFxControl>>,
  keepHead = false,
  engineSource: ParamSource = source,
): Promise<FamilyRead> {
  const laidOut = readers(engineSource).vdGet;
  // The selector, the bypass and each engine slot through the control package, strictly: a
  // raw the package reads as an invalid response fails the read, and so does an engine value
  // read while the unit's selector names another effect, or while another holder of the
  // engine holds another layout.
  const instance = ifx.instances[0]!;
  const selector = await readRawFrom(source, insertFxHeadSetting(model, nodeId, "type"), ifx.param, instance);
  const insertFx = normalizeInsertFx(selector);
  // The bypass is its own param, not an engine slot: which family the selector names does
  // not change what it means, so it stays on the caller's ordinary source.
  const insertFxOn = vdToBool(
    await underHead(selector, () =>
      readRawFrom(source, insertFxHeadSetting(model, nodeId, "on"), ifx.onParam, instance),
    ),
  );
  const fam = insertFxFamilyOf(insertFx);
  const read: Record<number, number> = {};
  if (fam) {
    const engine = insertFxEngine(fam, ifx.isOutput);
    // Every slot the app can write is one it has to be able to read, the slots the unit
    // is currently DRIVING included: the emit path skips those, and a refetch after a
    // write that set the unit computing is the only thing that brings its result back.
    await underHead(selector, async () => {
      for (const s of insertFxReadableSlots(fam)) {
        const setting = insertFxParameterSetting(model, nodeId, ifx.isOutput, selector, s.slot);
        read[s.slot] = setting
          ? await readRawFrom(engineSource, setting, engine, s.slot)
          : await laidOut(engine, 0, s.slot);
      }
    });
  }
  return {
    head: selector,
    seen: JSON.stringify([selector, insertFxOn, read]),
    apply: (plan) => {
      const was = plan.nodeParams[nodeId];
      // MERGED, not replaced: the map carries one namespace per family so a node that has
      // held several effects keeps each one's values, and a read answers for one of them.
      const insertFxParams = mergeReadInsertFxParams(
        was?.insertFxParams,
        was?.insertFx === undefined ? null : insertFxFamilyOf(was.insertFx),
        fam,
        read,
      );
      // A read files its values under the BARE slot, which is the namespace the selector's
      // own family owns. Keeping the plan's selector takes that namespace away from them —
      // they are the OUTGOING family's — so they are qualified under the family they came
      // off instead.
      plan.nodeParams[nodeId] = keepHead
        ? { ...was, insertFxParams: qualifyInsertFxParams(insertFxParams, fam) }
        : { ...was, insertFx, insertFxOn, insertFxParams };
    },
  };
}

/**
 * The one read of an SSMCS internal setting (`SsmcsInternalSetting` in translate.ts): its address
 * on the channel, once. A reading outside the setting's value set fails the read instead of
 * reaching the plan, which is the same answer the write gives that value. A `.urxf` import
 * reads it through this same call, from the file.
 */
async function readSsmcsInternal(
  source: ParamSource,
  model: DeviceModel,
  nodeId: string,
  setting: SsmcsInternalSetting,
): Promise<number> {
  const y = ssmcsInternalTarget(model, nodeId);
  if (y === null) throw new RangeError(`${setting.name}: ${nodeId} is not a MONO IN channel of the ${model.id}`);
  const v = await source.get(PARAMS[setting.name].id, 0, y);
  const refusal = ssmcsInternalReadRefusal(setting.name, v);
  if (refusal !== null) throw new RangeError(`${setting.name}: ${refusal}`);
  return v;
}

// Read the SSMCS morphing-strip raw values for a MONO IN channel (mirrors
// pushSsmcsCommands). Sweet Spot Data (string param 91) is read beside it, through the
// control package (`readPresetFrom`).
async function readSsmcs(source: ParamSource, model: DeviceModel, nodeId: string, y: number): Promise<SsmcsParams> {
  const { vdGet } = readers(source);
  const on = vdToBool(await vdGet(PARAMS.SSMCS_ON.id, 0, y));
  const compDrive = await vdGet(PARAMS.SSMCS_COMP_DRIVE.id, 0, y);
  const morphing = await vdGet(PARAMS.SSMCS_MORPHING.id, 0, y);
  const outGain = await vdGet(PARAMS.SSMCS_OUT_GAIN.id, 0, y);
  const comp: SsmcsCompParams = {
    attack: await vdGet(PARAMS.SSMCS_COMP_ATTACK.id, 0, y),
    release: await vdGet(PARAMS.SSMCS_COMP_RELEASE.id, 0, y),
    ratio: await vdGet(PARAMS.SSMCS_COMP_RATIO.id, 0, y),
    knee: await vdGet(PARAMS.SSMCS_COMP_KNEE.id, 0, y),
  };
  for (const setting of SSMCS_INTERNAL_SETTINGS)
    comp[setting.key] = await readSsmcsInternal(source, model, nodeId, setting);
  return {
    on,
    compDrive,
    morphing,
    outGain,
    comp,
    sc: {
      on: vdToBool(await vdGet(PARAMS.SSMCS_SC_ON.id, 0, y)),
      q: await vdGet(PARAMS.SSMCS_SC_Q.id, 0, y),
      freq: await vdGet(PARAMS.SSMCS_SC_FREQ.id, 0, y),
      gain: await vdGet(PARAMS.SSMCS_SC_GAIN.id, 0, y),
    },
    eq: {
      low: await readSsmcsBand(
        source,
        PARAMS.SSMCS_EQ_LOW_ON.id,
        null,
        PARAMS.SSMCS_EQ_LOW_FREQ.id,
        PARAMS.SSMCS_EQ_LOW_GAIN.id,
        y,
      ),
      mid: await readSsmcsBand(
        source,
        PARAMS.SSMCS_EQ_MID_ON.id,
        PARAMS.SSMCS_EQ_MID_Q.id,
        PARAMS.SSMCS_EQ_MID_FREQ.id,
        PARAMS.SSMCS_EQ_MID_GAIN.id,
        y,
      ),
      high: await readSsmcsBand(
        source,
        PARAMS.SSMCS_EQ_HIGH_ON.id,
        null,
        PARAMS.SSMCS_EQ_HIGH_FREQ.id,
        PARAMS.SSMCS_EQ_HIGH_GAIN.id,
        y,
      ),
    },
  };
}

/**
 * Render a fetch's read failures as human-readable Markdown the user can save,
 * so the per-group reasons (otherwise console-only) are visible off the status
 * bar. Lists each read failure, every node left at its plan default, and — for a
 * merged read — every key the merge did not apply. That last section is why the
 * parameter is widened: `unplaced` otherwise reaches nothing but a `console.warn`,
 * and a packaged build has no inspector to read it in (no `devtools` feature).
 *
 * Optional rather than required: `MergedRead extends ReadbackResult`, so a union
 * would collapse, and the `.urxf` import path passes a plain `ReadbackResult`. Pure.
 */
export function formatReadbackReport(
  model: string,
  result: ReadbackResult & Partial<Pick<MergedRead, "unplaced" | "held">>,
): string {
  const lines: string[] = [];
  lines.push(`# URX readback report — ${model}`);
  lines.push("");
  lines.push(
    `- Groups read: ${result.applied}; read failures: ${result.errors.length}; nodes unconfirmed: ${result.unreadNodes.size}`,
  );
  if (result.errors.length) {
    lines.push("");
    lines.push("## Read failures");
    for (const e of result.errors) lines.push(`- ${e}`);
  }
  if (result.unreadNodes.size) {
    lines.push("");
    lines.push("## Nodes left at plan default (not read)");
    for (const id of result.unreadNodes) lines.push(`- ${id}`);
  }
  if (result.unplaced?.length) {
    lines.push("");
    // Two different things share this list and the heading has to hold for both: a key
    // with nowhere to land (a wire removed while the read was in flight) and a key the
    // operator moved meanwhile, which the merge leaves standing on purpose. Calling
    // them all "no longer in the plan" would report the second — ordinary, correct
    // behaviour — as damage.
    lines.push("## Device values not applied");
    lines.push("");
    lines.push("Each was either edited here while the read was in flight (your edit stands), or had");
    lines.push("nowhere left to land.");
    lines.push("");
    // A wire key joins its two refs with a separator a document must not carry;
    // plan-history owns that encoding and undoes it.
    for (const key of result.unplaced) lines.push(`- ${readableContestKey(key)}`);
  }
  if (result.held?.length) {
    lines.push("");
    // The other half of the same event, and the half the section above cannot state: the
    // operator's own edit is listed there as one that stands, while what the unit answered
    // is named here as one the plan did not take.
    lines.push("## Device values the plan kept its own answer to");
    lines.push("");
    lines.push("Each is a value the unit holds that the plan keeps on purpose: a source chosen here while");
    lines.push("the read was in flight, or an effect the unit's own sample rate cannot run.");
    lines.push("");
    for (const key of result.held) lines.push(`- ${readableContestKey(key)}`);
  }
  lines.push("");
  return lines.join("\n");
}
