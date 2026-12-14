// Live level-meter model for the CONSOLE view. The Rust vd worker streams raw
// meter readings (deci-dBFS; 32767 = OVER) for the addresses we subscribe to; this
// maps each console node to its signal-chain tap points (each a broker meter
// address), decodes the raw value to dBFS, and holds the latest reading per address
// behind a small store the UI samples each animation frame. A node exposes several
// tap points (INPUT → PRE GATE → … → POST); the console lets each strip pick which
// one its meter shows. Models without a tap → meter_id mapping show no meter.

import {
  busLevelPoint,
  channelLevelPoint,
  channelReductionPoint,
  engineReductionPoint,
  pointLevel,
  type MeterAddress,
  type MeterPoint,
  type MeterRefusal,
  decodeMeterLevel,
  decodeMeterReduction,
} from "@urx/device-control/catalog";
import { vdMetersSubscribe, type MeterUpdate } from "./platform";
import { MODELS } from "../models/index";
import type { ModelId } from "../models/types";

// Ladder span and sentinels, from the device level_meter table (unit dBFS).
export const METER_TOP_DB = 0; // ladder top (0 dBFS); OVER lights the clip cap above it
export const METER_FLOOR_DB = -60; // ladder bottom (table index 0)
export const METER_OVER_RAW = 32767; // broker OVER / clip sentinel
const METER_SILENCE_RAW = -1280; // resting value with no signal (below the table floor)

// Color-zone boundaries (dBFS), grounded in EBU R68-2000: green up to the alignment
// level (-18 dBFS), red from the permitted maximum level (-9 dBFS = alignment + 9 dB),
// yellow between. The OVER sentinel flags the true clip at 0 dBFS.
export const METER_GREEN_TOP_DB = -18;
export const METER_YELLOW_TOP_DB = -9;

/** A meter tap point on a node's signal chain. `key` is the stable id used by the
 *  selector; `label` is the device-vocabulary name (INPUT / PRE GATE / … / POST).
 *  `l` (and `r` for stereo) is the broker meter address [meterId, x]. The taps of a
 *  node are listed in signal-flow order (most upstream first). */
export interface MeterTap {
  key: string;
  label: string;
  l: readonly [number, number];
  r?: readonly [number, number];
}

/** A tap is stereo when it carries a second (R) meter address. Single source of the
 *  "meter this point as L/R" predicate: the console builds one bar column per side, and a
 *  tuning screen's lane one bar. */
export const isStereoTap = (tap: MeterTap | null | undefined): boolean => tap?.r !== undefined;

/**
 * The SSMCS compressor's side-chain tap (`109`) for a mono channel.
 *
 * Deliberately NOT in `monoTaps`, which is the chain the console offers as meter points:
 * this one is not a point the signal passes through. It carries what the strip's
 * side-chain filter produced — the key signal the compressor's detector listens to — and
 * reads its floor unless the channel is SSMCS with both the strip's compressor and its
 * side chain on, so as a console meter point it would be a black column on almost every
 * channel.
 *
 * The channel index comes from the channel's own PRE COMP tap rather than from a second
 * table, because the two are the same point of the same channel: the filter's input is
 * exactly what `108` meters, and with the filter flat `109` reads what `108` does.
 */
export function sidechainTap(nodeId: string, modelId?: string): MeterTap | undefined {
  const channel = channelsOf(modelId)[nodeId];
  // `tapFor` falls back to the node's last tap for a key it lacks, so the PRE COMP point is asked for by name.
  if (!tapsFor(nodeId, modelId).some((t) => t.key === "precomp") || channel === undefined) return undefined;
  return tapOf("sidechain", "SIDE CHAIN", channelLevelPoint(modelOf(modelId), channel, "sidechain"));
}

// The meter addresses are the control package's (K35 "Oscillator and meters"): each tap below is a
// point its catalog names, by channel number, bus or point, so the router keeps the node, the key
// and the label and takes the address from there.

/** The broker address of a package meter address. */
const addressOf = (a: MeterAddress): readonly [number, number] => [a.meterId, Number(a.x)];

/** The tap `key` / `label` at the package's point `point`; throws where the package names none, which
 *  is a table here naming a point its catalog does not have. */
function tapOf(key: string, label: string, point: MeterPoint | MeterRefusal): MeterTap {
  if (typeof point === "string") throw new Error(`no meter point for ${key}: ${point}`);
  return point.shape === "mono"
    ? { key, label, l: addressOf(point.address) }
    : { key, label, l: addressOf(point.left), r: addressOf(point.right) };
}

/** The model the tables are read for, the URX44V's where none is given (as `getTapsMap`). */
const modelOf = (modelId?: string): string => (modelId === "URX22" || modelId === "URX44" ? modelId : "URX44V");

const CUE_TAP: MeterTap = tapOf("cue", "CUE", pointLevel("cue"));

/**
 * The CUE bus's level meter (`128`): what is cued, at its floor while nothing is.
 *
 * Deliberately NOT in the per-node tables, for the reason `sidechainTap` is not: the CUE bus is
 * no node and no point on a strip's chain, so the meter-point selector must not offer it. The
 * CONSOLE shows it over a MONITOR strip's meter while that monitor plays the CUE bus.
 *
 * Undefined on a model whose registry entry does not say the app reads it (`cueMeter`). The
 * model id is required, unlike the tables' lookups: an id that was never passed answers no tap
 * rather than the URX44V's.
 */
export function cueTap(modelId: string): MeterTap | undefined {
  return MODELS[modelId as ModelId]?.cueMeter ? CUE_TAP : undefined;
}

// Mono input channel CH1-4: the full processing chain.
const monoTaps = (model: string, channel: number): MeterTap[] =>
  (
    [
      ["input", "INPUT", "input"],
      ["pregate", "PRE GATE", "pre-gate"],
      ["precomp", "PRE COMP", "pre-comp"],
      ["preeq", "PRE EQ", "pre-eq"],
      ["preinsfx", "PRE INS FX", "pre-insert-fx"],
      ["prefader", "PRE FADER", "pre-fader"],
      ["post", "POST", "post"],
    ] as const
  ).map(([key, label, tap]) => tapOf(key, label, channelLevelPoint(model, channel, tap)));
// Stereo input channel (its L / R sides): chain (block diagram) is INPUT → EQ → LEVEL → DUCKER (no
// HPF/GATE/COMP/INS FX). Metered at INPUT, PRE FADER (post-EQ), PRE DUCKER (post-fader) and POST
// (post-ducker). PRE EQ ≡ INPUT here.
const stereoTaps = (model: string, channel: number): MeterTap[] =>
  (
    [
      ["input", "INPUT", "input"],
      ["prefader", "PRE FADER", "pre-fader"],
      ["preducker", "PRE DUCKER", "pre-ducker"],
      ["post", "POST", "post"],
    ] as const
  ).map(([key, label, tap]) => tapOf(key, label, channelLevelPoint(model, channel, tap)));
// Output bus chain (block diagram): sum → EQ → LEVEL → BAL → out INS FX → out. Four meters: PRE EQ
// (sum), PRE FADER (post-EQ), PRE INS FX (post-fader), POST (post-insert).
const busTaps = (model: string, bus: string): MeterTap[] =>
  (
    [
      ["preeq", "PRE EQ", "pre-eq"],
      ["prefader", "PRE FADER", "pre-fader"],
      ["preinsfx", "PRE INS FX", "pre-insert-fx"],
      ["post", "POST", "post"],
    ] as const
  ).map(([key, label, tap]) => tapOf(key, label, busLevelPoint(model, bus, tap)));
// FX channel (sends → effect → fader → BAL → STEREO). Three taps, and the INPUT is the one
// BEFORE the effect: changing only the ping-pong feedback moves the other two and
// leaves it alone, which is what separates it from the effect's own output. Its being
// mono is the same fact — the FX send sum is mono, and the effect is what makes the
// signal stereo. "Does not move with the fader" is true of the input and of the
// effect's output alike, so it never told them apart.
const fxTaps = (model: string, bus: string): MeterTap[] =>
  (
    [
      ["input", "INPUT", "input"],
      ["prefader", "PRE FADER", "pre-fader"],
      ["post", "POST", "post"],
    ] as const
  ).map(([key, label, tap]) => tapOf(key, label, busLevelPoint(model, bus, tap)));
// Single-point node (STREAMING / monitor / oscillator): one output meter, no chain to choose.
// On URX22, the oscillator meter reads the generator even when no output bus is assigned.
const single = (point: MeterPoint | MeterRefusal): MeterTap[] => [tapOf("post", "OUT", point)];

/** The level taps of every metered node of `model`, by node id. */
function nodeTaps(model: string, channels: Record<string, number>): Record<string, MeterTap[]> {
  const out: Record<string, MeterTap[]> = {};
  for (const [node, channel] of Object.entries(channels))
    out[node] = node.includes("_") ? stereoTaps(model, channel) : monoTaps(model, channel);
  return {
    ...out,
    "bus.stereo": busTaps(model, "stereo"),
    "bus.mix1": busTaps(model, "mix-1"),
    "bus.mix2": busTaps(model, "mix-2"),
    "bus.fx1": fxTaps(model, "fx-1"),
    "bus.fx2": fxTaps(model, "fx-2"),
    // STREAMING has no level fader, and the device exposes only its post-DELAY meter
    // (known-issues.md "The STREAMING pre-DELAY meter is not readable"), so it has one output
    // meter — shown on a meter-only strip.
    "bus.stream": single(busLevelPoint(model, "stream", "post")),
    "bus.mon1": single(busLevelPoint(model, "monitor-1", "post")),
    "bus.mon2": single(busLevelPoint(model, "monitor-2", "post")),
    "bus.osc": single(pointLevel("oscillator")),
  };
}

/** Each mixer channel node's channel number, by model. URX22 stereo pairs are shifted compared to
 *  URX44/44V (ch_3_4 is the first pair). */
const CHANNELS_URX22: Readonly<Record<string, number>> = {
  ch1: 1,
  ch2: 2,
  ch_3_4: 3,
  ch_5_6: 5,
  ch_7_8: 7,
  ch_9_10: 9,
};
const CHANNELS_URX44: Readonly<Record<string, number>> = {
  ch1: 1,
  ch2: 2,
  ch3: 3,
  ch4: 4,
  ch_5_6: 5,
  ch_7_8: 7,
  ch_9_10: 9,
  ch_11_12: 11,
};
const channelsOf = (modelId?: string): Readonly<Record<string, number>> =>
  modelId === "URX22" ? CHANNELS_URX22 : CHANNELS_URX44;

const NODE_TAPS_URX22: Record<string, MeterTap[]> = nodeTaps("URX22", CHANNELS_URX22);
const NODE_TAPS_URX44: Record<string, MeterTap[]> = nodeTaps("URX44", CHANNELS_URX44);
const NODE_TAPS_URX44V: Record<string, MeterTap[]> = nodeTaps("URX44V", CHANNELS_URX44);

const getTapsMap = (modelId?: string): Record<string, MeterTap[]> => {
  if (modelId === "URX22") return NODE_TAPS_URX22;
  if (modelId === "URX44") return NODE_TAPS_URX44;
  return NODE_TAPS_URX44V;
};

// Gain-reduction meters, kept apart from the level taps rather than as an eighth entry in
// `monoTaps`. `tapsFor` is also the CONSOLE meter-point selector's contract, and a
// reduction is not a signal level: listed there it would be selectable as a strip
// meter and drawn on the dBFS ladder with its color zones.
//
// Each processor's address is the control package's (`channelReductionPoint`), whose x axis
// differs by processor: GATE and COMP are indexed by mono channel, the DUCKER by the stereo
// channel it hangs under — the ducker's own instance index, which is what turning ducker y on
// lights and nothing else, for each of the four. The ducker is looked up by its node and the
// channel it hangs under (`attachTo`), so ducker 1 under ch_3_4 on a URX22 and under ch_5_6 on a
// URX44/44V are both its pair 0; a lookup that took the wrong channel would return the
// neighbouring pair's reduction — a value, so nothing on screen would look wrong.
// The input insert effect is NOT here: its x is not the channel. `insertFxInGrAddr`.

/** A mono meter point's broker address. */
const monoAddressOf = (point: MeterPoint | MeterRefusal): readonly [number, number] | undefined =>
  typeof point === "string" || point.shape !== "mono" ? undefined : addressOf(point.address);

/** Which processor's reduction to meter. */
export type GrKind = "gate" | "comp" | "ducker";

/**
 * The OUTPUT insert effect's reduction, by the effect's own BAND.
 *
 * It takes no node, deliberately. `133`'s x axis is the band and not the bus: one output
 * insert effect runs device-wide (the "out-dyn" 1-of slot in params.ts), so which output
 * channel holds it does not enter the address. The multi-band compressor occupies bands
 * 0-2 (LOW / MID / HIGH) and a single-band output effect reads band 0 alone.
 */
export function insertFxOutGrAddr(band: number): readonly [number, number] {
  const at = monoAddressOf(engineReductionPoint("output-insert", band + 1));
  if (!at) throw new RangeError(`output insert band ${band} has no reduction meter`);
  return at;
}

/**
 * The INPUT insert effect's reduction.
 *
 * It takes no node, for the same reason the output one does not: `132`'s x is not the
 * mono channel, though the meter catalogue's shape (`x_type: "mono"`, `x0..x3`) says it
 * is. An input insert effect reports its reduction on x0 whichever channel holds it, and
 * x1, x2 and x3 stay at 0 — the value the broker uses for "this block is not engaged" —
 * in every configuration, so a per-channel table addresses three meters that can never
 * move and one that shows CH 1 whatever another channel is doing.
 *
 * With more than one engaged, x0 carries the reduction of the channel whose selector was
 * written LAST, and ignores the other entirely — it is one channel's value, never the
 * deeper of the two and never a sum. Nothing on the wire says which channel that is, so
 * only the one-holder case is attributable, and that is the case the lane is drawn for.
 */
export function insertFxInGrAddr(): readonly [number, number] {
  return monoAddressOf(engineReductionPoint("input-insert", undefined))!;
}

/** The gain-reduction meter address for one processor on a node, or undefined when
 *  the node has none (every channel but MONO IN, for GATE and COMP). Which channels a
 *  model has is already stated once in the level tables, so those two defer to them
 *  rather than restating the topology — URX22 has no ch3/ch4 there either.
 *
 *  The ducker answers from its own table instead: its nodes are not in the level
 *  tables at all (a ducker is not a metered point in the level chain), and every
 *  model carries all four under the same ids. */
export function grAddr(kind: GrKind, nodeId: string, modelId?: string): readonly [number, number] | undefined {
  if (kind === "ducker") {
    // The stereo channel the ducker node hangs under on this model (src/models/build.ts `attachTo`).
    const node = MODELS[modelOf(modelId) as ModelId].nodes.find((n) => n.id === nodeId && n.kind === "ducker");
    const channel = node?.attachTo === undefined ? undefined : channelsOf(modelId)[node.attachTo];
    return channel === undefined
      ? undefined
      : monoAddressOf(channelReductionPoint(modelOf(modelId), channel, "ducker"));
  }
  const channel = channelsOf(modelId)[nodeId];
  return channel === undefined || nodeId.includes("_")
    ? undefined
    : monoAddressOf(channelReductionPoint(modelOf(modelId), channel, kind));
}

/**
 * Fold a key source's two sides into the single number a ducker's detector compares
 * against its threshold, so the KEY lane and the threshold cap share one coordinate.
 *
 * Two facts about the unit. It SUMS the sides: a source moved from hard left to centre
 * moves the detector by the +3.0 dB a sum predicts, not the -3.0 a louder-side pick
 * would. And the summed level is what a cap can ride — across the two configurations a
 * tone can make, the offset from a summed display holds at -3.0 dB within the meter's
 * 1 dB quantum, where the offset from `max(L,R)` scatters too widely to use. The
 * constant itself is a sine's peak-to-RMS: these meters read peak and the ducker's
 * detector reads RMS.
 *
 * With uncorrelated sides the offset is not a constant: -3.0 is a sine's figure, and a
 * key whose peak-to-RMS is larger (noise, programme material) engages the ducker at a
 * higher lane reading than the cap marks — the lane can pass the cap with the ducker
 * not yet engaged. No correction is applied for it — nothing here knows the key's
 * crest factor. `docs/en/channel-tuning.md`, "Four lanes in three
 * slots", carries the case.
 */
const DETECTOR_RMS_OFFSET_DB = -3.0;
const lin = (db: number): number => Math.pow(10, db / 20);
export function duckerKeyDb(l: number, r: number | null): number {
  const sum = r === null ? lin(l) : lin(l) + lin(r);
  return 20 * Math.log10(sum) + DETECTOR_RMS_OFFSET_DB;
}

const addrKey = (meterId: number, x: number): string => `${meterId}:${x}`;

/** Decode a raw broker meter value to dBFS with the control package's codec. OVER and the silence floor both
 *  resolve to a number; callers test `isOver` separately for the clip cap. A reading the package refuses — outside
 *  −128…0 dBFS and not OVER — shows as the silence floor, the meter's lowest graduation. */
export function decodeMeterDb(raw: number): number {
  const level = Number.isSafeInteger(raw) ? decodeMeterLevel(String(raw)) : undefined;
  if (!level) return METER_SILENCE_RAW / 10;
  return level.state === "over" ? METER_TOP_DB : level.value;
}

/** Deepest reduction a GR meter reports: raw -1280, the same floor the level
 *  meters rest at, reached when the gate closes with range at -∞. */
export const GR_FLOOR_DB = -128;

/**
 * Decode a raw GR meter value to gain reduction in dB (≤ 0). This cannot reuse
 * `decodeMeterDb`: a GR meter idles at *two* values, and `decodeMeterDb` maps the
 * OVER sentinel to 0 dBFS while `readingTap` separately raises its `over` flag,
 * which would light a clip indicator for a processor that is simply passing signal.
 *
 * Which idle value appears is not arbitrary: `0` means the processor is not engaged
 * (COMP off, gate off) and the sentinel 32767 means it is engaged with no reduction to
 * report. Both mean "no reduction" to a reader, which is all this decode claims.
 *
 * The reported figure is the reduction alone: the COMP makeup gain moves the
 * downstream level tap and leaves the GR meter where it is, so a lane drawn from this
 * stays readable at any makeup setting.
 */
export function decodeGrDb(raw: number): number {
  // With the control package's codec; a reading it refuses — positive and not the sentinel, or below the floor — shows
  // as no reduction, the GR meter's look at rest.
  const db = Number.isSafeInteger(raw) ? decodeMeterReduction(String(raw)) : undefined;
  return db ?? 0;
}

/** The tap points a node exposes (signal order), or [] when it has no meter. */
export function tapsFor(nodeId: string, modelId?: string): MeterTap[] {
  return getTapsMap(modelId)[nodeId] ?? [];
}

/** Whether a node has any live meter mapping (so the UI can show a meter lane). */
export function hasMeter(nodeId: string, modelId?: string): boolean {
  return (getTapsMap(modelId)[nodeId]?.length ?? 0) > 0;
}

/** Default tap = POST (the conventional post-fader / output meter) for every strip
 *  that has it; falls back to the most downstream point only if a node has no POST. */
export function defaultTapKey(nodeId: string, modelId?: string): string {
  const taps = getTapsMap(modelId)[nodeId];
  if (!taps || !taps.length) return "post";
  return taps.some((t) => t.key === "post") ? "post" : taps[taps.length - 1].key;
}

/** Resolve a node's tap by key, falling back to its default (most downstream). */
export function tapFor(nodeId: string, key: string, modelId?: string): MeterTap | undefined {
  const taps = getTapsMap(modelId)[nodeId];
  if (!taps || !taps.length) return undefined;
  return taps.find((t) => t.key === key) ?? taps[taps.length - 1];
}

/** A decoded live reading: L/R dBFS plus an over (clip) flag per side. */
export interface MeterReading {
  l: number;
  r: number;
  overL: boolean;
  overR: boolean;
  stereo: boolean;
}

/** Holds the latest raw reading per meter address and resolves per-tap readings. */
export class MeterStore {
  private raw = new Map<string, number>();
  /** Called after `apply` stores a value other than the one already held for its address. */
  onChange: (() => void) | null = null;

  apply(m: MeterUpdate): void {
    const key = addrKey(m.meterId, m.x);
    if (this.raw.get(key) === m.value) return;
    this.raw.set(key, m.value);
    this.onChange?.();
  }

  clear(): void {
    this.raw.clear();
  }

  /** Decoded reading for an already-resolved tap (the hot path: callers resolve the
   *  tap once per render and pass it each frame, avoiding a lookup per frame), or
   *  null when the tap has reported nothing yet — a stream that has not started
   *  (just subscribed / re-scoped) is not silence, and a caller that printed it as
   *  -∞ would claim a measurement it never took. A stereo tap with only one side in
   *  hand still reads, with the missing side at the silence floor. */
  readingTap(tap: MeterTap | null): MeterReading | null {
    if (!tap) return null;
    const l = this.raw.get(addrKey(tap.l[0], tap.l[1]));
    const r = tap.r ? this.raw.get(addrKey(tap.r[0], tap.r[1])) : l;
    if (l === undefined && r === undefined) return null;
    const lRaw = l ?? METER_SILENCE_RAW;
    const rRaw = r ?? METER_SILENCE_RAW;
    return {
      l: decodeMeterDb(lRaw),
      r: decodeMeterDb(rRaw),
      overL: lRaw === METER_OVER_RAW,
      overR: rRaw === METER_OVER_RAW,
      stereo: tap.r !== undefined,
    };
  }

  /** Latest gain reduction in dB (≤ 0) for a GR meter address, or null when the
   *  address has reported nothing yet — same contract as `readingTap`, so a
   *  screen that has just subscribed prints "—" rather than claiming 0 dB of
   *  reduction, which would read as "the gate is passing everything". */
  readGr(addr: readonly [number, number] | undefined): number | null {
    if (!addr) return null;
    const raw = this.raw.get(addrKey(addr[0], addr[1]));
    return raw === undefined ? null : decodeGrDb(raw);
  }
}

/** Distinct meter addresses ([meterId, x]) for the given taps. Used to scope the
 *  broker subscription to exactly the tap each on-screen strip currently shows. */
export function tapAddrs(taps: Iterable<MeterTap>): Array<[number, number]> {
  const seen = new Set<string>();
  const out: Array<[number, number]> = [];
  for (const t of taps) {
    for (const a of [t.l, t.r]) {
      if (!a) continue;
      const k = addrKey(a[0], a[1]);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push([a[0], a[1]]);
    }
  }
  return out;
}

/**
 * Subscribe to the given meter addresses, routing readings into `store`. Returns
 * an unsubscribe function. No-op (returns a noop) outside Tauri / when not
 * connected.
 *
 * `onUpdate` sees every frame, which the store cannot offer: the store is
 * last-write-win per address, so a batch carrying more than one frame for an
 * address keeps only the last. Anything folding across frames — a peak hold on a
 * meter the device does not hold itself — has to run here.
 */
// The broker has ONE meter registration process-wide: `vd_meters_subscribe`
// replaces whatever was registered, and `vd_meters_unsubscribe` takes no address.
// The unsubscribe handle a caller holds is therefore a global operation wearing
// the shape of a per-subscription one — a stale handle cancels whoever owns the
// stream now, not the caller's own long-gone registration. Two such windows are
// reachable with two consumers (a registration still in flight when the other
// side takes over; a screen closing faster than its own subscribe round-trip),
// and both surface as bars frozen on the floor, which reads as silence.
//
// Stamping each subscription with a generation closes them without asking the
// consumers to coordinate: a release only unsubscribes if its generation is still
// the current one. Ownership stays where the resource is, not in one of the
// consumers.
let meterGeneration = 0;

export function subscribeMeters(
  store: MeterStore,
  addrs: Array<[number, number]>,
  onUpdate?: (m: MeterUpdate) => void,
): Promise<() => void> {
  const generation = ++meterGeneration;
  return vdMetersSubscribe(addrs, (m) => {
    // A late frame from a superseded registration must not reach the new owner's
    // store — it would be a reading from an address it never asked for.
    if (generation !== meterGeneration) return;
    store.apply(m);
    onUpdate?.(m);
  }).then((unsub) => () => {
    if (generation !== meterGeneration) return;
    unsub();
  });
}
