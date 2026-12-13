// Catalog of the control parameters live control writes and reads. Each entry
// binds a semantic name to the broker's numeric param_id and the value encoding
// (see vd.ts). An address is listed under AGENTS.md Conventions "Write only
// confirmed parameters": a value written to it is read back from the unit. An
// address the app only reads is flagged `readOnly`, which keeps it out of every
// writer's name type, and is listed once its reading follows what the unit's own
// panel sets. The URX44V map is the confirmed one; an address that is still a
// guess on another model is registered in UNVERIFIED_MAPPINGS (translate.ts),
// which the self-test reports a verdict for.

import { SOURCE_GAIN } from "@urx/device-control/catalog";
import { sourceNodes } from "./input-targets";

/** Value encoding, mapping to the converters in vd.ts. */
export type ParamEncoding =
  | "level"
  | "gain"
  | "pan"
  | "bool"
  | "freq"
  | "enum"
  | "eqFreq"
  | "q"
  | "eqGain"
  | "centiDb"
  | "gateRange"
  | "delayTime"
  | "phonesLevel"
  | "burstWidth"
  | "attackTime"
  | "holdTime"
  | "releaseTime"
  | "ratio"
  | "portRef"
  | "portRefTagged"
  | "insertFx"
  | "raw";

/**
 * The three families the unit announces nothing for when its own panel moves them, as the
 * park that reads them names them (`readback.applySilentState`). One key per family per
 * node, so a head and a family it does not touch can share a node without one taking the
 * other out.
 */
export type SilentFamily = "fx" | "insertFx" | "dGain";

/** How a silent family is named for one node — the one spelling producer and reader share. */
export const silentKey = (family: SilentFamily, nodeId: string): string => `${family}:${nodeId}`;

export interface ParamSpec {
  /** Broker param_id (first field of the "{id}:{x}:{y}" address). */
  id: number;
  encoding: ParamEncoding;
  /**
   * Writing this param makes the device change other params as a side effect, so a
   * single write does not leave the snapshot equal to the device. Which repair is
   * needed depends on who owns the values the device just moved:
   *
   *   "converge" — the device reset values the PLAN authors (changing the COMP/EQ type
   *     clears the channel-strip toggles), so they have to be pushed back. The live
   *     sync runs a converge round over the write scope.
   *   "refetch"  — the device wrote values the plan only MIRRORS (the EQ 1-knob
   *     recomputes all four bands). Pushing would fight the device; the owner node is
   *     read back instead, so the plan — and the curve drawn from it — follows what the
   *     unit computed. A device-side change of the same parameter already takes this
   *     path through follow.ts; this is the same repair for our own write.
   */
  sideEffect?: "converge" | "refetch";
  /**
   * For a `"refetch"` head: the commands whose values the device recomputes from it, so a
   * converge sharing the same flush can be told to leave them alone.
   *
   * Needed because the two repairs collide. Both can land in one flush, the converge runs
   * first, and it makes the unit match the plan across the whole write scope — so an address
   * the plan still emits and the unit has just recomputed goes back at its pre-write value,
   * and the refetch that follows reads what the converge left. What remains is a unit holding
   * a morph position whose values belong to a different position, with nothing on screen to
   * say so.
   *
   * A refetch head needs this only where the plan AUTHORS the values it drives. Where the
   * plan merely mirrors them, the addresses leave the emit entirely while the head is engaged
   * (the EQ 1-knob's bands, `COMP_ONE_KNOB_DRIVEN`), which settles it earlier and better: an
   * address the plan never sends cannot be pushed back by anything. `SSMCS_MORPHING` cannot
   * take that route, because the inspector edits the strip's values directly.
   *
   * Scoped to the flush that wrote the head, and to that head's own node.
   */
  drives?: readonly string[];
  /**
   * For a `"converge"` head: which of the three silent families this write resets on the
   * unit, when it resets one at all.
   *
   * The park in front of a converge reads those families so the round does not send the
   * plan's stale copy of them, and it leaves out what the head has just reset — the one
   * place the unit's value is the reset rather than the operator's, and the converge is what
   * puts the operator's back. Named per FAMILY rather than per node because a head and a
   * family it does not touch share one: a channel carries both a COMP/EQ type and an insert
   * effect, so leaving the NODE out took the insert-FX engine array with it, and the
   * converge then wrote the plan's copy over whatever the panel had done to it.
   *
   * A head that resets an ANNOUNCED bank names nothing — COMP/EQ, bus type and pan are
   * device follow's, and the park never read them. SIGNAL_TYPE names nothing either: what it
   * clears is the pair's insert-FX selector and ON, which `applyPairTransition` clears in the
   * plan at the same edit, and the engine array's own values survive on the unit.
   */
  resets?: SilentFamily;
  /**
   * Device-follow application strategy. "direct" marks a node-local scalar whose
   * incoming notify value can be decoded and written straight into the plan with
   * no read-back (fixed placement, no mode coupling, no dependent reset). Absent =
   * the safe default: a settled change re-reads the owner node (scoped readback),
   * so mode-gated, structural, and sideEffect params stay correct. See follow.ts.
   */
  follow?: "direct";
  /**
   * The device keeps this param as a device-wide setting, outside any scene
   * (a scene's Store does not take it and a Recall leaves it as-is, in Standard
   * Mode). The boundary is System firmware V1.5's:
   * the output patches and the STREAMING source, delay switch and time, and colour
   * are inside a scene there and so carry no flag. planToCommands drops the flagged
   * ones under the "scene" write scope;
   * the plan-level mirror of the same boundary is core/scene-scope.ts, and the
   * two are cross-checked by scene-scope.test.ts. OSC_ON has no .urxf
   * descriptor at all, and it is scene-external too: an OSC left ON stays ON
   * when an OSC-off scene is recalled.
   */
  sceneExternal?: true;
  /**
   * The parameter is not part of the plan at all: `planToCommands` never emits it
   * and no `readback.ts` group reads it, so `sceneExternal`'s write-scope filter is
   * inert for it. Its whole surface is a direct read/write pair — Follow USB in
   * `client.ts`, the SETUP > GENERAL settings in `device-setup.ts`. The flag is what
   * `device-setup.test.ts` derives its "never emitted" guarantee from, instead of a
   * hand-copied list that fails nothing when someone forgets to extend it.
   *
   * Every plan-external param the app writes is also scene-external (the device holds
   * it outside any scene), but not the reverse: SAMPLE_RATE is scene-external and
   * emitted. A `readOnly` one carries no scene claim, since nothing writes it.
   */
  planExternal?: true;
  /**
   * The app reads this address and never writes it. `WritableParamName` leaves it out,
   * so a writer that names its address by that type cannot be handed it.
   */
  readOnly?: true;
}

/**
 * The SSMCS strip values the device recomputes for you: every CONTINUOUS value in the
 * block, and none of the five ON switches (SC, EQ, and the three bands), which it leaves to
 * the operator.
 *
 * One list because TWO heads drive it — the Morphing position and the Sweet Spot Data preset
 * — and they drive the same seventeen. A second copy is the thing that
 * would rot: whichever head was edited last would be the one the converge believes.
 */
const SSMCS_STRIP_DRIVEN = [
  "SSMCS_COMP_ATTACK",
  "SSMCS_COMP_RELEASE",
  "SSMCS_COMP_RATIO",
  "SSMCS_COMP_KNEE",
  "SSMCS_COMP_THRESHOLD",
  "SSMCS_COMP_MAKEUP",
  "SSMCS_SC_Q",
  "SSMCS_SC_FREQ",
  "SSMCS_SC_GAIN",
  "SSMCS_EQ_LOW_FREQ",
  "SSMCS_EQ_LOW_GAIN",
  "SSMCS_EQ_MID_Q",
  "SSMCS_EQ_MID_FREQ",
  "SSMCS_EQ_MID_GAIN",
  "SSMCS_EQ_HIGH_FREQ",
  "SSMCS_EQ_HIGH_GAIN",
  "SSMCS_OUT_GAIN",
] as const;

export const PARAMS = {
  /** Input channel main fader → STEREO (level_gain, default 0 dB). */
  CH_FADER: { id: 139, encoding: "level", follow: "direct" },
  /** Input channel ON / mute (default ON). */
  CH_ON: { id: 140, encoding: "bool", follow: "direct" },
  /** Input channel → STEREO bus assign ON, post-fader (default ON). Independent of
   *  CH_ON (the channel master): this only gates the send into the STEREO main mix.
   *  Mono id 142; stereo channels use 269, FX channels 340 — all emitted under this
   *  one name (the id comes from channelControl / FX_STEREO_ASSIGN_ON). Added by
   *  firmware V1.3 (SEND TO STEREO [ON]): 142/269/340 follow the LCD toggle 1↔0;
   *  max=1 def=1, and a write over the link lands. */
  STEREO_ASSIGN_ON: { id: 142, encoding: "bool", follow: "direct" },
  /** Input channel PAN/BAL (±63). */
  CH_PAN: { id: 141, encoding: "pan", follow: "direct" },
  /** Input channel HPF ON. */
  HPF_ON: { id: 25, encoding: "bool" },
  /** Input channel HPF cutoff frequency: one of the sixty stops of the unit's knob, 20.0 … 600
   *  Hz (`HPF_FREQ_STOPS_HZ`). The control link takes a write only inside 40 … 120 Hz, so the
   *  emit carries the stops in that window and the rest are read and followed, never sent. */
  HPF_FREQ: { id: 26, encoding: "freq" },
  /** Input channel COMP/EQ type: COMP->EQ vs SSMCS (MONO IN channels only). */
  COMP_EQ_TYPE: { id: 21, encoding: "enum", sideEffect: "converge" },
  // Channel-strip section ON toggles. GATE is MONO IN only and type-independent;
  // COMP/EQ are MONO IN only and SWAP param banks with the COMP/EQ type (the SSMCS
  // bank uses different ids and inverted polarity). EQ also exists on every stereo
  // channel. Polarity is mixed, so the resolver carries each toggle's onValue.
  // (channelSections() picks the bank from the type.)
  /** MONO IN gate ON (1 = on; type-independent). */
  GATE_ON: { id: 28, encoding: "bool" },
  /** MONO IN compressor ON, COMP->EQ bank (1 = on). */
  COMP_ON: { id: 34, encoding: "bool" },
  /** MONO IN EQ ON, COMP->EQ bank (1 = on). */
  EQ_ON: { id: 44, encoding: "bool" },
  /** MONO IN compressor ON, SSMCS bank (0 = on, inverted). */
  SSMCS_COMP_ON: { id: 94, encoding: "bool" },
  /** MONO IN EQ ON, SSMCS bank (0 = on, inverted). */
  SSMCS_EQ_ON: { id: 106, encoding: "bool" },
  /** Stereo channel EQ ON (1 = on), indexed by stereo position. */
  STEREO_CH_EQ_ON: { id: 213, encoding: "bool" },
  // SSMCS (Sweet Spot Morphing Channel Strip) bank, MONO IN only — active when
  // COMP_EQ_TYPE = SSMCS. The comp/EQ section ON toggles reuse SSMCS_COMP_ON (94,
  // inverted) / SSMCS_EQ_ON (106, inverted) above. All continuous values are RAW
  // broker integers (the device curves are non-linear; vd.ts holds the display
  // formatters). Sweet Spot Data (param 91, SWEET_SPOT_DATA below) is a string
  // preset index the numeric IPC cannot carry, so it has a catalog entry but rides
  // the string-write path (planToNameWrites, written and read through the control
  // package as the preset it names), not the numeric VdCommand path.
  /** SSMCS section ON (1 = on). */
  SSMCS_ON: { id: 89, encoding: "bool" },
  /** SSMCS Comp Drive (raw 0..200; display = raw/20). NOT a sideEffect: it changes what the
   *  compressor does with the threshold, and leaves every strip value where it is: a write
   *  announces nothing beside its own echo and moves no address in the block. */
  SSMCS_COMP_DRIVE: { id: 95, encoding: "raw" },
  /** SSMCS Morphing position (raw 0..120). A "refetch", for the same reason the EQ
   *  1-knob is one: writing it makes the unit recompute the strip's runtime values and
   *  announce them — seventeen addresses across 96…117, block-wise rather than by delta,
   *  some of them carrying values that did not change. Those are the plan's to mirror
   *  rather than to author, so pushing back would undo the morph; two of them are the
   *  comp's ratio and knee, which a converge would send in their pre-morph state with
   *  nothing on screen to say so.
   *
   *  `drives` is that set: every CONTINUOUS value in the strip, and none of the five ON
   *  switches (SC, EQ, and the three bands), which the morph leaves to the operator. The
   *  plan authors these as well — the inspector edits them — so the emit gate the two
   *  1-knobs use is not available here and the converge has to be told instead. */
  SSMCS_MORPHING: {
    id: 93,
    encoding: "raw",
    sideEffect: "refetch",
    drives: SSMCS_STRIP_DRIVEN,
  },
  /** SSMCS Out Gain (raw 0..360; 180 = 0 dB). */
  SSMCS_OUT_GAIN: { id: 117, encoding: "raw" },
  /** SSMCS comp attack (raw 57..283 = the channel Attack stops, 0.092..80 ms). */
  SSMCS_COMP_ATTACK: { id: 96, encoding: "raw" },
  /** SSMCS comp release (raw 24..300 = the channel Release stops, 9.3..999 ms). */
  SSMCS_COMP_RELEASE: { id: 97, encoding: "raw" },
  /** SSMCS comp ratio (raw 0..120 = the index of a stop, 1.00:1 … INF:1). */
  SSMCS_COMP_RATIO: { id: 98, encoding: "raw" },
  /** SSMCS comp knee (0 = Soft / 1 = Medium / 2 = Hard). */
  SSMCS_COMP_KNEE: { id: 99, encoding: "enum" },
  /** SSMCS comp threshold (raw 0..200; device-internal, not on the LCD). */
  SSMCS_COMP_THRESHOLD: { id: 100, encoding: "raw" },
  /** SSMCS comp makeup (raw 0..200; device-internal, not on the LCD). */
  SSMCS_COMP_MAKEUP: { id: 101, encoding: "raw" },
  /** SSMCS comp side-chain ON (1 = on). */
  SSMCS_SC_ON: { id: 102, encoding: "bool" },
  /** SSMCS comp side-chain Q (raw 0..60). */
  SSMCS_SC_Q: { id: 103, encoding: "raw" },
  /** SSMCS comp side-chain frequency (raw 4..124). */
  SSMCS_SC_FREQ: { id: 104, encoding: "raw" },
  /** SSMCS comp side-chain gain (raw 0..360; 180 = 0 dB). */
  SSMCS_SC_GAIN: { id: 105, encoding: "raw" },
  /** SSMCS EQ Low band: ON / freq / gain (Low is shelving, no Q). */
  SSMCS_EQ_LOW_ON: { id: 107, encoding: "bool" },
  SSMCS_EQ_LOW_FREQ: { id: 108, encoding: "raw" },
  SSMCS_EQ_LOW_GAIN: { id: 109, encoding: "raw" },
  /** SSMCS EQ Mid band: ON / Q / freq / gain (Mid is peaking). */
  SSMCS_EQ_MID_ON: { id: 110, encoding: "bool" },
  SSMCS_EQ_MID_Q: { id: 111, encoding: "raw" },
  SSMCS_EQ_MID_FREQ: { id: 112, encoding: "raw" },
  SSMCS_EQ_MID_GAIN: { id: 113, encoding: "raw" },
  /** SSMCS EQ High band: ON / freq / gain (High is shelving, no Q). */
  SSMCS_EQ_HIGH_ON: { id: 114, encoding: "bool" },
  SSMCS_EQ_HIGH_FREQ: { id: 115, encoding: "raw" },
  SSMCS_EQ_HIGH_GAIN: { id: 116, encoding: "raw" },
  // Input GATE / COMP detail values (MONO IN channels; COMP is the COMP->EQ bank,
  // type-independent GATE).
  /** GATE threshold (dB). */
  GATE_THRESHOLD: { id: 29, encoding: "centiDb" },
  /** GATE range / attenuation depth (dB). */
  GATE_RANGE: { id: 30, encoding: "gateRange" },
  /** GATE attack time (ms). */
  GATE_ATTACK: { id: 31, encoding: "attackTime" },
  /** GATE hold time (ms). */
  GATE_HOLD: { id: 32, encoding: "holdTime" },
  /** GATE decay time (ms). */
  GATE_DECAY: { id: 33, encoding: "releaseTime" },
  /** COMP threshold (dB). */
  COMP_THRESHOLD: { id: 35, encoding: "centiDb" },
  /** COMP ratio (N:1). */
  COMP_RATIO: { id: 36, encoding: "ratio" },
  /** COMP knee (0 = Soft / 1 = Medium / 2 = Hard). */
  COMP_KNEE: { id: 37, encoding: "enum" },
  /** COMP makeup gain (dB). */
  COMP_GAIN: { id: 38, encoding: "centiDb" },
  /** COMP attack time (ms). */
  COMP_ATTACK: { id: 39, encoding: "attackTime" },
  /** COMP release time (ms). */
  COMP_RELEASE: { id: 40, encoding: "releaseTime" },
  /** COMP Auto Makeup ON (auto-drives the makeup gain). */
  COMP_AUTO_MAKEUP: { id: 41, encoding: "bool" },
  // The COMP 1-knob drives the values in COMP_ONE_KNOB_DRIVEN below: turning it ON moves
  // 35 / 36 / 37 / 38 / 39 / 40, and a level change afterwards moves 35 / 36 / 38 again. So
  // both are a "refetch" for the same reason the EQ 1-knob is — the plan mirrors those values
  // while the knob is on, and pushing them back would fight the device.
  /** COMP 1-knob ON (drives all comp params from the 1-knob level). */
  COMP_ONE_KNOB: { id: 42, encoding: "bool", sideEffect: "refetch" },
  /** COMP 1-knob level (0 … 100, raw). */
  COMP_ONE_KNOB_LEVEL: { id: 43, encoding: "enum", sideEffect: "refetch" },
  /** Ducker ON (sidechain; one per stereo channel, indexed by stereo position). */
  DUCKER_ON: { id: 258, encoding: "bool" },
  /** Ducker threshold (dB). */
  DUCKER_THRESHOLD: { id: 260, encoding: "centiDb" },
  /** Ducker range / attenuation depth (dB). */
  DUCKER_RANGE: { id: 261, encoding: "centiDb" },
  /** Ducker attack time (ms). */
  DUCKER_ATTACK: { id: 262, encoding: "attackTime" },
  /** Ducker decay time (ms). */
  DUCKER_DECAY: { id: 263, encoding: "releaseTime" },
  /** Input channel insert FX (MONO IN channels only). Enum from input_insert_fx.
   *  sideEffect: selecting an effect (re)binds + repopulates its engine parameter
   *  array on the device, so live must converge (re-read then re-apply the plan's
   *  effect params). See control/insert-fx-effect.ts. */
  INSERT_FX: { id: 135, encoding: "insertFx", sideEffect: "converge", resets: "insertFx" },
  /** Input channel insert FX ON/OFF (bypass) — independent of the selector (135).
   *  The device auto-engages it whenever an effect is (re)selected, so translate
   *  emits it after the selector and after the engine values it applies to, to
   *  enforce the plan's state. */
  INSERT_FX_ON: { id: 134, encoding: "bool" },
  /** Input channel Rec Point: the signal-path tap fed to the recording / direct
   *  out (enum 0..4, PRE GATE..PRE FADER; MONO CH1 from PRE FADER to PRE GATE is
   *  4 → 0). MONO IN channels, on the input slot y. */
  REC_POINT: { id: 137, encoding: "enum" },
  /** Stereo channel Rec Point (same enum as 137), indexed by stereo position —
   *  part of the 264-268 block parallel to mono 137-141. CH5/6 is 264:0:0, where
   *  PRE FADER = 4 and PRE EQ = 2. */
  REC_POINT_STEREO: { id: 264, encoding: "enum" },
  /** STEREO master insert FX (single). Enum from output_insert_fx. sideEffect:
   *  rebinds + repopulates the output engine array (see INSERT_FX). */
  OUTPUT_INSERT_FX_STEREO: { id: 578, encoding: "insertFx", sideEffect: "converge", resets: "insertFx" },
  /** STEREO master insert FX ON/OFF (single; bypass, auto-engaged on selection — see INSERT_FX_ON). */
  OUTPUT_INSERT_FX_ON_STEREO: { id: 577, encoding: "bool" },
  /** MIX bus insert FX (L/R-linked). Enum from output_insert_fx. sideEffect: as above. */
  OUTPUT_INSERT_FX_MIX: { id: 671, encoding: "insertFx", sideEffect: "converge", resets: "insertFx" },
  /** MIX bus insert FX ON/OFF (L/R-linked; bypass, auto-engaged on selection — see INSERT_FX_ON). */
  OUTPUT_INSERT_FX_ON_MIX: { id: 670, encoding: "bool" },
  // Analog mic-strip toggles (CH1-4 only).
  /** Input channel +48V phantom power. */
  PHANTOM: { id: 0, encoding: "bool" },
  /** Input channel phase / polarity invert (Ф), mono mic channels. */
  PHASE: { id: 24, encoding: "bool" },
  // Stereo channels invert L/R independently, indexed by stereo position.
  /** Stereo channel L-side polarity invert. */
  PHASE_L: { id: 211, encoding: "bool" },
  /** Stereo channel R-side polarity invert. */
  PHASE_R: { id: 212, encoding: "bool" },
  /** Input channel Clip Safe (auto head-amp clip protection). */
  CLIP_SAFE: { id: 5, encoding: "bool" },
  /** Input jack Hi-Z (high-impedance instrument input; only the jacks `HI_Z_JACKS` names per model). */
  HI_Z: { id: 6, encoding: "bool" },
  /** Input channel head-amp (HA) gain (-8 … +70 dB). */
  HA_GAIN: { id: 1, encoding: "gain", follow: "direct" },
  /** D.Gain of a digital input source (±24 dB). Named by AUX IN's id; the other sources
   *  (D_GAIN_SOURCES) are written under the same name at their own ids. The unit
   *  announces nothing when its own panel moves one. */
  D_GAIN: { id: 9, encoding: "gain" },
  /** Output (mix) fader level. */
  OUT_FADER: { id: 674, encoding: "level", follow: "direct" },
  /** MIX bus master balance (676, fader+2, parallel to STEREO_MASTER_BAL 583). The
   *  bus output's L/R balance; ±63, default 0. L/R-linked per stereo MIX (MIX1 [0,1]
   *  / MIX2 [2,3]); MIX1's balance is 676:0:0/0:1. The device keeps the BALANCE
   *  label even under Pan Link. */
  OUT_MASTER_BAL: { id: 676, encoding: "pan", follow: "direct" },
  /** MIX bus BUS Type: 0 = VARI (variable per-send level) / 1 = FIXED. L/R-linked
   *  (written to both out instances); MIX1 to FIXED is 0 → 1.
   *
   *  Writing it resets the whole send bank into that MIX on the device: every source's
   *  send level drops to -∞, and every send ON goes to the side the written type sets —
   *  off for FIXED, on for VARI. Writing it BACK therefore restores neither: the levels
   *  stay at -∞ and a send that was off comes back on. So the plan's values have to be
   *  pushed after it, which is what "converge" does. The unit takes them under FIXED as
   *  well as VARI — the ON acts there and the level is accepted and read back, so the
   *  round repairs the bank in either direction rather than fighting the device. Under
   *  FIXED the stored level does not reach the audio: the send runs at the fixed level.
   *  The console goes on showing the stored level and stops it being edited; the
   *  connection panel drops the field.
   *
   *  This completes the set `prepare.ts`'s SKIP list already names as the structural
   *  selectors whose change resets a bank: compEqType, stereoLink, panBal all declared
   *  it and this one did not, which is the whole reason the divergence was silent. */
  BUS_TYPE: { id: 587, encoding: "enum", sideEffect: "converge" },
  /** MIX bus master ON (675, fader+1, parallel to STEREO_MASTER_ON 582). L/R-linked
   *  per stereo MIX (MIX1 [0,1] / MIX2 [2,3]); default 1. Independent of the MIX →
   *  STEREO "TO ST" send. A device-side MIX2 OFF lands on 675. */
  OUT_MASTER_ON: { id: 675, encoding: "bool", follow: "direct" },
  /** MIX 1/2 → STEREO "TO ST" send ON/OFF. Per stereo MIX, addressed at the bus's
   *  L instance (MIX1 = 0, MIX2 = 2); not L/R-linked. Default 0 (off), 1 = on: MIX1
   *  at 677:0:0, MIX2 at 677:0:2, and a device-side switch is announced there.
   *  Held in the MIX → STEREO connection's params.on, not a node param. */
  TO_ST: { id: 677, encoding: "bool", follow: "direct" },
  /** MIX bus Pan Link: each send's pan follows its source's own PAN / BAL. The unit's own screen
   *  offers it under VARI only and turns it off when BUS Type goes to FIXED; over the control
   *  link it is taken under FIXED as well and kept through a return to VARI, and the plan's
   *  value is written whatever the BUS Type.
   *  Per stereo MIX, at the bus's L instance (MIX1 = 0, MIX2 = 2). Default 0 (off), 1 = on:
   *  MIX1 at 589:0:0, MIX2 at 589:0:2.
   *
   *  Turning it on makes the unit rewrite every send pan into that MIX to its source's PAN /
   *  BAL, and turning it off leaves them there, neither announced. translate.ts writes no send
   *  pan into a linked MIX, and the plan keeps its send pans at the sources' pans on either edge
   *  and while a source moves (routing.ts sendPansToSources / alignLinkedSendPans). */
  PAN_LINK: { id: 589, encoding: "bool", follow: "direct" },
  /** Signal Type stereo link for a MONO IN pair (1 = STEREO, 0 = MONO x2). Written
   *  to BOTH channels of the pair at their input indices. Enabling it resets the
   *  secondary channel's whole state on the device (it is copied from the primary),
   *  so live must converge. A switch is announced on both members together (CH1 /
   *  CH2: 23:0:0 and 23:0:1). */
  SIGNAL_TYPE: { id: 23, encoding: "bool", sideEffect: "converge" },
  /** PAN / BAL mode for a STEREO-linked MONO IN pair (0 = PAN, 1 = BAL), at the
   *  pair's primary channel input index. Switching mode rewrites the pair's pan
   *  values on the device, so live must converge. A switch is announced at the
   *  primary's index (CH1/CH2 pair BAL → PAN: 891:0:0 = 0).
   *  translate.ts emits this ahead of CH_PAN and the send pans, so the same flush
   *  already re-sends every pan the switch slammed: the converge is now a net for a
   *  side effect reaching further than is known, not the repair the pans rely on. It
   *  stays until the PAN-ward side effect is known in full. */
  PAN_BAL: { id: 891, encoding: "enum", sideEffect: "converge" },
  /** SSMCS Sweet Spot Data preset index (MONO IN, SSMCS mode), at the channel input
   *  index. A 4-digit zero-padded STRING ("0001".."0034"; "0035"+ clamps to "0001"), so it
   *  rides the string-write path (vd_set_str / vd_get_str) rather than the numeric one.
   *  For example, 91:0:0 = "0001".
   *
   *  A `"refetch"` head, and the first one on the string path. Selecting a preset recomputes
   *  the strip: a preset write announces the seventeen addresses `drives` names below, and its
   *  own address IS announced FIRST — ahead of them with none in between — so the settle
   *  boundary every other refetch head ends on works here unchanged.
   *
   *  `drives` is the same seventeen `SSMCS_MORPHING` drives and NOT `93`. The announcement is
   *  block-wise, so `93` arrives with the burst whatever it holds. A preset leaves Morphing
   *  where it was: the `93` it announces carries the value Morphing already had, and from a
   *  Morphing of 0 that same-value announcement reads like a reset.
   *
   *  Without the declaration the plan is not left unrepaired — device-follow takes the changed
   *  dependents and reconciles (follow.ts) — but a converge running before that reconcile
   *  reads a plan still holding pre-preset values and writes them back, undoing the preset.
   *  That race is what the declaration closes, the same way `SSMCS_MORPHING`'s does. */
  SWEET_SPOT_DATA: {
    id: 91,
    encoding: "raw",
    sideEffect: "refetch",
    drives: SSMCS_STRIP_DRIVEN,
  },
  // CH → MIX/FX bus send. The actual ids are computed per channel/bus in
  // translate.ts; these anchors are the MIX1 mono slot and only name the command
  // + encoding.
  /** CH → bus send level. */
  SEND_LEVEL: { id: 146, encoding: "level" },
  /** CH → bus send pan (MIX only). */
  SEND_PAN: { id: 147, encoding: "pan" },
  /** CH → bus send ON. */
  SEND_ON: { id: 148, encoding: "bool" },
  /** CH → MIX send PRE/POST tap (single; 1 = PRE). */
  SEND_TAP: { id: 151, encoding: "bool" },
  /** Output (mix) EQ ON. */
  OUT_EQ_ON: { id: 591, encoding: "bool" },
  /** STEREO master EQ ON (single). */
  STEREO_EQ_ON: { id: 498, encoding: "bool" },
  // Flex12GEQ (System V1.5) on the output buses. STEREO's numbers carry L / R as y 0 / 1; a MIX's
  // carry the out axis (MIX 1 = 0 / 1, MIX 2 = 2 / 3), and its bands are one param each, 638 + band.
  // STEREO's bands are one param with the band on x, and the link takes a write only at x 0: the
  // others are read and followed, never written (`geqBandWritable`).
  /** STEREO EQ Type: 0 = 4band PEQ, 2 = Flex12GEQ. Switching to Flex12GEQ turns EQ ON (498) on;
   *  the converge puts the plan's EQ ON back. */
  STEREO_EQ_TYPE: { id: 497, encoding: "enum", sideEffect: "converge" },
  /** MIX EQ Type, L / R together. Switching to Flex12GEQ turns EQ ON (591) on and the GEQ Link
   *  (637) off; the converge puts the plan's back. */
  OUT_EQ_TYPE: { id: 590, encoding: "enum", sideEffect: "converge" },
  /** STEREO [GEQ] button, per side. */
  STEREO_GEQ_ON: { id: 543, encoding: "bool" },
  /** MIX [GEQ] button, per side. */
  OUT_GEQ_ON: { id: 636, encoding: "bool" },
  /** STEREO GEQ Link (0 off / 1 L → R / 2 R → L), both sides together. Turning it on copies the
   *  source side's bands and limit; the plan makes the same copy at the edit (core/geq.ts). */
  STEREO_GEQ_LINK: { id: 544, encoding: "enum" },
  /** MIX GEQ Link, as STEREO's. */
  OUT_GEQ_LINK: { id: 637, encoding: "enum" },
  /** STEREO GEQ Limit, per side (0 ±15 / 1 ±12 / 2 ±6 / 3 -24 dB). Narrowing it pulls the bands into
   *  the range; the plan makes the same clamp at the edit. */
  STEREO_GEQ_LIMIT: { id: 893, encoding: "enum" },
  /** MIX GEQ Limit, per side. */
  OUT_GEQ_LIMIT: { id: 894, encoding: "enum" },
  /** STEREO GEQ band gain, centi-dB, band on x (0 = 20 Hz … 30 = 20 kHz). Only x 0 takes a write. */
  STEREO_GEQ_BAND: { id: 545, encoding: "centiDb" },
  /** MIX GEQ band gain, centi-dB: band x is param 638 + x. This names the anchor (20 Hz). */
  OUT_GEQ_BAND: { id: 638, encoding: "centiDb" },
  // Output 4-band PEQ band values. The per-band/per-bus ids are computed in
  // translate.ts (outputEq); these anchors are the STEREO LOW band and only name
  // the command + encoding.
  /** Output PEQ band ON. */
  EQ_BAND_ON: { id: 503, encoding: "bool" },
  /** Output PEQ band filter type (LOW / HIGH bands only). Not a sideEffect: on every EQ
   *  instance (mono CH 44, stereo CH 213, MIX 591, STEREO 498), retyping either band that
   *  owns a type slot moves the type param alone and leaves the band's other slots as
   *  they were. It was flagged on the assumption that retyping a band resets its other
   *  slots. */
  EQ_BAND_TYPE: { id: 504, encoding: "enum" },
  /** Output PEQ band Q. */
  EQ_BAND_Q: { id: 505, encoding: "q" },
  /** Output PEQ band frequency. */
  EQ_BAND_FREQ: { id: 506, encoding: "eqFreq" },
  /** Output PEQ band gain. */
  EQ_BAND_GAIN: { id: 507, encoding: "eqGain" },
  // EQ 1-knob: ON / TYPE / LEVEL sit 2 / 3 / 4 params after each EQ-ON anchor
  // (mono 44, stereo 213, output STEREO 498, output MIX 591); the per-instance ids
  // are computed in translate.ts (eqOneKnob). These mono anchors only name the
  // command + encoding.
  // All three recompute the 4-band PEQ on the device. That is a "refetch", not a
  // "converge": the plan does not author those band values while 1-knob is on (translate
  // skips them), so there is nothing to push back — what is needed is to read what the
  // unit computed, or the response curve drawn from the plan stays on the manual curve
  // the operator last authored. The band addresses are not in the notify registration
  // either (the plan stops emitting them), so nothing announces the recomputation.
  /** EQ 1-knob ON (1 = on). */
  EQ_ONE_KNOB_ON: { id: 46, encoding: "bool", sideEffect: "refetch" },
  /** EQ 1-knob preset type (0 Intensity / 1 Vocal / 2 Loudness). */
  EQ_ONE_KNOB_TYPE: { id: 47, encoding: "enum", sideEffect: "refetch" },
  /** EQ 1-knob effect depth (0 … 100 %, raw). The unit computes the bands from the base curve
   *  only on a Level that changes: written at the value it holds, it moves nothing. */
  EQ_ONE_KNOB_LEVEL: { id: 48, encoding: "raw", sideEffect: "refetch" },
  /** EQ 1-knob base curve, one band's gain: a second 4-band bank 25 params after the EQ-ON anchor,
   *  laid out as the bands in effect are, whose gains an Intensity Level scales. A write moves
   *  nothing else but, on a MIX, the same gain of its other side, and the bands in effect follow it at the next Level that changes. The per-band /
   *  per-instance ids are computed in translate.ts (eqOneKnob); this names the mono LOW band. */
  EQ_ONE_KNOB_BASE_GAIN: { id: 73, encoding: "eqGain" },
  /** Monitor output ON (y = monitor 0..3): the MONITOR screen [ON] button toggles
   *  723 on the touched monitor's slot only. */
  MONITOR_ON: { id: 723, encoding: "bool", follow: "direct", sceneExternal: true },
  /** Monitor level (y = monitor 0..3). Wider -96 dB floor than the fader. */
  MONITOR_LEVEL: { id: 724, encoding: "level", follow: "direct", sceneExternal: true },
  /** PHONES output level (y0 = PHONES 1, y1 = PHONES 2): the unit-less 0.0..10.0
   *  scale of the Phones menu (NOT dB). */
  PHONES_LEVEL: { id: 725, encoding: "phonesLevel", follow: "direct", sceneExternal: true },
  /** STEREO master fader (y = 0, level down to -∞). */
  STEREO_MASTER_FADER: { id: 581, encoding: "level", follow: "direct" },
  /** STEREO master ON (y = 0). */
  STEREO_MASTER_ON: { id: 582, encoding: "bool", follow: "direct" },
  /** STEREO master balance (y = 0): the STEREO output's L/R balance, ±63, default 0.
   *  Parallel to the fader (581) / ON (582) block, at 583:0:0; positive = R. */
  STEREO_MASTER_BAL: { id: 583, encoding: "pan", follow: "direct" },
  /** FX channel ON (y = FX1 0 / FX2 1). The FX channel reuses the input
   *  channel-strip layout one block earlier (139 fader / 140 ON / 141 pan ↔
   *  337 / 338 / 339); FX1 and FX2 hold independent states. */
  FX_CHANNEL_ON: { id: 338, encoding: "bool", follow: "direct" },
  /** FX channel master fader = the fixed FX channel → STEREO send level (the FX
   *  channel's main path, mirroring CH_FADER for channels). y = FX1 0 / FX2 1. */
  FX_CHANNEL_FADER: { id: 337, encoding: "level", follow: "direct" },
  /** FX channel balance = the fixed FX channel → STEREO send pan. y = FX1 0 / FX2 1. */
  FX_CHANNEL_BAL: { id: 339, encoding: "pan", follow: "direct" },
  /** FX channel EFFECT TYPE selector (anchor = FX1 679; FX2 683). Writing it makes
   *  the device repopulate the effect parameter array with that effect's defaults,
   *  so it is a sideEffect (live converges + re-reads). Per-FX id resolved in
   *  translate.ts; values are the fx1_insert_fx / fx2_insert_fx enums. */
  FX_EFFECT_TYPE: { id: 679, encoding: "enum", sideEffect: "converge", resets: "fx" },
  /** FX channel effect parameter array (anchor = FX1 681; FX2 685). Addressed by
   *  SLOT on the y axis (not an instance); slot meaning depends on the effect type.
   *  Raw broker integers (see control/fx-effect.ts). Per-FX id + slot resolved in
   *  translate.ts. */
  FX_EFFECT_PARAM: { id: 681, encoding: "raw" },
  /** Insert-FX effect parameter array (anchor = Guitar engine 697; the actual
   *  engine 689/693/697/701 is resolved per effect family in translate.ts).
   *  Addressed by SLOT on the y axis; raw broker integers, which
   *  control/insert-fx-effect.ts maps to what the unit displays. */
  INSERT_FX_EFFECT: { id: 697, encoding: "raw" },
  /**
   * The two engine slots that are CONTROLS over the rest of the array rather than values
   * in it — the multi-band compressor's 1-knob (its switch and its level) and Pitch Fix's
   * MIDI Control. Same array and same encoding as INSERT_FX_EFFECT; a separate name
   * because a name is what carries the side effect.
   *
   * `refetch` rather than `converge`: writing either makes the UNIT recompute slots the
   * plan only mirrors — eighteen of them for the 1-knob, the scale and the twelve-note mask
   * for MIDI Control — so the owner node is read back instead of being pushed. Pushing
   * would put the pre-change values over what the unit just derived, and the writer
   * suppresses those slots for exactly that reason; without the read, the plan keeps its
   * stale copy, shows it on the screen and sends it the moment the control is switched off.
   * This is the treatment COMP_ONE_KNOB already has, for the same shape of control.
   *
   * The id is the guitar engine, as the anchor above: the engine a command carries is
   * resolved per family and passed explicitly.
   */
  INSERT_FX_DRIVER: { id: 697, encoding: "raw", sideEffect: "refetch" },
  /** Input source select for MONO CH1-4 (y = physical input slot 0..3). Raw input
   *  port ref. Param 22 only covers the mono slots; the device returns NONE for
   *  slots 4..11, so stereo channels use the separate 209/210 pair below. */
  INPUT_SOURCE: { id: 22, encoding: "portRef" },
  /** Stereo channel input source L / R (y = stereo pair index 0..3). Raw input
   *  port ref in the same physical-input namespace as param 22 (on a URX44V:
   *  CH5/6 = AUX 256/257, CH7/8 = USB MAIN A 512/513, CH9/10 = USB MAIN B
   *  514/515, CH11/12 = USB MAIN C 516/517). */
  STEREO_INPUT_SOURCE_L: { id: 209, encoding: "portRef" },
  STEREO_INPUT_SOURCE_R: { id: 210, encoding: "portRef" },
  /** Ducker key source (y = stereo index). Raw port ref: channel slot or bus. */
  DUCKER_SRC: { id: 259, encoding: "portRef" },
  /** Monitor source select L/R (y = monitor 0..1). Raw bus port ref. */
  MONITOR_SRC_L: { id: 719, encoding: "portRef", sceneExternal: true },
  MONITOR_SRC_R: { id: 720, encoding: "portRef", sceneExternal: true },
  /** Monitor CUE interrupt (default on) / MONO (default off), y = monitor 0..1. */
  MONITOR_CUE_INTERRUPT: { id: 721, encoding: "bool", sceneExternal: true },
  MONITOR_MONO: { id: 722, encoding: "bool", sceneExternal: true },
  /** Analog output patch source L/R (y = 0/1). Raw bus port ref. */
  OUT_PATCH_MAIN: { id: 730, encoding: "portRef" },
  OUT_PATCH_LINE: { id: 731, encoding: "portRef" },
  /** Streaming source select L/R (y = 0). Tagged port ref (0x80000000 | port). The unit's list
   *  offers STEREO / MIX 1 / MIX 2 and no None, so the emit never sends NONE to both halves here —
   *  only to a half a plan holding the halves apart (`lanes`) leaves empty, as the unit held it. */
  STREAM_SRC_L: { id: 705, encoding: "portRefTagged" },
  STREAM_SRC_R: { id: 706, encoding: "portRefTagged" },
  /** USB output source select (y = 0 and 1, the L/R pair). Raw port ref: one bus
   *  or channel per out, or a MONO IN pair written L = the primary's input slot, R =
   *  the partner's. The device allocates 2 slots per selector and both are written
   *  (ROUTING_SELECTORS in translate.ts). */
  USB_OUT_SRC_A: { id: 732, encoding: "portRef" },
  USB_OUT_SRC_B: { id: 733, encoding: "portRef" },
  USB_OUT_SRC_C: { id: 734, encoding: "portRef" },
  USB_OUT_SRC_SUB: { id: 735, encoding: "portRef" },
  /** Oscillator generator (global). Level is centi-dB (-96..0); freq is Hz×10. */
  OSC_ON: { id: 710, encoding: "bool", follow: "direct", sceneExternal: true },
  OSC_LEVEL: { id: 711, encoding: "centiDb", follow: "direct", sceneExternal: true },
  OSC_MODE: { id: 712, encoding: "enum", sceneExternal: true },
  OSC_FREQ: { id: 713, encoding: "eqFreq", sceneExternal: true },
  /** Oscillator Burst Noise width (length of noise; Burst mode only). Plan holds
   *  seconds 0.1..10, broker raw is ms (= seconds ×1000, 100..10000): 0.1 s →
   *  0.2 s is 100 → 200. */
  OSC_BURST_WIDTH: { id: 714, encoding: "burstWidth", sceneExternal: true },
  /** Oscillator Burst Noise interval (noise cycle, seconds; Burst mode only). Raw
   *  1..30, no scaling (1 s → 2 s is 1 → 2). */
  OSC_BURST_INTERVAL: { id: 715, encoding: "raw", sceneExternal: true },
  /** Oscillator → bus assign on/off (per output channel). STEREO 716[L0,R1],
   *  MIX 717[MIX1 L0/R1, MIX2 L2/R3], FX 718[FX1 0, FX2 1]. */
  OSC_ASSIGN_STEREO: { id: 716, encoding: "bool", sceneExternal: true },
  OSC_ASSIGN_MIX: { id: 717, encoding: "bool", sceneExternal: true },
  OSC_ASSIGN_FX: { id: 718, encoding: "bool", sceneExternal: true },
  // CH SETTING color (the node's top accent cap). The broker stores a palette
  // index (see COLOR_PALETTE), mirrored across separate params per node kind.
  // Input channels use param 20 at the input slot index; the MIX/STEREO buses
  // their own params at the fixed instances in translate.ts (colorControl). raw =
  // pass the palette index straight through.
  /** Mono input channel color (palette index), y = physical input slot 0..3. */
  CH_COLOR: { id: 20, encoding: "raw" },
  /** Stereo input channel color (palette index), y = stereo index 0..3. Stereo
   *  channels carry their CH SETTING on the stereo block, not the input slot. */
  STEREO_CH_COLOR: { id: 208, encoding: "raw" },
  /** MIX bus color (palette index), y = L/R-linked out instances. */
  MIX_COLOR: { id: 586, encoding: "raw" },
  /** STEREO master color (palette index), y = 0. */
  STEREO_COLOR: { id: 496, encoding: "raw" },
  /** FX bus color (palette index): FX1 = y0, FX2 = y1 (mono, no L/R mirror). */
  FX_COLOR: { id: 335, encoding: "raw" },
  /** STREAMING bus color (palette index). The device allocates 8 slots and mirrors
   *  the value across all of them; the app writes the L/R pair 0/1. */
  STREAM_COLOR: { id: 704, encoding: "raw" },
  /** STREAMING DELAY (the bus.stream node, y = 0): on/off, time (ms×100,
   *  1.00..1000.00 ms), frame rate (enum 0..7). A scene keeps the switch and the
   *  time and leaves the frame rate out. */
  STREAM_DELAY_ON: { id: 707, encoding: "bool" },
  STREAM_DELAY_TIME: { id: 708, encoding: "delayTime" },
  STREAM_DELAY_FRAME_RATE: { id: 830, encoding: "enum", sceneExternal: true },
  /** Mixer DSP / USB streaming sample rate (global, y0): raw Hz. Writing it
   *  re-clocks the hardware. 843 mirrors it read-only and auto-follows, so only
   *  766 is written. Not in /vd/synchronize|device|setup — a /vd/parameters
   *  value. Re-clocking re-negotiates the USB audio stream (audio glitches), so
   *  this is an explicit edit, never perturbed by self-test (plan.sampleRate is a
   *  top-level scalar, outside the perturb walk over nodeParams/connections). */
  SAMPLE_RATE: { id: 766, encoding: "raw", sceneExternal: true },
  /** SETUP > Follow USB (global, y0): when ON the device slaves its clock to the
   *  USB host, so a 766 write is accepted and re-clocks but is dragged back to the
   *  host's rate shortly after (the LCD shows the switch, then the rate reverts).
   *  Factory default ON. Readable and writable in both directions. Deliberately
   *  NOT part of the plan or planToCommands: it is a device-side clock policy, not
   *  a routing choice, and emitting it would make every Live-sync flush re-assert
   *  it. The write path reads it as a pre-check and the badge writes it with a
   *  single vdSet. */
  FOLLOW_USB: { id: 848, encoding: "bool", sceneExternal: true, planExternal: true },
  /** The unit's LCD selection (global, y0): the element its selection frame is on, packed
   *  `(block << 8) | index` — block 1 the stereo channels, whose index is 2 × the channel's
   *  stereo position plus 1 while its R side is shown. Readable and writable: a write moves
   *  the frame and, for a stereo channel, the side its screens show. The unit announces a
   *  change only for the element it has selected. UI state rather than a setting, so never
   *  part of the plan; the live session reads and writes it directly (`lcd-selection.ts`). */
  LCD_SELECTION: { id: 762, encoding: "raw", sceneExternal: true, planExternal: true },
  /** The destination HOME's [Sends] tab shows (global, y0), packed `(kind << 4) | position` —
   *  kind 0 STEREO, 1 FX (FX 1 = 16, FX 2 = 17), 2 MIX (MIX 1 = 32, MIX 2 = 34). Readable and
   *  writable, announced on every change made on the panel or over the link. Above 96 kHz the
   *  unit moves FX 2 to FX 1 without announcing it, and takes a write of FX 2 that its own list
   *  does not offer. UI state rather than a setting, so never part of the plan; the live session
   *  reads and writes it directly (`sends-target.ts`). */
  SENDS_TARGET: { id: 763, encoding: "raw", sceneExternal: true, planExternal: true },
  /** [CUE] of each strip, 0 / 1: mono CH (y = the channel's input index), stereo CH (y = its
   *  stereo position), FX channel (FX1 y0 / FX2 y1), STEREO (y0 alone), MIX (MIX1 y0 / MIX2 y2;
   *  the unit sets y1 / y3 with it) and STREAMING (y0; the unit sets y1 with it). The first three
   *  are the INPUT group and the last three the OUTPUT group: a cue in one group clears every cue
   *  of the other without announcing the cleared flags. A STEREO-linked mono pair shares one
   *  flag between its members. Cleared at power-off and kept in no scene or settings file, so
   *  never part of the plan; the live session reads and writes them directly (`cue.ts`). */
  CUE_MONO: { id: 138, encoding: "bool", sceneExternal: true, planExternal: true },
  CUE_STEREO_CH: { id: 265, encoding: "bool", sceneExternal: true, planExternal: true },
  CUE_FX: { id: 336, encoding: "bool", sceneExternal: true, planExternal: true },
  CUE_STEREO: { id: 580, encoding: "bool", sceneExternal: true, planExternal: true },
  CUE_MIX: { id: 673, encoding: "bool", sceneExternal: true, planExternal: true },
  CUE_STREAMING: { id: 709, encoding: "bool", sceneExternal: true, planExternal: true },
  /** [CUE Mode] of the MONITOR screen, System firmware V1.5: 0 = Mix CUE (the cues of a group
   *  add up), 1 = Last CUE (a cue turned on replaces the other cues of its group). Device-wide —
   *  the unit keeps it in its settings file and in no scene — and a switch, on the panel or over
   *  the link, turns every cue off without announcing the cleared flags. Like the flags it
   *  governs it is state of the live session rather than of a plan (`cue.ts`). */
  CUE_MODE: { id: 897, encoding: "bool", sceneExternal: true, planExternal: true },
  /** [Console Lock], System firmware V1.5: 0 = unlocked, 1 = locked. A lock or an unlock on the
   *  unit's panel is announced. The unit still takes writes over the link while it is locked, so
   *  the app holds its own writes back (`console-lock.ts`). Read only: the app never writes it —
   *  a 0 written over the link unlocks the unit whatever password is set. The password beside it
   *  (896) is stored as plain text and is never read. */
  CONSOLE_LOCK: { id: 895, encoding: "bool", sceneExternal: true, planExternal: true },
  /** SCENE > [Recall Safe], System firmware V1.5: one pair of addresses per row of the Input and
   *  Output tabs, at the instance the row's strip takes (a mono channel's input index, a stereo
   *  channel's stereo position, FX 1 y0 / FX 2 y1, MIX 1 y0 / MIX 2 y2, STEREO and STREAMING y0).
   *  The first of a pair is the row's [Safe], 0 / 1: announced on a press on the unit's panel, and
   *  refused over the link (the unit answers its range as 0..0 and a write with 400), so read for
   *  the SIM view and never written. The second is the row's selection of parameters, one bit field
   *  per column (`recall-safe.ts`): announced on every change, on the panel or over the link, and
   *  written by the live session from the SIM view. The unit keeps both for itself as a whole — the
   *  settings file carries them outside every scene — so they are never part of the plan. Incoming
   *  Sends and the Others tab have no address of the link that has been found. */
  RECALL_SAFE_MONO: { id: 744, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_MONO_SELECT: { id: 745, encoding: "raw", sceneExternal: true, planExternal: true },
  RECALL_SAFE_STEREO_CH: { id: 746, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_STEREO_CH_SELECT: { id: 747, encoding: "raw", sceneExternal: true, planExternal: true },
  RECALL_SAFE_FX: { id: 748, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_FX_SELECT: { id: 749, encoding: "raw", sceneExternal: true, planExternal: true },
  RECALL_SAFE_STEREO: { id: 752, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_STEREO_SELECT: { id: 753, encoding: "raw", sceneExternal: true, planExternal: true },
  RECALL_SAFE_MIX: { id: 754, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_MIX_SELECT: { id: 755, encoding: "raw", sceneExternal: true, planExternal: true },
  RECALL_SAFE_STREAMING: { id: 756, encoding: "raw", planExternal: true, readOnly: true },
  RECALL_SAFE_STREAMING_SELECT: { id: 757, encoding: "raw", sceneExternal: true, planExternal: true },
  /** microSD Rec per-track record-source assign (y = track 0..15). Raw port ref in
   *  the bus/channel namespace (CH n = its input slot, STEREO = 256/257, MIX1 =
   *  288/289, MIX2 = 290/291, none = the uint32 sentinel). Writable + readable.
   *  Each stereo pair fills two adjacent tracks (L then R). */
  SD_REC_SOURCE: { id: 736, encoding: "portRef", sceneExternal: true },
  /** microSD Rec Track Count (y = 0): how many tracks record, raw = tracks / 2
   *  (raw 1..8 = 2..16). Read back, never emitted — not because the write is
   *  ignored (it is not: raw 0 reaches the unit and leaves its Track Count screen
   *  with nothing selected) but because of the range. The dump mislabels it
   *  onoff / min 0 / max 1 while the live value goes to 8, and the broker
   *  enforces that wrong max: raw 2, 4 and 8 are refused with 400. The only
   *  reachable settings are raw 1 (two tracks) and the meaningless raw 0, so a
   *  write could only ever lower the unit to two tracks and could not raise it
   *  again — the front panel would have to. */
  SD_REC_TRACK_COUNT: { id: 839, encoding: "raw", sceneExternal: true },
  /** microSD recorder state (y = 0): 0 stopped, 1 playing, 2 paused, 3 recording, 4 in record
   *  standby, 5 recording paused; a playback's changes are announced. Read only — the app never
   *  writes it. While it is not 0 the unit's SETUP > GENERAL keeps [Sampling Frequency] out of
   *  reach, and a 766 written then is still taken (a playback ends), so a rate write first asks
   *  this. */
  SD_PLAYBACK: { id: 836, encoding: "raw", planExternal: true },

  // ---- SETUP > GENERAL: device-wide utility settings -----------------------
  // These are catalogued here because PARAMS is the one place an address may be
  // written down, but NONE of them is emitted by planToCommands or read by
  // readback. They belong to the unit, not to a routing plan: a plan travels
  // between units as a file, a recent-files entry and a share URL, and writing
  // one absolutely would push the author's screen brightness, menu language,
  // power-off timer and knob assignments onto someone else's hardware. They also
  // sit outside the self-test's perturbation walk, which nudges scalars by +1 —
  // brightness 10 and the auto-power-off timer are exactly the values that must
  // not be nudged. core/control/device-setup.ts owns reading and writing them,
  // through the Follow USB (848) shape: bare vdGet / vdSet, no diff engine.
  /** SETUP > Brightness > Screen (global, y0): raw 0..10, 1:1 with the readout. 0 is
   *  a real setting the unit holds; the floor the app writes is BRIGHTNESS_MIN in
   *  device-setup.ts. */
  BRIGHTNESS: { id: 758, encoding: "raw", sceneExternal: true, planExternal: true },
  /** SETUP > Power Management > Auto Power Off [Enable] (global, y0). Factory ON on
   *  the URX44V and OFF on the URX22; the dump's default_value is 0. */
  AUTO_POWER_OFF: { id: 760, encoding: "bool", sceneExternal: true, planExternal: true },
  /** Auto Power Off [Time] (global, y0): raw minutes, 2..20, default 20. The dump's
   *  max is 255, which the unit's own knob never reaches. */
  AUTO_POWER_OFF_TIME: { id: 761, encoding: "raw", sceneExternal: true, planExternal: true },
  /** SETUP > Peripheral > HDMI > HDCP [Enable] (global, y0). URX44V only. */
  HDMI_HDCP: { id: 767, encoding: "bool", sceneExternal: true, planExternal: true },
  /** SETUP > Peripheral > HDMI > [Input Audio Channels] (global, y0):
   *  0 = 2 Channels (48 kHz ceiling), 1 = Multi Channels (up to 192 kHz / 8 ch,
   *  down-mixed to stereo inside the mixer). URX44V only. This setting — not the
   *  incoming signal — is what moves the HDMI rate ceiling. */
  HDMI_INPUT_CHANNELS: { id: 768, encoding: "enum", sceneExternal: true, planExternal: true },
  /** SETUP > User Defined Knobs (y = bank 0..3 × knob A..D, i.e. 0..15): the
   *  Function / Parameter 1 / Parameter 2 triple, as strings. The device performs
   *  no validation — it stores whatever is written, verbatim — so the writer owns
   *  the exact user-guide spelling, and the three are always written together. */
  /** SETUP > User Defined Knobs: the bank the unit is on (global, y0), raw 0..3 =
   *  banks 1..4. The unit's own bank switch moves it and nothing else. Read so the
   *  screen opens on that bank; never written. */
  UDK_BANK: { id: 769, encoding: "raw", planExternal: true, readOnly: true },
  UDK_FUNCTION: { id: 770, encoding: "raw", sceneExternal: true, planExternal: true },
  UDK_PARAM1: { id: 771, encoding: "raw", sceneExternal: true, planExternal: true },
  UDK_PARAM2: { id: 772, encoding: "raw", sceneExternal: true, planExternal: true },
  /** SETUP > Date/Time > [Display Format] Date (global, y0): 0 = MM/DD/YYYY,
   *  1 = DD/MM/YYYY, 2 = YYYY/MM/DD. URX44V and URX44 (the URX22 has no
   *  Date/Time menu — it has no microSD recorder for the clock to stamp). */
  DATE_FORMAT: { id: 787, encoding: "enum", sceneExternal: true, planExternal: true },
  /** [Display Format] Time (global, y0): 0 = 24h, 1 = 12h. */
  TIME_FORMAT: { id: 788, encoding: "enum", sceneExternal: true, planExternal: true },
  /** SETUP > Date/Time > [Time Zone] (global, y0): an index into the unit's city
   *  list (see control/timezones.ts). The broker stores an out-of-range index
   *  verbatim instead of clamping, so the app is what keeps the value in range.
   *  785 holds the city name for the panel but is a display mirror the panel alone
   *  updates — never write it, and never read it back to confirm a write. */
  TIME_ZONE: { id: 831, encoding: "raw", sceneExternal: true, planExternal: true },
  /** SETUP > Language (global, y0): 0 = English, 1 = Japanese, 2 = Chinese
   *  (Simplified). The value sticks immediately, but the unit's own screen may not
   *  repaint in the new language until Language is touched on the panel once. */
  DEVICE_LANGUAGE: { id: 795, encoding: "enum", sceneExternal: true, planExternal: true },
  /** SETUP > Peripheral > USB Main > [Generic Driver Audio Channel Suppression]
   *  (global, y0): 0 = None, 1 = 2 Channels (limits a generic-driver host such as
   *  an iPad to 2 in / 2 out). */
  USB_SUPPRESSION: { id: 812, encoding: "enum", sceneExternal: true, planExternal: true },
  /** SETUP > [Operation Mode] (global, y0): 0 = Standard, 1 = Simple. The unit announces a
   *  change. Read for the SIM view; never written. */
  OPERATION_MODE: { id: 817, encoding: "raw", planExternal: true, readOnly: true },
  /** DAW Integration (global, y0): 0 while no compatible software (Cubase, Nuendo, MixKey) holds
   *  the unit, non-zero while one does. SETUP > [Software Integration] is usable on the unit only
   *  while it is non-zero. The unit announces a change. Read for the SIM view; never written. */
  DAW_INTEGRATION: { id: 816, encoding: "raw", planExternal: true, readOnly: true },
  /** microSD card presence (global, y0): 1 while a card is in the slot, 0 with none. The unit
   *  announces an insertion and a removal. Read for the SIM view; never written. */
  SD_CARD: { id: 837, encoding: "raw", planExternal: true, readOnly: true },
  /** The unit's current scene (781), which a Recall and a Store move, and the row its SCENE LIST
   *  cursor stands on (863) (global, y0), in one encoding: a user scene n is n - 1, 00 Initial Data
   *  0x8000, a preset Pn 0x8000 + n. The unit announces both. Read for the SIM view; never written. */
  CURRENT_SCENE: { id: 781, encoding: "raw", planExternal: true, readOnly: true },
  SCENE_CURSOR: { id: 863, encoding: "raw", planExternal: true, readOnly: true },
  /** SETUP > Software Integration > Post Fader Send for FX (global, y0): the MIX bus FX 1 (879) and
   *  FX 2 (880) are fed from post-fader during DAW Integration — 288 = MIX 1, 290 = MIX 2. Readable
   *  and writable, announced on every change. A setting rather than a routing choice, so never part
   *  of the plan; the live session reads and writes them directly (`daw-integration.ts`). */
  POST_FADER_SEND_FX1: { id: 879, encoding: "raw", sceneExternal: true, planExternal: true },
  POST_FADER_SEND_FX2: { id: 880, encoding: "raw", sceneExternal: true, planExternal: true },
  /** Whether a MIC/LINE jack's Clip Safe is holding its gain down (y = jack 0..), the state its
   *  [Clip Safe] is lit orange for. The unit announces it while Clip Safe is on. Read for the SIM
   *  view; never written. */
  CLIP_SAFE_ENGAGED: { id: 864, encoding: "bool", planExternal: true, readOnly: true },
} as const satisfies Record<string, ParamSpec>;

export type ParamName = keyof typeof PARAMS;

/** A catalog name the app may write: every name but a `readOnly` one. */
export type WritableParamName = {
  [K in ParamName]: (typeof PARAMS)[K] extends { readOnly: true } ? never : K;
}[ParamName];

// Device CH SETTING color palette (input_ch / pad_color step list), in the
// broker's index order — the array position IS the palette index. The broker
// stores that index; urx-router keeps the matching hex in plan.nodeColors so a
// written color reads back to the same swatch. The hex are representative values
// that read on both themes (the device exposes only the name, not an RGB), tuned
// to the node-cap palette. Index 10 = Off = no cap (one past the array).
export const COLOR_PALETTE: { name: string; hex: string }[] = [
  { name: "Blue", hex: "#4a78c0" },
  { name: "Orange", hex: "#e8913a" },
  { name: "Yellow", hex: "#d9b441" },
  { name: "Purple", hex: "#8e6fc0" },
  { name: "Cyan", hex: "#3fa6a0" },
  { name: "Magenta", hex: "#c0628f" },
  { name: "Red", hex: "#d9534f" },
  { name: "Green", hex: "#5c9e64" },
  { name: "Light Green", hex: "#8ec46a" },
  { name: "White", hex: "#d8dce0" },
];
/** Broker palette index for the device "Off" (no color) state. */
export const COLOR_OFF_INDEX = 10;

/** Palette index → swatch hex, or null for Off / an unknown index (no cap). */
export function colorIndexToHex(index: number): string | null {
  return COLOR_PALETTE[index]?.hex ?? null;
}

/** Swatch hex → palette index, or null when the hex is not a palette entry. */
export function hexToColorIndex(hex: string): number | null {
  const lower = hex.toLowerCase();
  const i = COLOR_PALETTE.findIndex((c) => c.hex.toLowerCase() === lower);
  return i === -1 ? null : i;
}

/** The plan's spelling of the device Off colour: no cap, written as `COLOR_OFF_INDEX`. A plan
 *  colour is one of the palette hexes or this; an absent one is a colour nobody set. */
export const COLOR_OFF = "off";

/** Whether `value` is a colour a plan may hold: a palette hex, in any case, or `COLOR_OFF`.
 *  The one admission rule — the load, the emit, every surface that paints one and the skill's
 *  validator (through the generated data) all ask it. */
export function isPlanColor(value: unknown): value is string {
  return typeof value === "string" && planColorIndex(value) !== null;
}

/** A plan colour as the unit's palette index — `COLOR_OFF_INDEX` for Off — or null for anything
 *  that is not one. */
export function planColorIndex(value: string | undefined): number | null {
  if (value === COLOR_OFF) return COLOR_OFF_INDEX;
  return value === undefined ? null : hexToColorIndex(value);
}

/** A palette index as a plan colour: the swatch hex, `COLOR_OFF` for Off, or null for an index
 *  the palette does not carry. */
export function colorIndexToPlan(index: number): string | null {
  return index === COLOR_OFF_INDEX ? COLOR_OFF : colorIndexToHex(index);
}

/** The swatch a plan colour paints, or null where it paints none: Off, absent, or a value that
 *  is not a plan colour. */
export function planColorHex(value: string | undefined): string | null {
  const index = planColorIndex(value);
  return index === null ? null : colorIndexToHex(index);
}

/** Ids of the port-ref selectors (raw or tagged), derived from the registry. An
 *  unread selector address defaults to the broker's NONE sentinel, not 0. */
export const PORT_REF_PARAM_IDS: ReadonlySet<number> = new Set(
  Object.values(PARAMS)
    .filter((p) => p.encoding === "portRef" || p.encoding === "portRefTagged")
    .map((p) => p.id),
);

// Insert FX choices for MONO IN channels (input_insert_fx table). `value` is the
// broker enum value (not an index); -1 = No Effect (the "off" state). The broker
// reports "none" as the uint32 sentinel, normalized back to -1 on read.
/** The catalog names the unit announces an insert-FX change on — every route's selector
 *  and bypass, plus the Signal Type whose transition clears both members of a pair. The
 *  set exists because two clearings are indistinguishable in a read's own values and are
 *  not indistinguishable in the notify stream: a Signal Type transition announces the
 *  selector and the bypass on both members, while a sample-rate excursion past an effect's
 *  ceiling announces the rate and nothing else. A route the unit announced therefore had a
 *  cause of its own. */
export const INSERT_FX_ANNOUNCED: ReadonlySet<ParamName> = new Set<ParamName>([
  "INSERT_FX",
  "INSERT_FX_ON",
  "OUTPUT_INSERT_FX_STEREO",
  "OUTPUT_INSERT_FX_ON_STEREO",
  "OUTPUT_INSERT_FX_MIX",
  "OUTPUT_INSERT_FX_ON_MIX",
  "SIGNAL_TYPE",
]);

export const INSERT_FX_NONE = -1;
const INSERT_FX_VD_NONE = 0xffffffff;
/**
 * Resource slot an insert FX consumes. Each slot is device-wide 1-of: the user
 * guide's Effect list gives one MONO IN channel at a time the guitar amp, Pitch
 * Fix, or compander ("Number of simultaneous uses: 1 slot"), and the app's menus
 * hold that rule. The control link accepts a second compander holder. No Effect
 * = none.
 */
export type InsertFxSlot = "amp" | "pitch" | "compander" | "out-dyn";

export interface InsertFxOption {
  value: number;
  label: string;
  /** Highest sample rate (Hz) the effect supports; absent = no limit. */
  maxRate?: number;
  /** The 1-of-N device slot it occupies; absent = none (No Effect). */
  slot?: InsertFxSlot;
  /** The effect is selectable on a MONO IN channel alone. A STEREO pair lists it
   *  as disabled in PAN and BAL. Absent = the pair may hold it, where it runs in stereo. */
  monoOnly?: boolean;
}
// Per-effect sample-rate ceilings (user guide, Appendix > Effect list): the guitar amps
// and companders run up to 96 kHz, Pitch Fix only up to 48 kHz, No Effect always. The
// same table's "Number of simultaneous uses" row is what `slot` encodes, and its
// "Supported channels" row `monoOnly` — the amps and Pitch Fix say "Cannot be used when
// Signal Type is stereo", the companders "operates in stereo" on such a pair. Cited by
// section rather than page: the list moved from p.180 to p.184 between C0 and D0.
export const INSERT_FX_OPTIONS: InsertFxOption[] = [
  { value: INSERT_FX_NONE, label: "No Effect" },
  { value: 256, label: "Clean", maxRate: 96000, slot: "amp", monoOnly: true },
  { value: 257, label: "Crunch", maxRate: 96000, slot: "amp", monoOnly: true },
  { value: 258, label: "Lead", maxRate: 96000, slot: "amp", monoOnly: true },
  { value: 259, label: "Drive", maxRate: 96000, slot: "amp", monoOnly: true },
  { value: 512, label: "Pitch Fix", maxRate: 48000, slot: "pitch", monoOnly: true },
  { value: 1793, label: "Compander-H", maxRate: 96000, slot: "compander" },
  { value: 1794, label: "Compander-S", maxRate: 96000, slot: "compander" },
];

// Output-channel insert FX (output_insert_fx table): MULTI-BAND COMPRESSOR plus
// the two companders, all up to 96 kHz. They share ONE device-wide "out-dyn"
// slot across all output channels (MBC and the companders are mutually exclusive,
// user guide p.180), so only one MIX/STEREO output can hold one at a time.
// Listed in the order the unit offers them, which is the two companders and then the
// multi-band compressor.
export const OUTPUT_INSERT_FX_OPTIONS: InsertFxOption[] = [
  { value: INSERT_FX_NONE, label: "No Effect" },
  { value: 1793, label: "Compander-H", maxRate: 96000, slot: "out-dyn" },
  { value: 1794, label: "Compander-S", maxRate: 96000, slot: "out-dyn" },
  { value: 1792, label: "M.B.Comp", maxRate: 96000, slot: "out-dyn" },
];

/** True when the insert-FX option is selectable at the given sample rate. */
export function insertFxAvailable(option: InsertFxOption, sampleRate: number): boolean {
  return option.maxRate === undefined || sampleRate <= option.maxRate;
}

/** True when a node has an insert effect selected (whatever the bypass switch).
 *  The ON/OFF switch only applies while one is — see insertFxEngaged. */
export function insertFxSelected(np: { insertFx?: number } | undefined): boolean {
  return np?.insertFx != null && np.insertFx !== INSERT_FX_NONE;
}

/** True when a node's insert effect is selected and not bypassed (absent
 *  `insertFxOn` = engaged, matching the device's auto-engage on selection). */
export function insertFxEngaged(np: { insertFx?: number; insertFxOn?: boolean } | undefined): boolean {
  return insertFxSelected(np) && np?.insertFxOn !== false;
}

/** Normalize a broker insert-FX value to the table's value (uint32 none → -1). */
export function normalizeInsertFx(raw: number): number {
  return raw === INSERT_FX_VD_NONE ? INSERT_FX_NONE : raw;
}

/** Encode a table insert-FX value for the broker (-1 → uint32 none sentinel), so
 *  a written value reads back identically. The inverse of normalizeInsertFx. */
export function denormalizeInsertFx(value: number): number {
  return value === INSERT_FX_NONE ? INSERT_FX_VD_NONE : value;
}

// COMP/EQ type (comp_eq_type table) for MONO IN channels: the standard COMP->EQ
// chain, or SSMCS (Sweet Spot Morphing Channel Strip, which swaps the comp/EQ
// order). Device labels match the table strings exactly.
export const COMP_EQ_COMP_FIRST = 0;
export const COMP_EQ_SSMCS = 1;
export const COMP_EQ_OPTIONS = [
  { value: COMP_EQ_COMP_FIRST, label: "COMP->EQ" },
  { value: COMP_EQ_SSMCS, label: "SSMCS" },
];

// SSMCS Sweet Spot Data presets (param 91 index 1..34 → .ssd name). Enumerated
// from the device: 6 generic 1-knob morph types + 28 artist / use-case presets.
// Labels are the device strings (the ".ssd" suffix the first two carry is dropped
// for display). Default is preset 1 (Basic). The index is written to the device
// as the zero-padded string "0001".."0034" — via the string-write path, not the
// numeric write catalog (see SWEET_SPOT_DATA in PARAMS).
export const SWEET_SPOT_DATA_OPTIONS = [
  { value: 1, label: "01 Basic" },
  { value: 2, label: "02 Color" },
  { value: 3, label: "03 Tone" },
  { value: 4, label: "04 Sweep - Boost" },
  { value: 5, label: "05 Sweep - Cut" },
  { value: 6, label: "06 Lo Cut" },
  { value: 7, label: "01 AK Bass" },
  { value: 8, label: "02 AK Drums" },
  { value: 9, label: "03 AK Master" },
  { value: 10, label: "04 MZ A.Guitar" },
  { value: 11, label: "05 MZ Kick" },
  { value: 12, label: "06 MZ Snare" },
  { value: 13, label: "07 MZ Master" },
  { value: 14, label: "08 MR Vocal" },
  { value: 15, label: "09 MR Drums" },
  { value: 16, label: "10 MR Master" },
  { value: 17, label: "11 SH Piano" },
  { value: 18, label: "12 SH Drums" },
  { value: 19, label: "13 SH Master" },
  { value: 20, label: "14 OK Master - Vocal" },
  { value: 21, label: "15 OK Master - Bass" },
  { value: 22, label: "16 OK Master - Vigour" },
  { value: 23, label: "17 OK Master - TV" },
  { value: 24, label: "18 IO Vocal" },
  { value: 25, label: "19 IO A.Guitar" },
  { value: 26, label: "20 IO Drums" },
  { value: 27, label: "21 TK Notch - Resonation" },
  { value: 28, label: "22 TK Programmed Kick" },
  { value: 29, label: "23 TK Pumping" },
  { value: 30, label: "24 ZK Vocal" },
  { value: 31, label: "25 ZK Bass" },
  { value: 32, label: "26 ZK Drums" },
  { value: 33, label: "27 ZK Master" },
  { value: 34, label: "28 ZK Filter" },
];

// A CH SETTING name is bounded by what the unit lets anyone type into it: its own
// text-input screen takes at most **8 characters** (`ch 1xxxx`). Nothing else in the
// stack enforces that: the broker accepts and stores a longer name, Japanese
// included, and reads it back unchanged; the descriptors publish no bound at all
// (empty min/max); and the unit's settings file holds the name in a 64-byte
// NUL-padded ASCII element, which is the container, not the limit. Reading the
// container as the limit is the mistake this constant replaces — a 63-character
// name is writable, and it drew a node label that ran across its neighbours on the
// canvas.
//
// Counted in code points, so a name stays within what the unit's own screen could
// have produced whatever the script. 8 of any script fits the 64-byte element.
export const NODE_NAME_MAX_CHARS = 8;

// Rec Point: the per-channel signal-path tap fed to the channel's recording /
// direct out (block diagram: "Rec Point" selector -> CH OUT). Labels are the
// device CH SETTING strings. MONO IN exposes all five stages; ST IN has only EQ,
// so it offers the two `stereo` options. Default PRE FADER on every channel. In
// SSMCS mode the device drops PRE EQ from the list (the morphing strip has no
// discrete EQ stage) and moves a selected PRE EQ tap to PRE COMP on the switch.
// Control addresses: MONO IN = param 137 (in axis), stereo channels = the
// parallel param 264 at the stereo index — see REC_POINT / REC_POINT_STEREO in
// PARAMS.
export const REC_POINT_DEFAULT = 4;
export const REC_POINT_PRE_COMP = 1;
export const REC_POINT_PRE_EQ = 2;
export const REC_POINT_OPTIONS = [
  { value: 0, label: "PRE GATE", stereo: false },
  { value: REC_POINT_PRE_COMP, label: "PRE COMP", stereo: false },
  { value: REC_POINT_PRE_EQ, label: "PRE EQ", stereo: true },
  { value: 3, label: "PRE INS FX", stereo: false },
  { value: 4, label: "PRE FADER", stereo: true },
];

/** The Rec Point stages one channel offers: a stereo channel the two `stereo` ones, a MONO IN
 *  every stage, and a MONO IN in SSMCS mode every stage but PRE EQ. The one answer the
 *  Inspector's menu, the write and the self-test's sweep share. */
export function recPointOptionsFor(stereo: boolean, ssmcs: boolean): typeof REC_POINT_OPTIONS {
  return REC_POINT_OPTIONS.filter((o) => (!stereo || o.stereo) && !(ssmcs && o.value === REC_POINT_PRE_EQ));
}

// BUS Type for MIX 1 / MIX 2 (CH SETTING): VARI = variable per-send level (the
// default, what the tool models), FIXED = a fixed send level (sends carry no
// adjustable level). Labels are the device strings. Control address = param 587
// (out axis, L/R-linked; see BUS_TYPE in PARAMS).
export const BUS_TYPE_VARI = 0;
export const BUS_TYPE_FIXED = 1;
export const BUS_TYPE_OPTIONS = [
  { value: BUS_TYPE_VARI, label: "VARI" },
  { value: BUS_TYPE_FIXED, label: "FIXED" },
];

// Signal Type for a MONO IN pair (CH SETTING): STEREO links the two adjacent
// channels, MONO x 2 keeps them independent (the default). Device labels.
export const SIGNAL_TYPE_OPTIONS = [
  { value: 0, label: "MONO x 2" },
  { value: 1, label: "STEREO" },
];

// PAN / BAL mode shown for a STEREO-linked MONO IN pair. PAN = independent pan
// per channel; BAL = a shared L/R balance. Device labels.
export const PAN_BAL_PAN = 0;
export const PAN_BAL_BAL = 1;
export const PAN_BAL_OPTIONS = [
  { value: PAN_BAL_PAN, label: "PAN" },
  { value: PAN_BAL_BAL, label: "BAL" },
];

// Initial pan magnitude for a STEREO-linked pair in PAN mode: the odd channel
// hard-left (L63 = -63), the even channel hard-right (R63 = +63). BAL mode
// initializes to centre (0). Applied to every bus send when the mode is set.
export const STEREO_PAN_DEFAULT = 63;

// Output 4-band PEQ filter type (LOW / HIGH bands only; the two mid bands are
// fixed Peaking): 0 = Peaking, 1 = Shelving, 2 = HPF on the LOW band and LPF on
// the HIGH band (device labels).
export const EQ_TYPE_PEAKING = 0;
export const EQ_TYPE_SHELVING = 1;
export const EQ_TYPE_PASS = 2;
export const EQ_TYPE_LOW_OPTIONS = [
  { value: EQ_TYPE_PEAKING, label: "Peaking" },
  { value: EQ_TYPE_SHELVING, label: "Shelving" },
  { value: EQ_TYPE_PASS, label: "HPF" },
];
export const EQ_TYPE_HIGH_OPTIONS = [
  { value: EQ_TYPE_PEAKING, label: "Peaking" },
  { value: EQ_TYPE_SHELVING, label: "Shelving" },
  { value: EQ_TYPE_PASS, label: "LPF" },
];
/** Band defaults, shown before a fetch and used wherever a slot is unset. In the catalog
 *  because they are the device's, and because `eqBandFields` (translate.ts) builds the
 *  band's field table from them beside the GATE/COMP/DUCKER tables. */
export const EQ_BAND_DEFAULT_FREQ_HZ = [125, 1000, 4000, 10000];
export const EQ_Q_DEFAULT = 0.71;

// EQ 1-knob preset type (param at EQ-ON+3): a shared enum across every EQ instance,
// and every instance offers all three. This was previously recorded as a per-screen
// subset (mono = Intensity/Vocal, stereo and output = Intensity/Loudness); that was
// wrong. The unit's own mono EQ screen lists all three, and the user guide's mono
// EQ page says as much ("changing the 1-knob type to [Vocal] or [Loudness]"). The
// claim came from misreading a level reset: writing any TYPE forces LEVEL to that
// type's neutral point (Intensity 50 = unity, the presets 0 = flat), which an
// earlier probe read as the device refusing the preset.
export const EQ_ONE_KNOB_TYPE_DEFAULT = 0;
export const EQ_ONE_KNOB_TYPE_OPTIONS = [
  { value: 0, label: "Intensity" },
  { value: 1, label: "Vocal" },
  { value: 2, label: "Loudness" },
];
/** Alias kept for the emit path's enum validation, which reads as "every legal
 *  value" at its call site. */
export const EQ_ONE_KNOB_TYPE_ALL_OPTIONS = EQ_ONE_KNOB_TYPE_OPTIONS;
/** EQ 1-knob LEVEL raw range (%). */
export const EQ_ONE_KNOB_LEVEL_MIN = 0;
export const EQ_ONE_KNOB_LEVEL_MAX = 100;

// COMP knee selector (the unit's own labels; default Medium).
export const COMP_KNEE_DEFAULT = 1;
export const COMP_KNEE_OPTIONS = [
  { value: 0, label: "Soft" },
  { value: 1, label: "Medium" },
  { value: 2, label: "Hard" },
];

/**
 * The COMP values the device's 1-knob owns while it is on, by their `NodeParams.comp` key.
 *
 * One list with two consumers, which must not be allowed to disagree: `translate.ts` stops
 * EMITTING these (a value the plan re-sends after the knob computed it puts the operator's
 * pre-knob copy back on the unit), and the COMP tuning screen locks and tags the same rows.
 * A screen that says "the device owns this" over a writer that keeps sending it is the
 * defect either copy drifting produces.
 *
 * Switching the knob on sets all six: threshold, ratio and gain to an uncompressed curve, the
 * knee to Medium, and attack and release to `COMP_ONE_KNOB_ON`'s. Moving the level afterwards
 * recomputes the first three and leaves the other three where the switch put them; on the unit's
 * own COMP screen, none of the curve's handles turns while the knob is on, and neither attack nor
 * release does.
 */
export const COMP_ONE_KNOB_DRIVEN: ReadonlySet<string> = new Set([
  "threshold",
  "ratio",
  "gain",
  "knee",
  "attack",
  "release",
]);

/**
 * What the unit puts in a COMP group's plan-held keys when its 1-knob is switched on, by their
 * `NodeParams.comp` key: attack and release at the one pair the knob runs at (raw 24870 µs and
 * 2955 ×10 ms), Auto Makeup off, and the level at 0. The other driven values are the unit's to
 * compute and the plan's only to mirror (`COMP_ONE_KNOB_DRIVEN`).
 */
export const COMP_ONE_KNOB_ON = {
  attack: 24870 / 1000,
  release: 2955 / 10,
  autoMakeup: false,
  oneKnobLevel: 0,
} as const;

/** The keys of `COMP_ONE_KNOB_ON` that hold while the knob stays on: attack and release, which
 *  nothing on the unit moves then, and Auto Makeup, which it cannot be switched to. The level
 *  is free to move once the knob is on. */
export const COMP_ONE_KNOB_HELD = ["attack", "release", "autoMakeup"] as const;

/** What setting a COMP group's 1-knob to `on` changes in it, to merge over the group: switched
 *  on from off, the group takes `COMP_ONE_KNOB_ON` as the unit does; otherwise only the switch
 *  moves. */
export function compOneKnobPatch(
  comp: { oneKnob?: unknown } | undefined,
  on: boolean,
): { oneKnob: boolean } & Partial<typeof COMP_ONE_KNOB_ON> {
  return on && comp?.oneKnob !== true ? { ...COMP_ONE_KNOB_ON, oneKnob: true } : { oneKnob: on };
}

/** The COMP value Auto Makeup computes while it is on: the gain, recomputed whenever the
 *  threshold or the ratio moves and when Auto Makeup is switched on. */
export const COMP_AUTO_MAKEUP_DRIVEN: ReadonlySet<string> = new Set(["gain"]);
const COMP_NOTHING_DRIVEN: ReadonlySet<string> = new Set();

/**
 * The COMP values the unit owns for a comp group, by their `NodeParams.comp` key: the
 * 1-knob's while it is on, otherwise the gain while Auto Makeup is on, otherwise none. Each
 * switch is read the way the writer sends it, for truth.
 *
 * One predicate with three consumers that must not disagree: `translate.ts` stops EMITTING
 * these (and registers Auto Makeup's gain to be followed instead), the COMP tuning screen
 * locks and tags the same rows, and the MIDI catalogue refuses a mapping's write to them.
 */
export function compDeviceDriven(comp: { oneKnob?: unknown; autoMakeup?: unknown } | undefined): ReadonlySet<string> {
  if (comp?.oneKnob) return COMP_ONE_KNOB_DRIVEN;
  if (comp?.autoMakeup) return COMP_AUTO_MAKEUP_DRIVEN;
  return COMP_NOTHING_DRIVEN;
}

// Oscillator mode (param 712). Frequency control applies to Sine Wave; Burst
// Noise adds width (param 714) / interval (param 715), both in the write catalog
// above.
export const OSC_MODE_OPTIONS = [
  { value: 0, label: "Sine Wave" },
  { value: 1, label: "Pink Noise" },
  { value: 2, label: "Burst Noise" },
];
export const OSC_MODE_SINE = 0;
export const OSC_MODE_BURST = 2;

// STREAMING DELAY frame rate (param 830). The value is an index into this list,
// in the device's dropdown order (30 = index 5, 120 = index 7). Labels are the
// literal LCD strings (D = drop frame). The frame rate only changes how the delay
// time is shown in frames; the delay is in ms.
export const DELAY_FRAME_RATE_OPTIONS = [
  { value: 0, label: "24" },
  { value: 1, label: "25" },
  { value: 2, label: "29.97D" },
  { value: 3, label: "29.97" },
  { value: 4, label: "30D" },
  { value: 5, label: "30" },
  { value: 6, label: "60" },
  { value: 7, label: "120" },
];
export const DELAY_FRAME_RATE_DEFAULT = 5;

/** The jack index (the y of the analog input-stage params 0 / 1 / 5 / 6) of each MIC/LINE
 *  input node's first jack; its second jack is the next index. */
export const MIC_LINE_JACK_BASE: Readonly<Record<string, number>> = { "in.micline_1_2": 0, "in.micline_3_4": 2 };

/** The jacks that carry HI-Z on each model, by jack index. */
export const HI_Z_JACKS: Readonly<Record<string, readonly number[]>> = { URX44V: [2, 3], URX44: [2, 3], URX22: [1] };

/** The D.Gain address of each digital input source: its param id and the instance the app writes,
 *  both the control package's (`SOURCE_GAIN`): one write at the representative instance, which the
 *  unit carries to its partner (F03-G). A USB DAW pair has one instance per pair on param 12. The
 *  URX44 is taken to carry these at the URX44V's addresses (registered in UNVERIFIED_MAPPINGS). */
export const D_GAIN_SOURCES: Readonly<Record<string, { id: number; instances: readonly number[] }>> =
  Object.fromEntries(
    sourceNodes().map(([node, token]) => {
      const address = SOURCE_GAIN[token];
      return [node, { id: address.paramId, instances: address.writes ?? [address.instances[0]!] }];
    }),
  );

// Load data for documents written before the input stage moved to its jacks and sources: a
// document from then keeps each mono channel's +48V, A.Gain and Clip Safe at the jack its
// channel number names (CH n = jack n), its HI-Z on the channels listed here, and a stereo
// channel's gain on the D.Gain source these maps name per model.
export const LEGACY_STEREO_DGAIN_ID: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  URX44V: { ch_5_6: 9, ch_7_8: 13, ch_9_10: 14, ch_11_12: 15 },
  URX44: { ch_5_6: 9, ch_7_8: 13, ch_9_10: 14, ch_11_12: 15 },
  URX22: { ch_3_4: 9, ch_5_6: 13, ch_7_8: 14, ch_9_10: 15 },
};
export const LEGACY_HI_Z_CHANNELS: Readonly<Record<string, readonly string[]>> = {
  URX44V: ["ch3", "ch4"],
  URX44: ["ch3", "ch4"],
  URX22: ["ch2"],
};

// microSD Rec Track Count (RECORDER menu): how many tracks record, an even 2..16.
// The plan stores the actual count (readback = device raw × 2). Planned here but
// never pushed: the broker refuses every value above two tracks (see
// SD_REC_TRACK_COUNT). Default 16 (the factory value).
export const SD_REC_TRACK_COUNT_DEFAULT = 16;
export const SD_REC_TRACK_COUNT_OPTIONS = [2, 4, 6, 8, 10, 12, 14, 16].map((n) => ({ value: n, label: String(n) }));

// Stereo channels use a SEPARATE device block from mono channels: a single
// fader / ON / pan param indexed by stereo-channel position (0..N), not the mono
// params 139/140/141. Encodings match (level_gain / onoff / ±63). The index is
// the channel's position among the model's stereo channels (so it shifts with
// the mono count — e.g. URX22's first stereo channel is index 0). HPF does not
// exist on these channels. On URX44 this layout is inferred.
export const STEREO_FADER = 266;
export const STEREO_ON = 267;
export const STEREO_PAN = 268;
/** Stereo channel → STEREO bus assign ON (parallel to mono STEREO_ASSIGN_ON 142,
 *  at +3 from the stereo fader block). Emitted under the STEREO_ASSIGN_ON name. */
export const STEREO_ASSIGN_ON_STEREO = 269;
/** FX channel → STEREO bus assign ON (parallel block, +3 from FX_CHANNEL_FADER 337).
 *  Emitted under the STEREO_ASSIGN_ON name. */
export const FX_STEREO_ASSIGN_ON = 340;

/** Reverse lookup of the confirmed catalog: the param that owns a param id, if
 *  any. The self-test's collision audit uses it to tell a guessed id apart from
 *  an id a confirmed param already claims. */
const ID_TO_NAME: ReadonlyMap<number, ParamName> = new Map(
  (Object.entries(PARAMS) as [ParamName, ParamSpec][]).map(([name, spec]) => [spec.id, name]),
);
export function paramNameForId(id: number): ParamName | undefined {
  return ID_TO_NAME.get(id);
}
