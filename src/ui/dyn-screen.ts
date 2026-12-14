// Channel tuning screen: one processor's parameters beside the meter taps that show
// what they are doing. GATE, COMP and the 4-band EQ are built on it today; DUCKER and
// the insert-FX dynamics fit the same shape (see docs/{en,ja}/channel-tuning.md).
//
// Nothing in this file knows which processor it is showing. A `DynProcessor` resolves
// what a node actually has — its slider fields and its meter lanes — reads and writes
// its own corner of the plan, and composes its display column out of the parts offered
// here (the lane rack, the plot). That division is why a processor with no
// gain-reduction meter, on a node whose taps are stereo, whose values live in an array
// and whose segmented bar selects a band rather than a display mode, needed no special
// case here. Everything a processor might vary is asked of the descriptor; what is
// left is the modal, the meter feed and the canvas lifecycle.
//
// The descriptor is selected per open() rather than per instance, because all of them
// share one modal host and two instances would fight over its DOM.
//
// What the meters can and cannot show:
//   - the feed is exactly 100 ms and each frame is an instantaneous sample, not a
//     window extreme, so nothing is gained by painting faster;
//   - the level meters are peak detectors with a ~30 dB/s release, so they hold
//     transients themselves — adding an app-side release here would double it;
//   - the GR meters have no ballistics at all, so an action shorter than 100 ms is
//     missed outright. The peak hold below is the only thing that makes a caught
//     one readable, and it cannot recover one that was never sampled;
//   - a GR meter reports the reduction alone: the COMP makeup gain moves the
//     downstream level tap and leaves the GR meter where it is.
//
// The broker has a single meter subscription slot process-wide (a subscribe replaces
// the previous one and the unsubscribe takes no address), so this screen takes the slot
// for its lanes' addresses while open and hands it back on close.

import {
  el,
  holdAppInert,
  holdInertOnBlur,
  mouseMovedUnpressed,
  onInertHoldsEnd,
  preserveFocus,
  scrubFloat,
  settingsRow,
  settingsSection,
  sliderRow,
  trackDrag,
  stopStep,
  turnStep,
  wheelStep,
  wireDismiss,
  KNOB_TRAVEL_PX,
} from "./dom";
import type { SettingsRowOptions } from "./dom";
import { fineTag, optInFine } from "./fine";
import { armOnActivate, markMidi } from "./midi-learn";
import type { MidiLearnHooks } from "./midi-learn";
import { setLevelText, spoken } from "./glyph";
import { t } from "../i18n";
import type { Messages } from "../i18n/en";
import {
  decodeGrDb,
  isStereoTap,
  METER_GREEN_TOP_DB,
  METER_YELLOW_TOP_DB,
  MeterStore,
  subscribeMeters,
} from "../core/meters";
import type { MeterTap } from "../core/meters";
import { dynFromPos, dynPosRange, dynToPos, dynValueText, formatDyn } from "../core/control/translate";
import type { DynField } from "../core/control/translate";
import type { DeviceModel } from "../models/types";
import { isPlainRecord, processorOn } from "../core/plan";
import type { NodeParams, Plan, PROCESSOR_ON_DEFAULT } from "../core/plan";
import { loadJson, saveJson } from "../core/storage";

/** Top of every meter ruler: a channel meter cannot read above 0 dBFS. */
export const HI_DB = 0;

/** Plot coordinates. The domain of `px` is the plot's own — dBFS for the transfer
 *  curves, Hz for the EQ's response — so only the descriptor that drew it can read an
 *  x back, which is why a plot that maps presses declares which value it maps to. */
export interface DynPlotGeo {
  w: number;
  h: number;
  /** Plot-area inset, so a press on the canvas can be mapped back into the domain. */
  pad: { l: number; r: number; t: number; b: number };
  px: (v: number) => number;
  py: (v: number) => number;
}

/** Read a parameter, falling back to the field table's own default — so a plot and
 *  the sliders beside it cannot disagree about what "unset" means. */
export interface DynValues {
  get: (key: string) => number;
}

/**
 * One meter lane: a bar column and a readout cell. A level lane carries a tap, and
 * draws one bar per side the tap has — a stereo node's taps carry L and R, and so does the
 * tap `pairTap` builds for a MONO IN pair whose Signal Type is STEREO. A reduction lane
 * carries a GR address instead, grows downward from 0 and reads as a magnitude.
 */
export interface DynLane {
  key: string;
  label: string;
  /** Stated rather than inferred from which address is set: a level lane whose tap
   *  failed to resolve still has to draw as a level lane (empty), not silently become
   *  something else. */
  kind: "level" | "gr";
  tap?: MeterTap | null;
  gr?: readonly [number, number];
  /** The value key this lane carries a fader cap for. Only a value in the ruler's own
   *  coordinate can be dragged on a meter (a GATE threshold in dB against the meter's
   *  dBFS); a lane with no such value leaves this unset. */
  cap?: string;
  /** Fold a two-sided tap into ONE bar, in place of drawing L and R. Absent = one bar
   *  per side, which is what a level lane wants when the point is to see the sides.
   *
   *  The ducker's KEY lane sets it because its two sides are not what the processor
   *  reacts to: the unit sums them and its detector reads RMS, so the lane draws that
   *  one number and the threshold cap rides it in the same coordinate. Folding here
   *  rather than offsetting the cap keeps the cap mechanism's invariant intact — the
   *  value it edits and the ruler it sits on stay the same units.
   *
   *  Named `foldSides` and not `fold` because this class already has a private `fold`,
   *  and the two are different layers: that one is a DISPLAY convention (which of two
   *  drawn bars a shared readout prints), this one is a DEVICE fact (how the hardware
   *  combines the sides before it reacts to them). */
  foldSides?: (l: number, r: number | null) => number;
  /** Draw this lane's bars inside the PREVIOUS lane's slot instead of a column of its
   *  own, and give it no caption. Everything else stays per-lane — its readings, its
   *  peak hold and its readout cell are untouched — so this is placement only.
   *
   *  Every reduction on every screen is drawn this way, the DUCKER's included: it reads
   *  better against the level it was taken off than as a column of its own. The merge is
   *  into the column built BEFORE it, so a reduction lane follows the output lane in the
   *  list. The cost is that the shared ruler has to span the deeper of the two domains,
   *  since a merged lane cannot carry a scale of its own. */
  sameSlot?: true;
  /**
   * dB to take OFF this reduction before drawing it, which makes the BAR a different
   * quantity from the lane's own reading — a relative indication of the reduction rather
   * than the reduction. Declared, not incidental: the lane's readout goes on printing what
   * the meter reports, and the two are not meant to agree.
   *
   * It exists for a lane merged into a level column, where the two are drawn from opposite
   * ends of one ruler and a deep reduction runs into the level rising to meet it — and
   * where they overlap, neither is readable. The overlap is `in + gain` in dBFS and does
   * not depend on the reduction at all, so subtracting the processor's own gain leaves
   * `in`, at or below zero for any real signal: they never meet, with the input's own
   * headroom between them.
   *
   * A lane in a column of ITS OWN takes no offset. Nothing can run into it there, so it
   * draws the reduction itself and agrees with its readout.
   *
   * A NUMBER, not the two taps the same quantity could be measured from. The first version
   * drew `in - out`, and that is wrong to read frame by frame: the taps are separate meter
   * addresses whose frames arrive at separate instants, so the difference is of two
   * different moments — and each carries its own release, so a reduction coming OFF made
   * the bar LENGTHEN before it shortened. This one is a parameter, constant until a slider
   * moves.
   */
  grOffsetDb?: number;
  /** What the BAR is captioned, where that is not the lane's own name. A rack is one pair —
   *  into the processor and out of it — and the position is what a caption under a bar has to
   *  say; which tap it reads stays on the readout tile, which has the room for it. A lane that
   *  is neither end of the pair (the DUCKER's key, the SSMCS side chain) carries none and
   *  keeps its name. */
  caption?: string;
}

/** What a processor resolves for one node. Null from `bind` = the processor does not
 *  exist there, which is how the screen refuses to open and how it closes itself when
 *  a device follow takes the processor away underneath it. */
export interface DynBinding {
  fields: DynField[];
  lanes: DynLane[];
  /** How many columns the readout tiles take. The rule the bindings follow is that the row
   *  ends up with no empty cell — two tiles ask for two, three for three, and four for
   *  either two (a 2 x 2 block) or four (one row, where a second row would not fit). It is
   *  still DECLARED rather than derived here: which of the two a rack of four wants is a
   *  question about that rack's height, and the host cannot answer it.
   *
   *  Absent = one column per lane, which is the rule (`no empty cell in the row`) for every
   *  rack of one to three and was being spelled out by five descriptors that each said the
   *  same thing. It is declared only where a rack wants otherwise — the two four-lane racks
   *  that take 2 x 2 rather than a row of four.
   *
   *  It decides the tiles' proportions and not their width. The row is held to the control
   *  column's own width wherever the panel sits, so a tile is the same size on every
   *  screen (`.gt-readouts` in style.css). */
  readoutCols?: number;
  /** The height a bank reserves for all of its faces, where the stylesheet's own number is
   *  not enough. Declared by the binding, like `readoutCols`, because it is a property of
   *  what the node HOLDS: the INS FX screen declares one for every family, since a follow
   *  can replace the family under an open screen and some families' grids are taller than
   *  the shared reserve — raising that reserve would grow every other bank's faces with it.
   *  Absent = the stylesheet's number. Every face of one bank must answer the same value,
   *  or the modal resizes between them, which is what the reserve exists to stop. */
  faceReserve?: number;
  /** Put the parameters on the left and the meters in a narrow column on the right,
   *  instead of the display column first. Declared by the binding rather than by the
   *  descriptor because it is a property of what this node HOLDS: the INS FX screen
   *  reverses for a guitar amp, whose panel is a grid of a dozen controls and whose
   *  display is a level rack and nothing else, and keeps the ordinary order for the
   *  companders, whose display is the point. */
  paramsFirst?: true;
  /** Lay the continuous values out as ROTARY KNOBS in a grid rather than as a column of
   *  horizontal sliders. A guitar amp is the case: a dozen continuous values, all of them
   *  the same kind of thing, against a display that is a level rack with nothing else in
   *  it — a column of sliders that long reads as a list rather than as an amp, and it is
   *  the one panel here whose real-world control IS a row of knobs. The rows that are NOT
   *  continuous (a type selector, an on/off) keep their own shape and span the grid, so
   *  the order the signal meets them survives. */
  knobGrid?: true;
  /** Lay the continuous values out as a rack of VERTICAL faders across the display column, one
   *  per field, and leave the control column to the rows and sections. A graphic EQ is the
   *  case: thirty-one gains of one kind, read against each other as a curve the faders draw
   *  themselves, which a column of horizontal sliders cannot show. The display composes the
   *  rack through `parts.faders()`. */
  faderRack?: true;
  /** How many cards a `knobGrid` row holds, where the stylesheet's own number is not the
   *  right one. Declared rather than derived from the count, because what decides it is what
   *  the cards MEAN: a guitar amp is one run of values and its rows fall wherever they fall,
   *  while the multi-band compressor is three bands of four parameters and a row of four
   *  puts one band on each. Absent = whatever `.gt-knobs` declares (`src/style.css`), which
   *  is not restated here — the two drifted apart the day that number moved. */
  knobCols?: number;
}

/** Everything a descriptor is asked its questions against. `sel` is whatever the
 *  segmented bar selects — a display mode for GATE/COMP, a band for the EQ. */
export interface DynCtx {
  model: DeviceModel;
  plan: Plan;
  nodeId: string;
  sel: number;
  m: Messages;
  /** A Live sync session is up. Read where a value takes edits offline and none during a
   *  session (a value the unit refuses a write to over the link). Absent = not live. */
  liveSync?: boolean;
}

/** The pieces the host builds, for a descriptor to arrange. */
export interface DynParts {
  /** The meter lanes on their shared ruler. */
  lanes: () => HTMLElement;
  /** The plot the descriptor draws on. */
  plot: () => HTMLElement;
  /** The fields as a rack of vertical faders (`DynBinding.faderRack`). */
  faders: () => HTMLElement;
}

/** The segmented bar above the display and what it selects. */
export interface DynBar {
  /** The section heading the bar sits in ("Display", "Band"). */
  label: string;
  items: readonly DynBarItem[];
  /** Nothing is selected and nothing can be. The bar keeps its BOX — hiding it outright
   *  would shorten the heading it sits in, and the heading's height is what every screen's
   *  display starts from. What it does not keep is anything to read: `reservedBar` is the
   *  only caller, and its label is blank for the reason stated there. */
  inert?: boolean;
}

/** One segment. Pressing it selects `sel` on the current processor, or moves to `face` and
 *  selects `sel` there — which is what lets one bar stand in front of a whole bank instead
 *  of a bar per face plus a second bar to choose between them. */
export interface DynBarItem {
  label: string;
  id: string;
  face?: DynProcessor;
  /** The segment to arrive on. Stated rather than taken from the item's own index: two
   *  items can name one face, and then the index is the BAR's position rather than the
   *  face's. */
  sel: number;
}

/** What a plot offers a press. `count` is what the keyboard path needs — a canvas is one
 *  focus stop, so the arrow keys move within it, and a marker reachable only by pointer is
 *  a control half the operators cannot use. Zero = nothing is selectable right now (the
 *  EQ's bands while 1-knob drives them), which also takes the canvas back out of the tab
 *  order rather than leaving a focus stop that does nothing. */
export interface DynPlotPicks {
  count: number;
  hit: (c: CanvasRenderingContext2D, g: DynPlotGeo, at: { x: number; y: number }) => number | null;
  /** What pick `i` is called — the band's own name — which the canvas exposes as the value
   *  it is set to, since a canvas has no text of its own to say which one is selected. */
  label: (i: number) => string;
}

export interface DynRowCtx extends DynCtx {
  /** Make a row the descriptor built armable for MIDI learn, by the value key it
   *  edits. The host resolves the key to a control id through `controlId` and marks
   *  the row's own control — the descriptor never has to know what a control id
   *  looks like, only which of its values a row carries. Returns the row, so it
   *  wraps the `settingsRow(...)` call it decorates. */
  midi: (row: HTMLElement, key: string) => HTMLElement;
  vals: Record<string, unknown>;
  /** What `rowStates` reported, resolved — so a row that is not a slider reads the same
   *  answer the sliders do instead of restating the rule. Absent for a key = editable. */
  states: ReadonlyMap<string, SettingsRowOptions>;
  /** The context as it stands NOW, rather than when the row was built.
   *
   *  A row's handlers close over the context they were built with, and the rebuild that
   *  would replace them is DEFERRED for as long as a pointer is down — a press anywhere in
   *  the box sets that, a `<select>` included — while a device follow goes on writing the
   *  plan underneath. A handler that reads a plan value the row does not itself edit has to
   *  take it from here, or it computes from a value the plan has already left behind. */
  live: () => DynCtx;
  /** Set a value that decides which other rows exist or are editable (COMP's
   *  1-knob and Auto Makeup): rebuilds the control column. */
  set: (patch: Record<string, number | boolean>) => void;
  /** Set a value that only changes itself. No rebuild — a control being dragged
   *  must survive its own edit, and rebuilding drops the pointer capture. */
  setValue: (patch: Record<string, number | boolean>) => void;
}

/**
 * Extra rows a processor renders beside its sliders, **in the order the unit's own screen
 * reads them**. That is the rule for every one of them, and it is the reason `before`
 * exists: a row is placed where the device puts it rather than by what kind of control it
 * is. A selector is not a class with a position — the unit lists Knee ahead of Attack on
 * both compressor screens and the filter type ahead of a band's values, and the panel here
 * says the same thing in the same order.
 */
export interface DynRows {
  /** Above every slider, for a row the unit's screen puts ahead of the whole list. */
  lead?: HTMLElement[];
  /** Below every slider, for a row the unit's screen puts after it. */
  tail?: HTMLElement[];
  /** Rows placed immediately before the slider whose key names them — the ordinary case,
   *  since most of these sit inside the list rather than at either end. The SSMCS COMP
   *  face's Side Chain toggle opens the filter's three sliders and its Knee leads Attack;
   *  the shipped COMP screen's Knee does the same. */
  before?: Record<string, HTMLElement[]>;
}

export interface DynProcessor {
  /** Identity: the segmented bar's persistence key, and the registry's own. */
  key: string;
  /** The screen's own name. Takes the context because one descriptor can stand for more
   *  than one thing: the INS FX screen shows whichever effect the node holds, and a title
   *  that could not read the plan would name the slot instead of what is in it. */
  title: (m: Messages, ctx: DynCtx) => string;
  /** What the title names the screen as belonging to. Defaults to the node's own
   *  canvas label, which is right wherever the screen opens on the thing it tunes.
   *  The DUCKER opens on the ducker node, whose label is "Ducker" — beside a title
   *  that already says DUCKER it names nothing, so that descriptor answers with the
   *  host channel instead. */
  nodeLabel?: (ctx: DynCtx) => string | undefined;
  /** The lane ruler: its floor (the deepest level worth showing for this stage) and
   *  its tick step. */
  loDb: number;
  tickStep: number;
  /** node→data. Everything that depends on which node this is opened for — the
   *  fields, the taps, whether the processor exists at all — is resolved here, so the
   *  host carries no channel-kind knowledge. */
  /** The nodes whose plan values this face draws, when they are not just its own.
   *  A device-follow reflect names the nodes it changed, and the host skips the rebuild
   *  when none of them is in here — so a descriptor that reads another node's params
   *  has to say so, and the reading and the declaration sit in the same file. */
  ownNodes?: (ctx: DynCtx) => string[];
  bind: (ctx: DynCtx) => DynBinding | null;
  /** The segmented bar over the display, where there is something to pick. Absent
   *  where there is not: the DUCKER shows its envelope and its lanes at once, as the
   *  EQ does, so nothing chooses between them and a heading reading "Display" over a
   *  bar with no buttons would name a choice that does not exist.
   *
   *  It may also answer nothing for a PARTICULAR node, which is what a descriptor
   *  standing for more than one thing needs: the INS FX screen shows a two-face bank on
   *  a guitar amp and a single face on a compander, and the reserve the host puts in a
   *  bar's place is the same either way. */
  bar?: (ctx: DynCtx) => DynBar | undefined;
  /** Keep the bar's choice across opens and sessions (it picks a way of reading the
   *  processor), rather than resetting per open (it is a cursor into the parameters). */
  persistSel?: true;
  /** One line under the display. Null reserves the space without printing (a plot
   *  needs saying what it shows; a fader cap on a meter explains itself). */
  hint?: (ctx: DynCtx) => string | null;
  /**
   * Why nothing this screen sets reaches the signal, or null when something does. The
   * host prints it INSTEAD of `hint` — saying that the values are inert outranks
   * describing what they would do — so a descriptor states the two separately rather
   * than folding the precedence into its own `hint`.
   *
   * Every processor answers one: a screen that hands the operator a live editor for a
   * switched-off block, while another surface says it is off, is the same defect
   * whichever block it is. What differs is only which flag the descriptor reads.
   *
   * The two cannot be shown together. The note's box is three lines and clips what does
   * not fit, and the concatenation runs past that at the 960px minimum window — so the
   * precedence is the whole of the arrangement rather than a preference.
   */
  offNote: (ctx: DynCtx) => string | null;
  /** The processor's values as one flat record. Where they live is the descriptor's
   *  business — GATE/COMP keep one sub-object, the EQ spreads across `eqBands[i]` and
   *  `eqOneKnob` — and every consumer here reads them by key. */
  read: (ctx: DynCtx) => Record<string, unknown>;
  /** Route a patch back into the plan's own shape, as a `nodeParams` patch. */
  patch: (ctx: DynCtx, patch: Record<string, number | boolean>) => NodeParams;
  /** The dotted plan paths this edit ASSERTED, for the funnel's write witness.
   *
   *  Needed only where `patch` REBUILDS a nested group. The funnel drops a named group —
   *  naming it would claim every sibling the rebuild merely copied — and falls back to the
   *  plan's own diff, which names the fields that MOVED. A descriptor writing several
   *  leaves at once, some of which already hold the value being written, has exactly the
   *  case that diff cannot see, and a device read in flight then takes those back. */
  written?: (ctx: DynCtx, patch: Record<string, number | boolean>) => string[];
  /** How each row that is not plainly editable renders — the row options themselves, per
   *  key. Options rather than a flag because the reasons differ and say different things:
   *  the filter type does not read that value (locked, tagged), the rate has the whole
   *  processor inert (locked, tagged), or the device owns the whole group and the rows are
   *  reserved out of sight (`cls: "gt-reserved"`, which keeps their space and their place
   *  in the layout without showing them). No row is ever removed, so the panel keeps its
   *  height whatever is selected. */
  rowStates?: (ctx: DynCtx, vals: Record<string, unknown>) => ReadonlyMap<string, SettingsRowOptions> | null;
  /** `rowStates` reads `ctx.liveSync`, so a session starting or ending under the open screen
   *  draws the rows again. Only such a screen is redrawn then: the others keep the frame they
   *  have, and keep none queued once the meters stop. */
  liveRows?: true;
  rows?: (ctx: DynRowCtx) => DynRows;
  /** Sections above the parameters. The 1-knob is one wherever a processor has one — COMP,
   *  the 4-band EQ and the multi-band compressor — because it decides whose the rows below
   *  it are rather than being one of them, which is how the unit prints it too. */
  sections?: (ctx: DynRowCtx) => HTMLElement[];
  /** A label for a field whose key the shared `inspector.dyn` table does not name (or
   *  names differently — COMP's `gain` is a makeup gain, the EQ's is a band gain). */
  fieldLabel?: (f: DynField, m: Messages, ctx: DynCtx) => string | undefined;
  /** The display text for a field whose value is not readable from the number alone —
   *  a raw broker integer, which reaches a millisecond, a ratio or a hertz only through
   *  a device curve. Undefined falls back to the field's unit, which is what the one
   *  raw value that IS its own display (the morphing position) takes. */
  fieldText?: (f: DynField, v: number, ctx: DynCtx) => string | undefined;
  /** The MIDI control id one of this processor's value keys is addressable by, or
   *  null where there is none (the enum selectors are deliberately not mappable).
   *  Which processor and which band a key belongs to is the descriptor's business —
   *  the host only needs an id to arm and to mark. */
  controlId?: (ctx: DynCtx, key: string) => string | null;
  /** The tag pill on the Parameters heading (which band the rows below belong to), and
   *  whether it is shown — `settingsSection` keeps a hidden pill so the heading's height
   *  does not change, the same reservation the rows themselves get. */
  paramsTag?: (ctx: DynCtx) => { text: string; shown: boolean } | undefined;
  /** Arrange the parts into the display column. The context comes with it because one
   *  descriptor can stand for several processors: the INS FX screen resolves the effect
   *  family per call, and only some families have a response a curve can be drawn from —
   *  so whether this column carries a plot at all is a question about the plan, not about
   *  the descriptor. A composer that does not need it takes one argument and ignores it. */
  display: (parts: DynParts, ctx: DynCtx) => HTMLElement;
  /** The three below belong to the plot, and a display that does not call `parts.plot()`
   *  omits all three — the INS FX screen does: a guitar amp's frequency response and a
   *  pitch tracker are not derivable from the parameters, so a curve there would be an
   *  invention. Nothing is drawn without a canvas, so the omission is inert rather than a
   *  blank frame; `DynPlotProcessor` is what keeps the three together wherever one of them
   *  is supplied. */
  plotGeo?: (w: number, h: number, ctx: DynCtx) => DynPlotGeo;
  /** The plot's frame: grid, tick labels, axis names, any reference line. Drawn
   *  unclipped, because the tick labels belong in the gutters `geo.pad` reserves. */
  drawAxes?: (c: CanvasRenderingContext2D, geo: DynPlotGeo, tok: Record<string, string>, ctx: DynCtx) => void;
  /**
   * The response itself. **Clipped by the host to the plot area**, which is the contract
   * that keeps every plot honest: draw the true value and let it leave the frame, rather
   * than clamping it to the axis and drawing a horizontal bar along the edge — a response
   * the processor does not have. A high-pass passes the EQ's -18 dB floor within an octave
   * of its corner, and a gate's closed shelf can sit below its axis floor while its range
   * is still finite, which clamping made indistinguishable from -∞.
   *
   * An annotation of a value (a label, a leader line) may still be clamped so it stays
   * readable — it describes the value rather than being it. Do that deliberately.
   */
  drawCurve?: (
    c: CanvasRenderingContext2D,
    geo: DynPlotGeo,
    v: DynValues,
    tok: Record<string, string>,
    ctx: DynCtx,
  ) => void;
  /** The live overlay (a dot at the current level), redrawn per frame that moves it.
   *  `read` answers with a lane's folded reading, or null with no feed. */
  /** Whether `drawLive` draws anything on the segment showing. A descriptor whose plot IS
   *  the overlay's subject on every segment omits it; one whose bar offers a segment
   *  showing something else on the same canvas answers false there, and the paint loop
   *  then leaves the canvas alone rather than clearing and blitting it for no pixel
   *  change. Read once per render, not per frame. */
  liveOn?: (ctx: DynCtx) => boolean;
  drawLive?: (
    c: CanvasRenderingContext2D,
    geo: DynPlotGeo,
    read: (laneKey: string) => number | null,
    tok: Record<string, string>,
    ctx: DynCtx,
  ) => void;
  /** A press anywhere on the plot sets the value its lane carries a cap for, whose domain
   *  must therefore be the plot's x axis. Opt in only where the plot carries one editable
   *  value: with several, a press has to guess which one was meant, and one that missed a
   *  grip fell through to this drag (pressing COMP's gain grip moved the threshold). */
  plotDragsCap?: true;
  /** A press on the plot selects a segment — what the EQ screens' band markers are. The
   *  descriptor answers where the pickable things are, because only it knows what it drew.
   *
   *  It cannot coexist with `plotDragsCap`: one takes a press anywhere and the other takes
   *  it only on a target, so a miss would have to mean two things at once. */
  plotPicks?: (ctx: DynCtx) => DynPlotPicks;
  /**
   * This processor is one face of a bank: more than the screen can show at once, moved
   * between by the bar's own segments without closing, so the modal is not rebuilt and the
   * meter slot is not handed back and taken again for what is one continuous piece of work
   * on one channel. The host reserves one height for the whole bank off this.
   *
   * Absent for every processor that is a whole processor: GATE, COMP, the 4-band EQ and
   * DUCKER are separate things tuned at separate times, and closing one to open another
   * is what that is.
   *
   * Which faces there are is `bar`'s own item list — the one place they are named, since
   * that is what the operator selects them from.
   */
  banked?: true;
  /**
   * What this bank is a bank OF, where that can change under an open screen. The host
   * remembers it at `open` and compares it on every refresh; when it moves, the screen
   * goes back to the descriptor it was opened with and its first segment before it
   * re-binds.
   *
   * Only the INS FX screen has one. Its faces belong to the effect the node HOLDS, and a
   * device follow can replace that effect with one whose faces are different or with none
   * at all — and neither of the two things the host does on its own is right there. A
   * face whose `bind` answers null CLOSES the screen, which is correct for a bank taken
   * away and wrong for one replaced; and a `sel` nothing resets would carry a guitar
   * amp's CAB segment onto a compander that has no second face.
   */
  bankIdentity?: (ctx: DynCtx) => string;
}

/** A processor whose display carries a plot: the three drawing hooks are required, so
 *  everything holding one of these reaches them without a null check. Every descriptor
 *  that calls `parts.plot()` is declared as one, which is what keeps the optionality on
 *  `DynProcessor` from spreading into every caller. */
export type DynPlotProcessor = DynProcessor & Required<Pick<DynProcessor, "plotGeo" | "drawAxes" | "drawCurve">>;

/** Peak hold, in milliseconds of wall time from when the held value was first painted.
 *  Nothing on the device sets this — the level meters hold in hardware and GR holds not
 *  at all — so it is a UI choice: long enough to read a value that arrived while looking
 *  elsewhere. Timed by the frame clock rather than counted in repaints, so it lasts the
 *  same on every display's refresh rate. */
const PEAK_HOLD_MS = 1200;

/** Repaint cap. The feed is 10 Hz; this only bounds how soon a new frame reaches
 *  the screen, since no interpolation is applied between frames. */
const FRAME_MS = 1000 / 30;

/** Readout text is refreshed every Nth painted frame, the console's rate: setting
 *  textContent relayouts the cell even when the string is unchanged, and the feed
 *  cannot deliver more than 10 new values a second anyway. */
const READOUT_EVERY = 5;

/** How long the readings hold still, once the frame loop has stopped, before the readouts its
 *  last frame did not refresh are brought to them: the console's own figure, longer than the gap
 *  between two readings of a moving meter (the feed is 10 Hz), so a meter that keeps moving starts
 *  the loop again first and its readout keeps the loop's cadence. */
const READOUT_SETTLE_MS = 250;

/** Persisted bar selection, per processor. Its own key, like `urx-sends-open` and
 *  `urx-metertap`: this is per-surface UI state, not a Preferences setting. */
const SEL_STORE = "urx-dyn-display2";

export interface DynScreenHooks {
  getModel: () => DeviceModel;
  getPlan: () => Plan;
  isLive: () => boolean;
  /** The shared plan-edit funnel (the inspector's own path): flags the plan dirty
   *  and mirrors to the device when live. */
  onUpdateNodeParams: (id: string, patch: NodeParams, written?: readonly string[]) => void;
  /** Hand this session's one meter subscription over / give it back. */
  releaseMeters: () => void;
  regainMeters: () => void;
  /** A meter registration failed. Bars stuck on the floor look exactly like
   *  silence, so this takes the same loud path a live error does. */
  onMeterError: (message: string) => void;
  /** MIDI learn, when the desktop build has it: the same contract the CONSOLE
   *  strips arm through. Absent in a browser build, where there is no MIDI. */
  midi?: MidiLearnHooks;
  /** The screen closed: the surfaces that print these values re-render. */
  onClosed: () => void;
  /** Focus the control that opens processor `key`'s screen for `nodeId`, as the surface
   *  that carries it draws it now. Asked at close when focus did not land back on the
   *  element that opened the screen — that surface rebuilt it while the screen was open,
   *  or replaced it before the screen claimed focus. */
  focusOpener?: (key: string, nodeId: string) => void;
}

interface BarRefs {
  shade: HTMLElement;
  peak: HTMLElement;
}

/** One bar's held peak, in dB. Kept in the meter's own unit rather than as a
 *  fraction so the readout prints it directly; `db === null` is "nothing held
 *  yet", which is the same distinction the readouts draw between a value and "—".
 *  `at` is the frame time the hold started, NaN for a value taken between frames,
 *  which the next paint stamps. */
interface PeakHold {
  db: number | null;
  at: number;
}
const noPeak = (): PeakHold => ({ db: null, at: Number.NaN });

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Shared empty map for a processor with every row plainly editable. */
const NO_STATES: ReadonlyMap<string, SettingsRowOptions> = new Map<string, SettingsRowOptions>();

/** What a reserved display bar says. A no-break space rather than the empty string: an
 *  element holding only ordinary whitespace lays out no line box at all, and the reserve
 *  is a line box. */
const BLANK_RESERVE = " ";

/** The OFF line for a processor whose plan carries a plain on/off flag — GATE, COMP, the
 *  4-band EQ and a ducker. Shared because what the line says does not depend on which
 *  block it is said about, and what an unset flag means is the plan's own table rather
 *  than a literal per descriptor. */
export function flagOffNote(ctx: DynCtx, key: keyof typeof PROCESSOR_ON_DEFAULT): string | null {
  return processorOn(ctx.plan.nodeParams[ctx.nodeId], key) ? null : ctx.m.dynTuning.bypassed;
}

/** The 1-knob level row, which COMP and the EQ each own one of. Shared because the two
 *  are the same control on the same scale — including the element id, which the E2E
 *  suite addresses and which works only because one screen is open at a time; spelling
 *  that twice let the range, the `%` format and that id drift per processor. `setValue`,
 *  not `set`: this slider changes only itself, and a rebuild on its own input event
 *  would take the element out from under the pointer. */
export function oneKnobLevelRow(opts: {
  label: string;
  value: unknown;
  onInput: (v: number) => void;
  row?: SettingsRowOptions;
}): HTMLElement {
  return sliderRow({
    label: opts.label,
    id: "dyn-oneknob-level",
    min: 0,
    max: 100,
    step: 1,
    value: typeof opts.value === "number" ? opts.value : 0,
    format: (v) => `${v} %`,
    onInput: opts.onInput,
    row: opts.row,
  });
}

/** A plot beside its meters, in signal order left to right, in separate frames — a
 *  response curve and a level ruler share no axis, and overlaying them would invite
 *  reading a gain off the meter's. Every screen with a plot arranges its display this
 *  way except the SSMCS bank's MAIN face, which shows its two plots alone (its levels
 *  are readout tiles there); the CSS wraps the pair to two rows when the plot cannot
 *  keep its width. */
export function splitDisplay(parts: DynParts): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "gt-splitdisplay";
  wrap.append(parts.plot(), parts.lanes());
  return wrap;
}

/** How many bars a lane draws: a stereo tap's L and R, or one — and always one where
 *  the lane folds the two sides into the value its processor actually reacts to. */
const laneSideCount = (lane: DynLane): number => (isStereoTap(lane.tap) && !lane.foldSides ? 2 : 1);

export class DynScreen {
  private readonly scrim: HTMLElement;
  private readonly box: HTMLElement;
  private nodeId = "";
  private proc: DynProcessor | null = null;
  /** What the segmented bar has selected. Persisted per processor where the choice is
   *  a way of reading it (a gate and a compressor are not read the same way), reset
   *  per open where it is a cursor into the parameters. */
  private sel = 0;
  private sels: Record<string, number> = loadSels();

  private readonly store = new MeterStore();
  private paintN = 0; // frame counter gating the throttled readout text
  /** The timer that brings the readouts to the readings once they have held still. */
  private settle = 0;
  /** Last value written per bar, quantized: an idle bar then writes nothing. */
  private barCache = new Map<string, { v: number; p: number }[]>();
  /** The live overlay's last state per lane, so a frame that moved nothing draws nothing. */
  private liveLast: (number | null)[] = [];
  /** Per-lane scratch for the readings of one frame, sized when the binding lands: the
   *  paint loop runs 30×/s and this is the one place it would otherwise allocate. */
  private scratch: (number | null)[][] = [];
  private plotDirty = true;
  /** Whether the segment on screen has a live overlay at all. Resolved on render rather
   *  than per frame: `sel` and the processor only move through a path that re-renders, so
   *  a cached answer cannot go stale, and the paint loop then costs no `ctx()`. */
  private liveOverlay = false;
  /** A pending coalesced redraw, for when no meter loop is running. */
  private redrawRaf = 0;
  /** Watches the plot canvas for a size change while the screen is open.
   *
   *  Its CSS width is a percentage and the modal follows the viewport, so a window
   *  resize changes the canvas' box with no repaint path of its own — measure() ran at
   *  open / refresh / rebuild and nowhere else. The static layer then stayed at the old
   *  w×h and was stretched by CSS (blurred, wrong aspect), and worse: a press on the
   *  GATE curve maps `offsetX` — in the NEW width — through the geometry cached for the
   *  old one, so the threshold that gets written is not the one the operator clicked,
   *  and while live it goes to the unit. A ResizeObserver rather than a window `resize`
   *  listener: it also catches a layout shift that is not a window resize.
   *
   *  It does not catch a device-pixel-ratio change. The observed box is in CSS pixels and
   *  `measure()` compares CSS sizes only, so a window moved to a display of another scale
   *  keeps the old backing resolution until the next `drawPlot` — a parameter, theme or
   *  language change, a rebuild, or a meter frame that moves the overlay — which resizes
   *  the backing to the current ratio. */
  private plotResize: ResizeObserver | null = null;
  private plotSize = { w: 0, h: 0 };
  private geoCache: DynPlotGeo | null = null;
  /** Theme tokens the plot draws with. Read once per render, not per frame:
   *  getComputedStyle after the frame's DOM writes is a forced style recalc. */
  private plotTokens: Record<string, string> = {};
  /** The static plot kept off-screen so a frame that only moved the overlay is one
   *  drawImage instead of a full repaint. */
  private plotLayer: HTMLCanvasElement | null = null;
  /** The binding, resolved on open and on every refresh: `bind` walks the model and
   *  the plan, and the paint loop must not. */
  private fields: DynField[] = [];
  private lanes: DynLane[] = [];
  /** What the binding declared about the readouts. Only the column count so far. */
  private readoutCols = 0;
  private paramsFirst = false;
  private knobGrid = false;
  /** `DynBinding.faderRack`: the fields are a rack of vertical faders in the display column. */
  private faderRack = false;
  /** The knob grid's column count, as the binding asked for it. 0 = the stylesheet's own. */
  private knobCols = 0;
  private faceReserve: number | null = null;
  /** The descriptor `open` was called with, and what its bank was a bank of at the time.
   *  A bank whose identity moves goes back to both. */
  private entryProc: DynProcessor | null = null;
  private bankId = "";
  private unsub: (() => void) | null = null;
  private raf = 0;
  /** The address set the current registration covers, and a counter that supersedes
   *  one still in flight. `addrs()` is not constant for the session — the DUCKER's KEY
   *  lane reads the tap its source channel's Rec Point names, so a follow, an undo or
   *  a plan load can move it — and a registration that outlives the lanes streams an
   *  address nothing reads while the lane it belongs to sits at the floor. */
  private subSig = "";
  private subGen = 0;
  /** The registrations, one after another. A session holds one meter subscription and
   *  `vd_meters_subscribe` replaces it silently, so overlapping ones must not be in
   *  flight together. */
  private subChain: Promise<void> = Promise.resolve();
  private subBusy = false;

  /** Live readings, folded per lane, written by paint() and read by the overlay. */
  private readings = new Map<string, number | null>();
  private peaks = new Map<string, PeakHold[]>();

  private bars = new Map<string, BarRefs[]>();
  private cap: HTMLElement | null = null;
  /** The value the cap edits, and the row that mirrors it. */
  private capKey = "";
  private capSlider: HTMLInputElement | null = null;
  private capVal: HTMLElement | null = null;
  /** Last cap value written to the DOM; NaN forces the next write (a rebuild). */
  private syncedCap = Number.NaN;
  private canvas: HTMLCanvasElement | null = null;
  private readouts = new Map<string, { v: HTMLElement; p: HTMLElement; lastV: string; lastP: string }>();

  private readonly dismiss = wireDismiss({
    scrim: () => this.scrim,
    keep: (target) => target !== this.scrim,
    close: () => this.close(),
  });
  /** Held while the modal is up; see holdAppInert. */
  private releaseInert: (() => void) | null = null;

  /** A pointer is down on this screen, so nothing may rebuild its DOM: the control
   *  under the pointer would be replaced and the drag would end there. A plan replaced
   *  under the press is the exception, and ends it (`refresh`). */
  private grabbed = false;
  /** The pointers pressed on this screen and not yet released. The press is over when the
   *  last of them is: a mouse used elsewhere while a finger drags the cap is not that
   *  finger lifting. */
  private readonly pressed = new Set<number>();
  /** A refresh arrived while grabbed and still has to happen. */
  private refreshPending = false;
  /** The drag currently in flight: the pointer making it, and how to end it for the ends
   *  that carry no pointer event of their own. Set by the gesture, cleared by whichever end
   *  runs first. */
  private drag: { pointerId: number; end: () => void } | null = null;
  /** The plan the screen was drawn from. A different one at a refresh is that plan replaced. */
  private drawnFor: Plan | null = null;
  /** The plan the screen was opened on. Focus goes back to an opener only while it is still
   *  the plan on screen, the same rule a rebuild carries focus by. */
  private openedOn: Plan | null = null;
  /** The press in flight began on a plan since replaced: what it drives writes nothing, and
   *  the rows go back to what the plan holds once it ends. */
  private stalePress = false;

  constructor(private readonly hooks: DynScreenHooks) {
    this.scrim = document.getElementById("dyn-screen-modal") as HTMLElement;
    this.box = document.getElementById("dyn-screen-box") as HTMLElement;
    // A reading that changes is what moves a bar, so it is what wakes a frame loop that
    // stopped once every lane had come to rest.
    this.store.onChange = () => this.startPaint();
    // The box itself outlives every rebuild, so one listener covers whatever it
    // holds. Release is watched on the window because a drag routinely ends with
    // the pointer outside the control, and outside the modal.
    this.box.addEventListener("pointerdown", (e) => {
      this.pressed.add(e.pointerId);
      this.grabbed = true;
    });
    const release = (): void => {
      this.pressed.clear();
      this.drag?.end();
      if (this.stalePress) {
        this.stalePress = false;
        this.refresh();
        return;
      }
      if (!this.grabbed) return;
      this.grabbed = false;
      if (!this.refreshPending) return;
      this.refreshPending = false;
      this.refresh();
    };
    // A pointer's own release. The drag that pointer makes ends with it, whatever other pointer
    // is still down; the press — and the repaint it defers — ends only once no other pointer
    // pressed here is still down.
    const released = (e: PointerEvent): void => {
      if (!this.pressed.delete(e.pointerId)) return;
      if (this.drag?.pointerId === e.pointerId) this.drag.end();
      if (this.pressed.size > 0) return;
      release();
    };
    window.addEventListener("pointerup", released);
    window.addEventListener("pointercancel", released);
    // The third registration of the SAME release, so a repaint the press deferred is also
    // due when the app-wide holds end — which is a signal this screen has no pointer event
    // for, since a hold is released by the window coming back as well as by a pointer.
    // Whichever of the three arrives first does the work; the others find `grabbed` already
    // cleared and return.
    onInertHoldsEnd(release);
    // A window blur is the third end. The two registered above carry a pointer event;
    // this one carries none, so it needs the ender the gesture left behind. In Chromium
    // and in the shipping WKWebView, losing the foreground with the button down fires
    // `blur`, fires no `pointercancel` and keeps the capture — so the cap and plot drags
    // below stayed armed, with that surviving capture routing every later move straight
    // to them. channel-tuning.md states the rule.
    // Not `capture: true`: that would also catch the cap's and the canvas's own element
    // blur, which happens whenever focus moves inside the screen.
    //
    // The blur ends the GESTURES this view runs (the cap, the plot) but does not clear
    // `grabbed`: the press is still in flight, and a rebuild under it would hand the
    // still-held pointer a live control — which is the state `holdInertOnBlur` exists to
    // prevent for the value rows. The deferral therefore lasts as long as the press, which
    // is what it meant before the blur was added as an end at all.
    window.addEventListener("blur", () => this.drag?.end());
    // A mouse moving with no button held is a release too, of that mouse's own press whose
    // release the page never heard — the native context menu takes a right press's — so it
    // runs the same release as `pointerup`. It says nothing about a finger or a pen still
    // down. Capture phase, so the cap's and the plot's drags end before their own move
    // handlers see it.
    window.addEventListener("pointermove", (e) => void (mouseMovedUnpressed(e) && released(e)), true);
    // The window coming back ends every press, since a release another application took is
    // never delivered here. Not `capture: true`, which would also take every element's own
    // focus inside the page.
    window.addEventListener("focus", release);
  }

  isOpen(): boolean {
    return !this.scrim.hidden;
  }

  /** The open processor. Every path below runs between open() and close(), where it
   *  is set; the alternative was a descriptor-specific fallback in ten places. */
  private p(): DynProcessor {
    return this.proc as DynProcessor;
  }

  private ctx(): DynCtx {
    return {
      model: this.hooks.getModel(),
      plan: this.hooks.getPlan(),
      nodeId: this.nodeId,
      sel: this.sel,
      m: t(),
      liveSync: this.hooks.isLive(),
    };
  }

  /** Take a fresh binding's shape. Both `open` and `rebind` land here, so a field added
   *  to `DynBinding` cannot be picked up on open and then go stale on a device-follow
   *  re-bind — which is silent, and asymmetric in the direction that is hard to notice. */
  private applyBinding(bound: DynBinding): void {
    this.fields = bound.fields;
    this.lanes = bound.lanes;
    this.readoutCols = bound.readoutCols ?? bound.lanes.length;
    this.paramsFirst = bound.paramsFirst === true;
    this.knobGrid = bound.knobGrid === true;
    this.knobCols = bound.knobCols ?? 0;
    this.faderRack = bound.faderRack === true;
    this.faceReserve = bound.faceReserve ?? null;
    this.scratch = bound.lanes.map((l) => new Array<number | null>(laneSideCount(l)).fill(null));
  }

  /** Open one processor for one node. The NODE is what the screen is scoped to and stays
   *  on: there is no in-screen channel switch, because a channel's controls are what a
   *  screen is opened from. The processor can move between the faces of one bank
   *  (`faces`), and a lane's tap can move under an open screen (the DUCKER's KEY), so
   *  the subscribed address set is compared and re-taken in `refresh` rather than being
   *  fixed for the session. */
  open(proc: DynProcessor, nodeId: string): void {
    const sel = proc.persistSel ? (this.sels[proc.key] ?? 0) : 0;
    const bound = proc.bind({ ...this.ctx(), nodeId, sel });
    if (!bound) return;
    this.proc = proc;
    this.nodeId = nodeId;
    this.sel = sel;
    this.entryProc = proc;
    this.bankId = proc.bankIdentity?.({ ...this.ctx(), nodeId, sel }) ?? "";
    this.applyBinding(bound);
    this.peaks.clear();
    this.drawnFor = this.hooks.getPlan();
    this.openedOn = this.drawnFor;
    this.render();
    this.releaseInert ??= holdAppInert(this.scrim);
    this.scrim.hidden = false;
    this.dismiss.attach();
    this.measure();
    this.watchPlotSize();
    this.startMeters();
    this.box.querySelector<HTMLButtonElement>(".consent-btn-secondary")?.focus({ preventScroll: true });
  }

  close(): void {
    if (!this.isOpen()) return;
    // A gesture does not outlive the screen it was made on: Escape and a processor taken
    // away both close with the button still down, and a cap or plot drag left armed would
    // go on writing through the captured pointer until the release.
    this.drag?.end();
    this.grabbed = false;
    this.pressed.clear();
    this.refreshPending = false;
    this.stalePress = false;
    if (this.redrawRaf) cancelAnimationFrame(this.redrawRaf);
    this.redrawRaf = 0;
    this.dismiss.detach();
    this.releaseInert?.();
    this.releaseInert = null;
    this.scrim.hidden = true;
    this.plotResize?.disconnect();
    this.plotResize = null;
    this.stopMeters();
    this.hooks.regainMeters();
    this.hooks.onClosed();
    // The inert hold's release put focus back on the element that opened the screen if it is
    // still there. Where it is not, focus is on the body or still inside the hidden box, and
    // the opener's successor is asked for by what it opens rather than by the element.
    const at = document.activeElement;
    const stranded = at === null || at === document.body || this.box.contains(at);
    if (stranded && this.entryProc && this.hooks.getPlan() === this.openedOn) {
      this.hooks.focusOpener?.(this.entryProc.key, this.nodeId);
    }
  }

  /** The nodes whose plan values the open face draws. Asked of the descriptor, which
   *  is where the reading is: the host knows only that a face reads its own node. */
  ownNodes(): string[] {
    if (!this.isOpen()) return [];
    return this.proc?.ownNodes?.(this.ctx()) ?? [this.nodeId];
  }

  /** Re-render in place: a language switch, a theme switch (the plot's tokens are
   *  read here, not per frame), or the plan changing under the screen — a device
   *  follow can move these very parameters while it is open.
   *
   *  `changed` names the nodes a device-follow reflect touched. Passing it skips the
   *  rebuild when none of them is one this screen draws; omitting it rebuilds
   *  unconditionally, which is what a read-back that re-authored the whole plan needs. */
  refresh(changed?: readonly string[]): void {
    if (!this.isOpen()) return;
    // What the bank is a bank OF can change under an open screen — the INS FX screen's
    // faces belong to the effect the node holds. Decided before `rebind`, because the
    // face on screen may not exist on the new one and `rebind` would read that as the
    // processor being gone and close a screen that should have re-bound.
    this.syncBank();
    // A follow can switch the channel's COMP/EQ bank out from under the screen,
    // which takes the processor away entirely. That verdict is not deferrable —
    // a screen left open on a bank the plan no longer emits would keep writing
    // into it — so it is decided before anything else.
    if (!this.rebind()) return;
    // A lane's tap can move without the screen closing: the DUCKER's KEY lane reads
    // the tap its source channel's Rec Point names, and a front-panel change, an undo
    // or a plan load all reach here. The registration is taken at `open`, so without
    // this the lane would ask the store for an address the broker was never told to
    // stream — a bar at the floor and a readout at "—", which is the one reading this
    // screen must never show for a signal that is present. Checked before the grabbed
    // early return, since the rebuild is what waits for a gesture, not the feed.
    this.resubscribeIfMoved();
    // Placed below the three calls above, all of which have to run on every reflect:
    // the bank verdict closes a screen whose processor the plan no longer emits, and
    // the re-subscription follows a lane whose tap moved on another node.
    if (changed && !this.ownNodes().some((id) => changed.includes(id))) return;
    // A press belongs to the plan it began on. Replaced under it, the screen rebuilds against
    // the plan that took its place without waiting for the press, and what the press drives
    // writes nothing until it ends.
    const plan = this.hooks.getPlan();
    const replaced = plan !== this.drawnFor;
    if (replaced) {
      this.drawnFor = plan;
      this.drag?.end();
      this.stalePress = this.grabbed;
      this.grabbed = false;
      this.refreshPending = false;
    }
    // Device follow runs on its own clock, and under COMP 1-knob it runs on every
    // step of a drag — the unit recomputes threshold / ratio / gain and announces
    // them, which comes back here. Rebuilding then would replace the control being
    // dragged, so the operator got two or three steps and no more. The values still
    // have to land, or the rows the screen advertises as device-driven would sit
    // frozen through the one gesture that drives them, so they go in place and only
    // the rebuild waits — the same split the CONSOLE draws between updating a strip
    // and re-creating it.
    if (this.grabbed) {
      this.refreshPending = true;
      this.syncValues();
      return;
    }
    // Keyboard focus is carried while the plan is the one the screen was drawn from, and
    // dropped when it was replaced: the control it was on belongs to a plan that is gone.
    this.render(!replaced);
    this.measure();
    // render() replaced the canvas, so the size watch has to be re-attached to it.
    this.watchPlotSize();
  }

  /** Go back to the descriptor the screen was opened with, and its first segment, when the
   *  bank stopped being a bank of the same thing. The peak holds go with it: a lane key
   *  means a different tap under another effect, and a hold carried across would print one
   *  tap's peak under another's caption. */
  private syncBank(): void {
    if (!this.proc?.bankIdentity || !this.entryProc) return;
    const id = this.proc.bankIdentity(this.ctx());
    if (id === this.bankId) return;
    this.bankId = id;
    this.proc = this.entryProc;
    this.sel = 0;
    this.peaks.clear();
  }

  /** Re-resolve what this node has. False (and closed) when the processor is gone — a
   *  follow can switch the channel's COMP/EQ bank out from under an open screen, and a
   *  loaded plan can take the node away entirely. */
  private rebind(): boolean {
    const bound = this.proc?.bind(this.ctx());
    if (!bound) {
      this.close();
      return false;
    }
    this.applyBinding(bound);
    return true;
  }

  /** Write the current parameter values into the rows already on screen. Covers a
   *  device-side change arriving mid-gesture; anything structural (which rows exist,
   *  which are read-only) waits for the rebuild. A knob card's indicator is turned with
   *  its range, and the plot is redrawn from the same values — on the EQ with 1-knob on,
   *  the plot is the only place the band values the unit recomputes are shown. */
  private syncValues(): void {
    // One read for the pass. This runs on the follow clock WHILE a control is held, and
    // `val` per input rebuilt the whole record per row — sixteen times on a band face.
    const vals = this.vals();
    const valOf = (f: DynField): number => {
      const v = vals[f.key];
      return typeof v === "number" ? v : f.def;
    };
    for (const input of this.box.querySelectorAll<HTMLInputElement>("input[data-dyn]")) {
      const key = input.dataset.dyn;
      const f = key && this.fields.find((x) => x.key === key);
      if (!f) continue;
      const v = valOf(f);
      if (dynFromPos(f, Number(input.value)) !== v) input.value = String(dynToPos(f, v));
      const ind = input.closest(".con-knob")?.querySelector<HTMLElement>(".ind");
      if (ind) turnKnob(ind, input);
      const out = this.box.querySelector<HTMLElement>(`[data-dyn-val="${f.key}"]`);
      if (out) setLevelText(out, this.valueText(f, v));
    }
    this.syncCap();
    this.markPlotDirty();
  }

  /**
   * Rewrite every row's READOUT from the current values, leaving the controls alone.
   *
   * One field's number can be a function of another's: the REV-X Reverb Time's seconds
   * are read off the Room Size step as well as its own raw, so turning Room Size changes
   * the seconds on the Reverb Time card and nothing on its own. A handler that writes
   * only its own card leaves the other one showing what it was, and the panel then
   * disagrees with the plan until something else rebuilds it.
   *
   * A RULE rather than a declared dependency per field: a table saying which readouts a
   * field moves lives apart from the formatter that decides it, and goes quietly stale the
   * first time a formatter starts folding in a value it did not before. Rewriting every
   * readout cannot.
   *
   * The controls' POSITIONS are untouched on purpose. `syncValues` is the pass that also
   * moves the sliders, and it is for a change arriving from elsewhere; this one runs INSIDE a
   * gesture, where writing the value back into the input under the pointer is how a drag
   * fights itself. The Inspector solves the same coupling by keeping a live sibling snapshot.
   *
   * The control's `aria-valuetext` is not a position and is rewritten with the readout, from
   * the same string: it is the same reading, said to a reader who cannot see the card. Left
   * behind, a screen reader moving onto the sibling afterwards announces the value the row
   * printed BEFORE the coupled edit, which is the one state the visible panel never shows.
   */
  private syncReadouts(): void {
    const vals = this.vals();
    for (const f of this.fields) {
      const out = this.box.querySelector<HTMLElement>(`[data-dyn-val="${f.key}"]`);
      if (!out) continue;
      const v = vals[f.key];
      const text = this.valueText(f, typeof v === "number" ? v : f.def);
      setLevelText(out, text);
      this.box.querySelector<HTMLInputElement>(`input[data-dyn="${f.key}"]`)?.setAttribute("aria-valuetext", text);
    }
  }

  /** What a field's value reads as. The descriptor gets first refusal, because a raw
   *  broker integer becomes a millisecond or a hertz only through a device curve; what
   *  it declines falls through to the field's own unit. */
  private valueText(f: DynField, v: number): string {
    return this.p().fieldText?.(f, v, this.ctx()) ?? dynValueText(f, v);
  }

  /** Live sync turned on/off while this screen is open. It holds the meter slot
   *  for as long as it is open, so nothing else will re-establish the stream for
   *  it: without this a session that drops and returns leaves the screen dark
   *  until it is closed and reopened.
   *
   *  Turning it off stops the frame loop, which is the only thing that paints, so the
   *  readings are dropped and one paint runs here: the bars go to the floor, the readouts
   *  and their peaks to "—", and the plot is redrawn without its live overlay. */
  setLive(active: boolean): void {
    if (!this.isOpen()) return;
    if (active) this.startMeters();
    else {
      this.stopMeters();
      this.readings.clear();
      this.liveLast = [];
      this.paintN = 0;
      this.paintOnce();
    }
    // What a row allows can depend on the session (a GEQ band the link does not write), so such a
    // screen's rows are drawn again for it. After the meters, so the rebuild finds the
    // subscription it would otherwise take again already in place.
    if (this.p().liveRows) this.refresh();
  }

  // ---------------------------------------------------------------- meters

  /** The addresses this screen streams, in lane order. Resolved from the lanes `bind`
   *  produced, which `rebind` re-resolves against the current plan — so this moves
   *  when a lane's tap does. */
  private addrs(): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (const lane of this.lanes) {
      for (const a of [lane.tap?.l, lane.tap?.r, lane.gr]) if (a) out.push([a[0], a[1]]);
    }
    return out;
  }

  /** The address set as one comparable string, in lane order. */
  private addrSig(): string {
    return this.addrs()
      .map((a) => `${a[0]}:${a[1]}`)
      .join(",");
  }

  private startMeters(): void {
    if (!this.hooks.isLive()) return;
    // Stamped synchronously, before the round trip: a re-scope that arrives while the
    // registration is still in flight is then visible to `refresh` as a difference
    // rather than being compared against the set this call is about to install.
    const gen = ++this.subGen;
    this.subSig = this.addrSig();
    // Take the subscription before making it: a subscribe replaces the session's
    // previous one silently, so the console must be told rather than discover it.
    this.hooks.releaseMeters();
    const grLanes = this.lanes.filter((l) => l.kind === "gr" && l.gr);
    const addrs = this.addrs();
    const register = (): Promise<void> => {
      // Superseded before this one's turn came — another face, another band, or a close.
      // Not registered at all, rather than registered and immediately taken down.
      if (gen !== this.subGen) return Promise.resolve();
      return subscribeMeters(this.store, addrs, (msg) => {
        // The GR peak folds here, not off the store: the store is last-write-win, so
        // a batch carrying more than one frame for an address would drop all but the
        // last before any reader saw them.
        for (const lane of grLanes) {
          const gr = lane.gr as readonly [number, number];
          if (msg.meterId !== gr[0] || msg.x !== gr[1]) continue;
          const db = decodeGrDb(msg.value);
          const p = this.peakFor(lane.key, 0);
          if (p.db === null || db < p.db) {
            p.db = db;
            p.at = Number.NaN;
          }
        }
      })
        .then((unsub) => {
          // Superseded while in flight (a re-scope, or a close) — drop the handle here
          // rather than installing it over the live one, which would leak the older
          // registration at the broker.
          if (this.isOpen() && gen === this.subGen) this.unsub = unsub;
          else unsub();
        })
        .catch((e: unknown) => {
          // A superseded registration's failure belongs to nothing on screen, and
          // `onMeterError` ends the Live session — so a face left behind must not be able
          // to close the session that the face now open is being served by.
          if (gen === this.subGen) this.hooks.onMeterError(e instanceof Error ? e.message : String(e));
        });
    };
    // One registration in flight at a time. A session holds ONE meter subscription — the
    // control worker unregisters its whole address set and registers the new one on every
    // subscribe — so two overlapping ones land in whatever order the transport delivers
    // them rather than the order the faces were pressed: the set left registered is the
    // face that was left, and this screen's handle then unsubscribes addresses the later
    // call had already replaced. The meters stop with nothing reporting a failure. Chained
    // on settlement, not on success, so one refusal does not strand it.
    // With nothing in flight it runs here rather than a microtask later: the slot is free,
    // and the queue exists to order overlapping registrations, not to delay the first.
    const run = (): Promise<void> => {
      this.subBusy = true;
      return register().finally(() => {
        this.subBusy = false;
      });
    };
    this.subChain = this.subBusy ? this.subChain.then(run, run) : run();
    this.startPaint();
  }

  /** Run the frame loop unless it runs already or there is nothing to paint for. It stops
   *  itself once every lane rests (paint), and a reading that changes and a paint outside the
   *  loop that leaves a peak hold to time start it again. A reduction the subscription folds
   *  into a peak wakes it through the store: deeper than the held peak, it is deeper than the
   *  last reading the store holds too, so the store's value changes. */
  private startPaint(): void {
    if (this.raf || !this.isOpen() || !this.hooks.isLive()) return;
    let last = 0;
    const tick = (now: number): void => {
      // Queued before the paint, so a paint that finds every lane at rest cancels this frame.
      this.raf = requestAnimationFrame(tick);
      if (now - last < FRAME_MS) return;
      last = now;
      const showText = this.paintN++ % READOUT_EVERY === 0;
      if (!this.paint(now, showText)) return;
      // No frame would draw anything until a reading changes. The readouts are brought to the
      // readings only once they have held still for READOUT_SETTLE_MS: a level that rises comes
      // to rest after each of its readings, and rewriting every readout at each stop would
      // refresh them more often than the loop's own cadence.
      this.stopPaint();
      if (!showText) this.settle = window.setTimeout(() => this.settleReadouts(), READOUT_SETTLE_MS);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private stopPaint(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.settle) clearTimeout(this.settle);
    this.settle = 0;
  }

  /** The readings have held still since the loop stopped: bring the readouts to them, which
   *  the loop's last frame did not do unless it was a readout frame. */
  private settleReadouts(): void {
    this.settle = 0;
    if (this.raf || !this.isOpen() || !this.hooks.isLive()) return;
    if (!this.paint(Number.NaN, true)) this.startPaint();
  }

  /** A paint outside the frame loop: a rebuild, or Live sync ending. One that leaves a peak
   *  hold to time starts the loop, which is what times it. */
  private paintOnce(): void {
    if (!this.paint(Number.NaN, this.paintN++ % READOUT_EVERY === 0)) this.startPaint();
  }

  private stopMeters(): void {
    this.stopPaint();
    // Supersede a registration still in flight, so its handle is dropped rather than
    // installed after this teardown.
    this.subGen++;
    this.subSig = "";
    this.unsub?.();
    this.unsub = null;
    this.store.clear();
    this.peaks.clear();
    this.barCache.clear();
  }

  private peakFor(laneKey: string, side: number): PeakHold {
    let list = this.peaks.get(laneKey);
    if (!list) this.peaks.set(laneKey, (list = []));
    return (list[side] ??= noPeak());
  }

  // ---------------------------------------------------------------- scales

  /** Fraction of the ruler a level occupies (0 at the floor, 1 at 0 dBFS). */
  private frac(db: number): number {
    const lo = this.p().loDb;
    return clamp01((db - lo) / (HI_DB - lo));
  }

  /** Fraction of a lane a reading fills. A reduction grows downward from 0, and reads
   *  either on the level ruler's own dB per pixel (a gate's runs the whole ruler) or
   *  on a full scale of its own (a compressor's is a few dB, and would sit invisible
   *  on a 54 dB ruler — its lane is labelled separately). */
  private laneFrac(lane: DynLane, db: number): number {
    if (lane.kind !== "gr") return this.frac(db);
    const p = this.p();
    return clamp01(Math.abs(db) / (HI_DB - p.loDb));
  }

  /** The reading a lane's readout prints when it has two bars: the louder side for a
   *  level (the console's own rule), the deeper for a reduction. */
  private fold(lane: DynLane, a: number, b: number): number {
    return lane.kind === "gr" ? Math.min(a, b) : Math.max(a, b);
  }

  // ---------------------------------------------------------------- painting

  /** One frame, at `now` on the frame clock. The feed is 10 Hz and no interpolation is
   *  applied, so a frame carries nothing new unless a reading changed or a peak hold ran out:
   *  every write below is behind a dirty check, and the readout text (`showText`) is
   *  throttled further, matching the console's paintMeters — a text write relayouts its cell
   *  whether or not the string changed.
   *
   *  A paint outside the loop passes NaN and times no peak hold: a peak it takes is timed by
   *  the loop's next frame. Answers whether every lane rests, that is, whether no later frame
   *  would draw anything until a reading changes. */
  private paint(now: number, showText: boolean): boolean {
    const live = this.hooks.isLive();
    const m = t().dynTuning;
    let rest = true;

    for (const [index, lane] of this.lanes.entries()) {
      const sides = this.laneReadings(index, lane, live);
      // dB off what the BAR is drawn from, where that is not the reading itself. The peak
      // is shortened too, or it would hold at a depth the bar never reaches; the readout
      // below still prints the reduction the meter reported.
      const off = lane.grOffsetDb ?? 0;
      let value: number | null = null;
      let peak: number | null = null;
      for (let i = 0; i < sides.length; i++) {
        const db = sides[i];
        const p = this.peakFor(lane.key, i);
        // Both rulers grow with the displayed magnitude, so "further along the lane"
        // is one comparison for every lane — no level/reduction branch.
        if (
          db !== null &&
          (p.db === null || this.laneFrac(lane, db) > this.laneFrac(lane, p.db) || now - p.at > PEAK_HOLD_MS)
        ) {
          p.db = db;
          p.at = now;
        } else if (p.db !== null && Number.isNaN(p.at)) p.at = now;
        // A peak held away from its reading falls back to it when the hold runs out, and a
        // peak not yet timed is timed by the next frame: either way a later frame draws it.
        if (p.db !== null && (Number.isNaN(p.at) || (db !== null && p.db !== db))) rest = false;
        const bar = db === null || !off ? db : Math.min(0, db + off);
        const pk = p.db === null || !off ? p.db : Math.min(0, p.db + off);
        this.setBar(lane, i, bar === null ? 0 : this.laneFrac(lane, bar), pk === null ? 0 : this.laneFrac(lane, pk));
        if (db !== null) value = value === null ? db : this.fold(lane, value, db);
        if (p.db !== null) peak = peak === null ? p.db : this.fold(lane, peak, p.db);
      }
      this.readings.set(lane.key, value);
      if (showText) {
        this.setReadout(
          lane.key,
          value === null ? m.noReading : value.toFixed(1),
          peak === null ? m.noReading : peak.toFixed(1),
        );
      }
    }
    // Only a SEGMENT with an overlay has anything to redraw when a reading moves; the
    // EQ's plot is static and the side-chain segment's is frequency, and repainting either
    // per feed frame was ~10 full-canvas blits a second for no pixel change.
    if (this.canvas && (this.plotDirty || (this.liveOverlay && this.liveDirty()))) this.drawPlot();
    return rest;
  }

  /** A lane's current reading per bar, into that lane's scratch: [L] or [L, R] for a level
   *  tap, [reduction] for a GR lane, and nulls with no feed (so the bars reset). */
  private laneReadings(index: number, lane: DynLane, live: boolean): (number | null)[] {
    const out = this.scratch[index];
    if (lane.kind === "gr") {
      out[0] = live ? this.store.readGr(lane.gr) : null;
      return out;
    }
    const r = live ? this.store.readingTap(lane.tap ?? null) : null;
    if (lane.foldSides) {
      out[0] = r ? lane.foldSides(r.l, r.stereo ? r.r : null) : null;
      return out;
    }
    out[0] = r?.l ?? null;
    if (out.length === 2) out[1] = r?.r ?? null;
    return out;
  }

  /** Has anything the overlay draws moved since the last frame? The plot is static apart
   *  from it, and it only moves when a reading does. Compared in place: this runs 30×/s in
   *  a loop the rest of this file keeps allocation-free. */
  private liveDirty(): boolean {
    let moved = this.plotDirty;
    for (let i = 0; i < this.lanes.length; i++) {
      const now = this.readings.get(this.lanes[i].key) ?? null;
      if (this.liveLast[i] !== now) {
        this.liveLast[i] = now;
        moved = true;
      }
    }
    return moved;
  }

  private setBar(lane: DynLane, side: number, value: number, peak: number): void {
    const refs = this.bars.get(lane.key)?.[side];
    if (!refs) return;
    let cache = this.barCache.get(lane.key);
    if (!cache) this.barCache.set(lane.key, (cache = []));
    const c = (cache[side] ??= { v: -1, p: -1 });
    // Quantize to the pixel the transform can actually resolve, so an idle lane
    // stops writing at all rather than churning the last decimals.
    const v = Math.round(value * 1000);
    const p = Math.round(peak * 1000);
    if (c.v !== v) {
      c.v = v;
      refs.shade.style.setProperty("--lvl", (v / 1000).toFixed(3));
    }
    if (c.p !== p) {
      c.p = p;
      refs.peak.style.setProperty("--pk", (p / 1000).toFixed(3));
      refs.peak.classList.toggle("off", p <= 0);
    }
  }

  private setReadout(laneKey: string, value: string, peak: string): void {
    const r = this.readouts.get(laneKey);
    if (!r) return;
    // Both strings are compared before either is built: `t()` and the template together
    // cost more than the comparison, and an idle lane changes neither.
    if (r.lastP === peak && r.lastV === value) return;
    const peakText = `${t().dynTuning.peakPrefix} ${peak}`;
    if (r.lastV !== value) {
      r.lastV = value;
      setLevelText(r.v, value);
    }
    if (r.lastP !== peak) {
      r.lastP = peak;
      setLevelText(r.p, peakText);
    }
  }

  // ---------------------------------------------------------------- plan I/O

  private vals(): Record<string, unknown> {
    return this.p().read(this.ctx());
  }

  /** Writes nothing while closed, which also covers a native range whose drag the engine
   *  goes on driving after the screen is hidden. */
  private setVals(patch: Record<string, number | boolean>): void {
    if (this.stalePress || !this.isOpen()) return;
    const ctx = this.ctx();
    this.hooks.onUpdateNodeParams(this.nodeId, this.p().patch(ctx, patch), this.p().written?.(ctx, patch));
  }

  /** The value of one parameter, falling back to the catalog's own default — so the
   *  screen and the field table cannot drift apart on what "unset" means. */
  private val(key: string): number {
    const v = this.vals()[key];
    return typeof v === "number" ? v : (this.fields.find((f) => f.key === key)?.def ?? 0);
  }

  /** The values a curve reads, snapshotted ONCE for the draw.
   *
   *  `read` rebuilds a record of every row from the plan, and a curve asks for a dozen
   *  values — the multi-band compressor's figure asks for thirteen. Resolved per `get`,
   *  one redraw rebuilt that record thirteen times for data that cannot change inside a
   *  frame, on a path the plot's dirty flag runs at frame rate. */
  private values(): DynValues {
    const vals = this.vals();
    return {
      get: (k) => {
        const v = vals[k];
        return typeof v === "number" ? v : (this.fields.find((f) => f.key === k)?.def ?? 0);
      },
    };
  }

  /** How each non-editable row renders, resolved once per render: it can only change
   *  through a path that re-renders, and the pointer handlers below consult it on every
   *  move. */
  private states: ReadonlyMap<string, SettingsRowOptions> = NO_STATES;

  private capLocked(): boolean {
    return this.states.get(this.capKey)?.locked === true;
  }

  /** The field the cap edits. Its step and its label belong to the field table, not to
   *  this class — a cap on a 0.5 dB value must not be quantized to whole dB by its host. */
  private capField(): DynField | undefined {
    return this.fields.find((f) => f.key === this.capKey);
  }

  private setCapFromFrac(f: number): void {
    if (!this.capKey || this.capLocked()) return;
    const lo = this.p().loDb;
    const step = this.capField()?.step ?? 1;
    const db = Math.round((lo + clamp01(f) * (HI_DB - lo)) / step) * step;
    if (db !== this.vals()[this.capKey]) this.setVals({ [this.capKey]: db });
    this.syncCap();
  }

  private syncCap(): void {
    if (!this.capKey) return;
    const db = this.val(this.capKey);
    // The ruler spans 54-72 dB over the slot height, so most consecutive moves
    // resolve to the same rounded value. `--pos` drives `top` (unregistered, so it
    // dirties layout) and the readout writes textContent, which relayouts its cell
    // whether or not the string changed — the same reason paint() throttles its own.
    if (db === this.syncedCap) return;
    this.syncedCap = db;
    if (this.cap) {
      this.cap.style.setProperty("--pos", ((1 - this.frac(db)) * 100).toFixed(2) + "%");
      this.cap.setAttribute("aria-valuenow", String(db));
      this.cap.setAttribute("aria-valuetext", formatDyn(db, this.capField()?.unit ?? "db"));
    }
    if (this.capSlider && Number(this.capSlider.value) !== db) this.capSlider.value = String(db);
    if (this.capVal) setLevelText(this.capVal, formatDyn(db, this.capField()?.unit ?? "db"));
    this.markPlotDirty();
  }

  /** Bound once: `drawLive` takes it per redraw, and a fresh closure there would allocate
   *  in the paint loop. */
  private readonly readLane = (key: string): number | null => this.readings.get(key) ?? null;

  /** The static half of the plot changed (a parameter, size or theme), so the next frame
   *  redraws it instead of only moving the overlay — and if there is no frame loop, on a
   *  frame of its own. The loop only runs while the meters are fed and moving, so without
   *  it (the browser build, any offline edit, or a live session whose readings hold still) a
   *  slider moved the value and left the curve on the last parameters it was drawn with
   *  until something re-rendered the screen.
   *  Coalesced rather than drawn here: a drag fires `input` per pointermove, and the EQ's
   *  layer is a per-pixel response evaluation — drawing inline was 2-4× the redraws, inside
   *  the handler that is delaying the next event. */
  private markPlotDirty(): void {
    this.plotDirty = true;
    if (this.raf || this.redrawRaf) return;
    this.redrawRaf = requestAnimationFrame(() => {
      this.redrawRaf = 0;
      this.drawPlot();
    });
  }

  // ---------------------------------------------------------------- rendering

  /** Rebuild the box. `carryFocus` hands keyboard focus from a control in the old box to
   *  the same control in the new one — the rebuild replaces every element, so focus would
   *  otherwise fall to the body on every rebuild, the operator's own ON/OFF press included. */
  private render(carryFocus = true): void {
    const m = t();
    const proc = this.proc;
    if (!proc) return;
    const g = m.dynTuning;
    const restoreFocus = carryFocus
      ? preserveFocus(
          this.box,
          (active) => this.focusMark(active),
          (mark) => this.focusTarget(mark),
        )
      : null;
    this.readTokens();
    this.box.replaceChildren();
    this.bars.clear();
    this.readouts.clear();
    // The elements the paint loop writes to are new, so the write caches have to go
    // with them: a cached value equal to the incoming one would skip the first write
    // and leave a freshly built bar empty until the level next changed.
    this.barCache.clear();
    this.cap = null;
    this.canvas = null;
    this.capKey = this.lanes.find((l) => l.cap)?.cap ?? "";
    this.capSlider = null;
    this.capVal = null;
    this.plotDirty = true;
    this.liveOverlay = !!proc.drawLive && (proc.liveOn?.(this.ctx()) ?? true);
    this.plotSize = { w: 0, h: 0 };
    this.geoCache = null;
    this.liveLast = [];
    // The readout cells are rebuilt empty, and the paint below is the only thing
    // that fills them — without resetting the throttle counter a re-render landing
    // on a skipped frame (every bar switch, since render() paints once) left them
    // blank until the next feed tick, or forever with no session.
    this.paintN = 0;
    this.syncedCap = Number.NaN;
    this.states = proc.rowStates?.(this.ctx(), this.vals()) ?? NO_STATES;

    const title = el("h2", "");
    title.id = "dyn-screen-title";
    const ch = el("span", "gt-ch");
    ch.textContent = proc.nodeLabel?.(this.ctx()) ?? channelLabel(this.hooks.getModel(), this.nodeId);
    const name = el("span", "");
    name.textContent = proc.title(m, this.ctx());
    title.append(ch, name);
    // The title names the screen by the channel's spoken form (ui/glyph.ts, spoken).
    if (spoken(ch.textContent) !== ch.textContent)
      title.setAttribute("aria-label", `${spoken(ch.textContent)} ${name.textContent}`);

    const grid = el("div", "prefs-grid");
    // A bank of faces reserves one height for all of them. Its faces carry different row
    // counts and different displays, so without the reserve the modal resizes under the
    // pointer on every press of the segment that moves between them. What the reserve
    // costs is blank space below the shorter faces; `.gt-faced`'s `min-height` in
    // style.css says what the reserve is sized to, along with what it yields to.
    if (proc.banked) grid.classList.add("gt-faced");
    if (this.faceReserve !== null) grid.style.setProperty("--gt-face-min", `${this.faceReserve}px`);
    // A reversed panel is one class plus the DOM order, not a second layout: it is still one
    // flexible track and one fixed one. What moves is which side holds each, and how wide
    // the fixed one is.
    const display = this.displayColumn(proc);
    const controls = this.controlColumn(m);
    if (this.paramsFirst) grid.classList.add("gt-paramsleft");
    // A rack of faders takes the whole width, with the controls below it: thirty-one faders at a
    // size a pointer can hold need more than a column beside the controls leaves them.
    if (this.faderRack) grid.classList.add("gt-rackfull");
    grid.append(...(this.paramsFirst ? [controls, display] : [display, controls]));

    const actions = el("div", "consent-actions");
    const close = el("button", "consent-btn-secondary");
    close.textContent = g.close;
    close.addEventListener("click", () => this.close());
    actions.append(close);

    this.box.append(title, grid, actions);
    this.syncCap();
    this.paintOnce();
    restoreFocus?.();
  }

  /**
   * Where keyboard focus sits in the box, as the key the rebuilt box is searched by: a value
   * row by the field it edits, a control with an id by that id, and anything else by its
   * position among the box's controls plus the classes that say what it is.
   *
   * The position is counted over every control the box builds, tab stop or not, so a lock
   * that takes the cap or the plot out of the tab order does not move the controls after it.
   * The classes leave out the ones that say what STATE a control is in — a pressed choice,
   * a lock, a MIDI arming — since pressing a choice is exactly what rebuilds it.
   */
  private focusMark(active: HTMLElement): FocusMark | null {
    const idx = screenControls(this.box).indexOf(active);
    if (idx < 0) return null;
    return {
      dyn: active instanceof HTMLInputElement ? active.dataset.dyn : undefined,
      id: active.id || undefined,
      idx,
      shape: controlShape(active),
    };
  }

  /** The control a focus mark names in the rebuilt box, or null — dropping the focus is
   *  the outcome where the control is gone, or locked by the rebuild. A field key that no
   *  longer has a row names nothing, rather than falling through to a position. */
  private focusTarget(mark: FocusMark): HTMLElement | null {
    let hit: HTMLElement | null | undefined;
    if (mark.dyn !== undefined) {
      hit = [...this.box.querySelectorAll<HTMLInputElement>("input[data-dyn]")].find((i) => i.dataset.dyn === mark.dyn);
    } else {
      const byId = mark.id === undefined ? null : document.getElementById(mark.id);
      if (byId && this.box.contains(byId)) hit = byId;
      else {
        const at = screenControls(this.box)[mark.idx];
        if (at && controlShape(at) === mark.shape) hit = at;
      }
    }
    if (!hit || (hit as HTMLButtonElement).disabled || hit.getAttribute("aria-disabled") === "true") return null;
    return hit;
  }

  private displayColumn(proc: DynProcessor): HTMLElement {
    const ctx = this.ctx();
    const bar = proc.bar?.(ctx);
    const col = el("div", "prefs-col");
    // Every display starts at the same height, whether its processor carries a bar or not.
    // Across screens that is what keeps the plot and the lane rack in one place as the
    // operator moves between GATE, COMP, DUCKER and the bank. Reserved through the same
    // builder rather than with a margin, so the space is whatever a bar that does get
    // drawn actually occupies — a constant would be measured once and then track nothing.
    // The reserve either way when the bar has moved to the controls column: the space is
    // what keeps every display starting at the same height, and the bar itself is what
    // moved — not the room it takes.
    col.append(bar ? this.displayBar(bar) : this.reservedBar());
    col.append(
      proc.display({ lanes: () => this.laneRack(), plot: () => this.plotBox(), faders: () => this.faderRackEl() }, ctx),
    );
    col.append(this.hintLine(proc, ctx));
    return col;
  }

  /** The display bar's space, with nothing in it. `visibility: hidden` rather than a
   *  height: it keeps the box and takes the heading and the button out of the tab order
   *  and the accessibility tree, which is what an empty reserve has to do.
   *
   *  It carries no WORDS, only the blank that holds a line box. A bar's height is its font
   *  and its padding, so a blank one reserves what a drawn one occupies; a labelled one
   *  reserves its label as well — a width nobody can see, which a narrow display column
   *  cannot hold and the grid then takes a horizontal scrollbar for, and a line count that
   *  puts the reserve at a different height on each screen. */
  private reservedBar(): HTMLElement {
    const sec = this.displayBar({
      label: BLANK_RESERVE,
      items: [{ label: BLANK_RESERVE, id: "", sel: 0 }],
      inert: true,
    });
    sec.classList.add("gt-reserved");
    return sec;
  }

  /**
   * Move to a sibling face. The screen stays open on the same node, so the modal, the
   * app-wide inert hold and the meter registration all survive; what changes is which
   * descriptor answers, and with it the fields, the lanes and the address set.
   *
   * `refresh` does the rest — it re-binds, re-subscribes when the addresses moved, and
   * rebuilds — so the address comparison is not written a second time here, and neither
   * is the verdict on a face that will not bind: `rebind` CLOSES the screen there, which
   * is the position it already takes when a follow switches the bank away underneath one.
   * Answering here instead would leave a pressed segment doing nothing at all. The peak
   * holds go, because a lane key means a different tap on the next face and a hold carried
   * across would print one tap's peak under another's caption.
   *
   * `sel` is the segment to arrive on, where the bar names one — two of its items reach the
   * same face and differ only in this. Without one the face takes what it always took: the
   * remembered selection, or the first.
   */
  private showFace(next: DynProcessor, sel?: number): void {
    if (!this.proc || next === this.proc) return;
    this.proc = next;
    this.sel = sel ?? (next.persistSel ? (this.sels[next.key] ?? 0) : 0);
    this.peaks.clear();
    this.refresh();
  }

  /**
   * Press a segmented bar's button. Both bars rebuild the DOM they are part of, so the
   * button that was pressed is replaced and `document.activeElement` falls back to the
   * body — a keyboard user selecting a face or a band lands nowhere and has to tab in
   * from the top of the dialog again. Focus goes back onto the NEW button carrying the
   * same id, and only when the press came from a focused button, so a mouse press is
   * left as it was.
   */
  private pressSegment(id: string, act: () => void): void {
    const refocus = document.activeElement instanceof HTMLElement && document.activeElement.id === id;
    act();
    if (refocus) document.getElementById(id)?.focus({ preventScroll: true });
  }

  /**
   * Which segment reads as pressed. A bar whose items stand in front of a whole bank is
   * asking about the face AND the selection within it, and the host is the only place that
   * knows both. The fallback to the face alone is what a face whose selection is something
   * else entirely needs — the EQ face's `sel` is a band, so no item's `sel` ever equals it.
   */
  private currentSegment(bar: DynBar): number {
    if (!bar.items.some((it) => it.face)) return this.sel;
    const exact = bar.items.findIndex((it) => it.face === this.proc && it.sel === this.sel);
    return exact >= 0 ? exact : bar.items.findIndex((it) => it.face === this.proc);
  }

  /** The segmented bar over the display, in the heading of the section it sits in. */
  private displayBar(bar: DynBar): HTMLElement {
    const sec = settingsSection(bar.label);
    const h = sec.firstElementChild as HTMLElement;
    const seg = el("span", "udk-banks gt-modes");
    const current = this.currentSegment(bar);
    for (const [i, item] of bar.items.entries()) {
      const b = el("button", "") as HTMLButtonElement;
      b.id = item.id;
      b.textContent = item.label;
      b.setAttribute("aria-pressed", String(!bar.inert && current === i));
      if (bar.inert) b.disabled = true;
      else b.addEventListener("click", () => this.pressSegment(item.id, () => this.pickSegment(item)));
      seg.append(b);
    }
    if (bar.inert) seg.classList.add("inert");
    h.append(seg);
    return sec;
  }

  /** The line under the display. The hint is the plot's — a fader cap on a meter
   *  explains itself, a plot does not say what it is showing — but its box is reserved
   *  whatever the display shows. Adding it only in one mode made the modal grow by its
   *  height on every switch, which moves the Close action and the parameter rows under
   *  the pointer. `gt-note` reserves a fixed height, which is what keeps a longer string
   *  from silently reintroducing the jump — and from being cut, which one line did on any
   *  window narrower than a wide desktop (E2E pins both). Three lines on every screen,
   *  the faced bank included (`style.css`, `.gt-note`). */
  private hintLine(proc: DynProcessor, ctx: DynCtx): HTMLElement {
    const hint = el("p", "gt-note");
    // `offNote` outranks `hint`, in one place rather than inside each descriptor's own
    // hint: what the operator has to be told first is that nothing here is reaching the
    // signal. `DynProcessor.offNote` carries why the two cannot share the line.
    const text = proc.offNote(ctx) ?? proc.hint?.(ctx);
    if (text) hint.textContent = text;
    else hint.setAttribute("aria-hidden", "true");
    return hint;
  }

  /** A segment was pressed. An item naming a face moves to it and arrives on the segment
   *  the item names; one that does not is a selection within the face on screen. Pressing
   *  the face already on screen falls through to the selection, which is what makes COMP
   *  and Side Chain switch between each other rather than do nothing. */
  private pickSegment(item: DynBarItem): void {
    if (item.face && item.face !== this.proc) this.showFace(item.face, item.sel);
    else this.select(item.sel);
  }

  /**
   * The segmented bar picked something else. It can change the binding (the EQ's fields
   * differ per band — only LOW and HIGH carry a filter type), so it rebinds before
   * rebuilding.
   *
   * A segment can also change the LANES, and then the addresses: the SSMCS bank's COMP face
   * carries the side-chain tap on its filter segment and not on its curve. So the same
   * registration check `refresh` makes is made here — without it the lane a segment just
   * put on screen asks the store for an address the broker was never told to stream, and
   * shows a floor bar and a "—" for a signal that is present.
   */
  private select(i: number): void {
    if (i === this.sel || !this.proc) return;
    this.sel = i;
    if (this.proc.persistSel) {
      this.sels = { ...this.sels, [this.proc.key]: i };
      saveJson(SEL_STORE, this.sels);
    }
    this.rebuild();
  }

  /** Re-register the meters when the lane set's addresses no longer match what the broker
   *  was asked for. `open()` does not go through it — it registers unconditionally right
   *  after its first bind — so every OTHER path that can move the addresses does. */
  private resubscribeIfMoved(): void {
    if (!this.hooks.isLive() || this.addrSig() === this.subSig) return;
    this.stopMeters();
    this.startMeters();
  }

  private laneRack(): HTMLElement {
    const proc = this.p();
    const box = el("div", "gt-ladderbox");
    const row = el("div", "gt-ladders");
    row.append(this.tickColumn(proc.loDb, proc.tickStep, (db) => this.frac(db)));
    let host: HTMLElement | null = null;
    for (const lane of this.lanes) {
      if (lane.sameSlot && host) {
        this.laneBars(lane, host);
        continue;
      }
      const built = this.laneColumn(lane);
      row.append(built.el);
      host = built.slot;
    }
    box.append(row);
    return box;
  }

  /** A tick column sharing the slots' grid row, so a tick and a level sit in one
   *  coordinate space. `place` maps a value to its fraction up the column. */
  private tickColumn(loDb: number, step: number, place: (db: number) => number): HTMLElement {
    const col = el("div", "gt-lcol");
    const scale = el("div", "gt-scale");
    // Stop one step short of the floor: a label centred on the bottom edge would
    // hang into the caption row below it.
    for (let db = HI_DB; db > loDb; db -= step) {
      const tick = el("span", "t");
      tick.textContent = String(db);
      tick.style.bottom = (place(db) * 100).toFixed(2) + "%";
      scale.append(tick);
    }
    // An empty caption of the same height as its neighbours, so the tick column's grid
    // row matches the slots' and a tick lines up with a level.
    //
    // The space is non-breaking on purpose: an ordinary one collapses to nothing, the
    // element then generates no line box, and `.gt-lcol`'s `1fr auto` hands the difference
    // to the scale — it stands taller than the slot beside it, the two share a top edge and
    // drift apart linearly down to the floor, and a tick points at a level it is not level
    // with.
    const spacer = el("span", "gt-cap-label");
    spacer.setAttribute("aria-hidden", "true");
    spacer.textContent = "\u00a0";
    col.append(scale, spacer);
    return col;
  }

  /** One lane's bars, into a slot. Separate from the column so a merged lane can put
   *  its own into the column before it. */
  private laneBars(lane: DynLane, slot: HTMLElement): void {
    const isGr = lane.kind === "gr";
    const sides = laneSideCount(lane);
    const refs: BarRefs[] = [];
    for (let i = 0; i < sides; i++) {
      const side = sides === 2 ? el("div", "gt-side") : slot;
      if (!isGr) {
        const bar = el("div", "gt-bar");
        bar.style.setProperty("--zy", (this.frac(METER_GREEN_TOP_DB) * 100).toFixed(2) + "%");
        bar.style.setProperty("--zr", (this.frac(METER_YELLOW_TOP_DB) * 100).toFixed(2) + "%");
        side.append(bar);
      }
      const shade = el("div", isGr ? "gt-shade gr" : "gt-shade");
      const peak = el("div", isGr ? "gt-peak gr off" : "gt-peak off");
      side.append(shade, peak);
      if (side !== slot) slot.append(side);
      refs.push({ shade, peak });
    }
    this.bars.set(lane.key, refs);
  }

  /** One lane: its bars, its caption and its cap if it carries one. Returns the slot as
   *  well, so a lane that
   *  merges into this one can be given it. */
  private laneColumn(lane: DynLane): { el: HTMLElement; slot: HTMLElement } {
    // Never a reduction: every GR lane sets `sameSlot`, so `laneRack` draws it into the
    // column before it and this builder is only ever asked for a level.
    const sides = laneSideCount(lane);
    const col = el("div", "gt-lcol");
    const slot = el("div", `gt-slot${sides === 2 ? " stereo" : ""}`);
    this.laneBars(lane, slot);
    // The cap goes BESIDE the slot, not in it. The slot clips — its level bar and its shade
    // have to stay inside the rounded frame — and the cap's focus ring reaches past the cap
    // on every side, so inside the slot the ring is drawn and never shown. The wrapper
    // carries the slot's own box, so the cap's percentage position is unchanged.
    const head = lane.cap ? el("div", "gt-capwrap") : slot;
    if (head !== slot) head.append(slot, this.capControl(head));
    col.append(head, capLabel(lane.caption ?? lane.label));
    return { el: col, slot };
  }

  /** A value as a fader cap on its own meter. The one gesture the lane rack exists
   *  for — it works because the value's dB and the meter's dBFS are the same
   *  coordinate. */
  private capControl(track: HTMLElement): HTMLElement {
    const cap = el("div", "gt-cap");
    cap.id = "dyn-threshold-cap";
    // A locked cap leaves the tab order and says it is disabled, the way the native row
    // beside it does when its control is disabled.
    const locked = this.capLocked();
    cap.tabIndex = locked ? -1 : 0;
    cap.setAttribute("role", "slider");
    // It moves up and down: without this a reader announces the horizontal default.
    cap.setAttribute("aria-orientation", "vertical");
    const field = this.capField();
    const m = t();
    cap.setAttribute(
      "aria-label",
      (field && this.p().fieldLabel?.(field, m, this.ctx())) ??
        (m.inspector.dyn as Record<string, string>)[this.capKey] ??
        "",
    );
    cap.setAttribute("aria-valuemin", String(this.capField()?.min ?? this.p().loDb));
    cap.setAttribute("aria-valuemax", String(HI_DB));
    if (locked) {
      cap.classList.add("locked");
      cap.setAttribute("aria-disabled", "true");
    }
    this.cap = cap;

    // The slot's rect is read once per gesture: reading it per move is a forced
    // layout in the subtree the meter loop is writing to, and the modal can
    // neither scroll nor resize while a pointer is down.
    let rect: DOMRect | null = null;
    const fromY = (clientY: number): void => {
      const r = (rect ??= track.getBoundingClientRect());
      this.setCapFromFrac(1 - (clientY - r.top) / r.height);
    };
    let dragging = false;
    let pointer: number | null = null;
    cap.addEventListener("pointerdown", (e) => {
      cap.setPointerCapture(e.pointerId);
      rect = track.getBoundingClientRect();
      dragging = true;
      pointer = e.pointerId;
      this.drag = { pointerId: e.pointerId, end };
      e.preventDefault();
    });
    // The drag follows the pointer that started it: another pointer moving over the cap, or
    // released on it, is not that pointer.
    cap.addEventListener("pointermove", (e) => {
      if (dragging && e.pointerId === pointer) fromY(e.clientY);
    });
    const end = (): void => {
      dragging = false;
      rect = null;
      if (this.drag?.end === end) this.drag = null;
      // Dropped with the gesture, for the reason dom.ts's trackDrag states: the blur
      // end is the one no engine follows with a release of its own.
      if (pointer !== null && cap.hasPointerCapture(pointer)) cap.releasePointerCapture(pointer);
      pointer = null;
    };
    const ownEnd = (e: PointerEvent): void => void (e.pointerId === pointer && end());
    cap.addEventListener("pointerup", ownEnd);
    cap.addEventListener("pointercancel", ownEnd);
    // A press on the track jumps the cap, matching the console faders. On the wrapper rather
    // than on the meter, so the strip either side of the cap answers a press the same way the
    // meter does — the cap is the wrapper's child and the slot's sibling.
    track.addEventListener("pointerdown", (e) => {
      if (e.target === cap) return;
      rect = track.getBoundingClientRect();
      fromY(e.clientY);
    });
    cap.addEventListener("keydown", (e) => {
      // One field step per arrow, six per page — the same relation the range inputs have.
      const unit = this.capField()?.step ?? 1;
      const steps =
        e.key === "PageUp" ? 6 : e.key === "PageDown" ? -6 : e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
      // Home and End go to the ends of the cap's range, as they do on the plot beside it.
      const end = e.key === "Home" ? (this.capField()?.min ?? this.p().loDb) : e.key === "End" ? HI_DB : null;
      if ((!steps && end === null) || this.capLocked()) return;
      e.preventDefault();
      const lo = this.p().loDb;
      const next = Math.min(HI_DB, Math.max(lo, end ?? this.val(this.capKey) + steps * unit));
      this.setVals({ [this.capKey]: next });
      this.syncCap();
    });
    return cap;
  }

  /** Measure the canvas once, after the modal is visible. Doing it in the frame
   *  loop is a forced layout read straight after that frame's DOM writes. */
  /** Re-attach the size watch to whatever canvas the current render produced. Called on
   *  open and after every rebuild, since `render()` replaces the element. A no-op where
   *  ResizeObserver is absent (jsdom without a polyfill), which costs only the resize
   *  case those environments cannot produce anyway. */
  private watchPlotSize(): void {
    this.plotResize?.disconnect();
    this.plotResize = null;
    const cv = this.canvas;
    if (!cv || typeof ResizeObserver === "undefined") return;
    this.plotResize = new ResizeObserver(() => this.measure());
    this.plotResize.observe(cv);
  }

  measure(): void {
    const cv = this.canvas;
    if (!cv) return;
    const w = Math.max(240, cv.clientWidth);
    const h = cv.clientHeight;
    if (w === this.plotSize.w && h === this.plotSize.h) return;
    this.plotSize = { w, h };
    this.plotDirty = true;
    this.drawPlot();
  }

  private plotBox(): HTMLElement {
    const box = el("div", "gt-curvebox");
    const cv = document.createElement("canvas");
    cv.id = "dyn-curve";
    const hint = this.p().hint?.(this.ctx());
    if (hint) cv.setAttribute("aria-label", hint);
    this.canvas = cv;
    box.append(cv);

    const picks = this.p().plotPicks?.(this.ctx());
    if (picks) this.wirePlotPicks(cv, picks);

    // A press anywhere on the plot sets one value, for the processors that opt in.
    // Grips labelled T / R / G on the curve were tried and removed: they read as the
    // unit's own screen, and a press that missed one fell through to this same drag,
    // so pressing the gain grip moved the threshold instead.
    if (!this.p().plotDragsCap) return box;
    const apply = (e: PointerEvent): void => {
      const w = this.plotSize.w;
      const geo = this.geoCache;
      if (!w || !geo) return;
      this.setCapFromFrac((e.offsetX - geo.pad.l) / (w - geo.pad.l - geo.pad.r));
    };
    cv.addEventListener("pointerdown", (e) => {
      cv.setPointerCapture(e.pointerId);
      apply(e);
      // The move gate below is the capture itself, which a blur leaves standing, so
      // this drag ends by dropping it.
      const away = (): void => {
        end(e);
        if (this.drag?.end === away) this.drag = null;
      };
      this.drag = { pointerId: e.pointerId, end: away };
    });
    cv.addEventListener("pointermove", (e) => {
      if (cv.hasPointerCapture(e.pointerId)) apply(e);
    });
    const end = (e: PointerEvent): void => {
      if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
    return box;
  }

  /**
   * Make the plot's own targets selectable, by pointer and by keyboard.
   *
   * The keyboard half is not a nicety: these targets replaced a segmented bar, and a
   * segmented bar is operable from the keyboard. A canvas is a single focus stop, so the
   * arrow keys step within it and Home / End go to the ends — the same keys the bar's own
   * buttons answer. With nothing selectable the canvas leaves the tab order rather than
   * standing in it as a stop that does nothing.
   */
  private wirePlotPicks(cv: HTMLCanvasElement, picks: DynPlotPicks): void {
    if (picks.count <= 0) return;
    cv.tabIndex = 0;
    cv.classList.add("gt-pickplot");
    // A slider over the picks, which is what its keys already are: the arrows step, Home and
    // End go to the ends, and the value is the selected one, by name. The hint stays the
    // canvas's own name.
    cv.setAttribute("role", "slider");
    cv.setAttribute("aria-valuemin", "0");
    cv.setAttribute("aria-valuemax", String(picks.count - 1));
    cv.setAttribute("aria-valuenow", String(this.sel));
    cv.setAttribute("aria-valuetext", picks.label(this.sel));
    // Through `pressSegment` for the same reason the bar's buttons are: selecting rebuilds
    // the column, so the canvas the key was pressed on is replaced and focus falls to the
    // body — a keyboard user would land nowhere after one arrow press.
    const go = (i: number): void => {
      const next = Math.min(picks.count - 1, Math.max(0, i));
      if (next !== this.sel) this.pressSegment(cv.id, () => this.select(next));
    };
    cv.addEventListener("click", (e) => {
      const g = this.geoCache;
      const c = cv.getContext("2d");
      if (!g || !c) return;
      const i = picks.hit(c, g, { x: e.offsetX, y: e.offsetY });
      if (i !== null) go(i);
    });
    cv.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
      if (step !== undefined) go(this.sel + step);
      else if (e.key === "Home") go(0);
      else if (e.key === "End") go(picks.count - 1);
      else return;
      e.preventDefault();
    });
  }

  private controlColumn(m: Messages): HTMLElement {
    const g = m.dynTuning;
    const col = el("div", "prefs-col");
    const proc = this.p();
    const ctx = this.ctx();

    const params = settingsSection(g.parameters, proc.paramsTag?.(ctx));
    const labels = m.inspector.dyn as Record<string, string>;
    const label = (f: DynField): string => proc.fieldLabel?.(f, m, ctx) ?? labels[f.key] ?? f.key;
    // One snapshot for the whole column: `read()` walks the plan and allocates, and this
    // used to run once per field on top of once for the rows and once for the states.
    const vals = this.vals();
    const value = (key: string): number => {
      const v = vals[key];
      return typeof v === "number" ? v : (this.fields.find((f) => f.key === key)?.def ?? 0);
    };
    // These rows decide which other rows exist and which are read-only (COMP's
    // 1-knob and Auto Makeup hand values over to the device), so each one rebuilds
    // the column. The sliders deliberately do not — a rebuild mid-drag would drop
    // the pointer capture.
    const rowCtx: DynRowCtx = {
      ...ctx,
      midi: (row, key) => this.armable(row, key, ctx),
      live: () => this.ctx(),
      vals,
      states: this.states,
      set: (patch) => {
        this.setVals(patch);
        this.rebuild();
      },
      setValue: (patch) => this.setVals(patch),
    };
    const extra = proc.rows?.(rowCtx);
    // One container either way, so the ORDER the signal meets the controls in is the same
    // list in both layouts. In the grid every control is a card in the one panel — a
    // discrete one included — so `lead` and `tail` go INSIDE it rather than above and
    // below: appended to the column instead, a face's trailing selectors sat outside the
    // panel entirely, which is where the cabinet's SP Type and Mic Position were.
    const into = this.knobGrid ? el("div", "gt-knobs") : params;
    // The count reaches the stylesheet as a VALUE, the way the readout tiles' does, so a
    // descriptor can ask for any number and nothing silently answers with six.
    if (this.knobCols) into.style.setProperty("--gt-knob-cols", String(this.knobCols));
    if (extra?.lead) into.append(...extra.lead);
    // A `before` entry names the field it goes in front of, and a binding does not always
    // carry that field — reordering or renaming one is enough. Dropping the rows silently
    // would take a processor's only knee selector off the panel with nothing to see, so
    // what no field claimed is appended instead.
    const unclaimed = new Set(Object.keys(extra?.before ?? {}));
    // In a fader rack the fields are the display's, so this column carries none of them.
    for (const f of this.faderRack ? [] : this.fields) {
      const before = extra?.before?.[f.key];
      if (before) {
        unclaimed.delete(f.key);
        into.append(...before);
      }
      into.append(
        this.knobGrid
          ? this.knobCard(f, label(f), value(f.key), this.states.get(f.key))
          : this.paramRow(f, label(f), value(f.key), this.states.get(f.key)),
      );
    }
    for (const key of unclaimed) into.append(...(extra?.before?.[key] ?? []));
    if (extra?.tail) into.append(...extra.tail);
    if (into !== params) params.append(into);

    const ro = settingsSection(g.readouts);
    const cells = el("div", "gt-readouts");
    // The count reaches the stylesheet as a VALUE rather than as a class per count, so a
    // descriptor can ask for any number and nothing silently answers with three.
    cells.style.setProperty("--gt-ro-cols", String(this.readoutCols));
    for (const lane of this.lanes) cells.append(this.readoutCell(lane));
    ro.append(cells);

    // A rack's parameters section would be a heading over nothing, unless rows were put in it.
    const showParams = !this.faderRack || params.childElementCount > 1;
    col.append(...(proc.sections?.(rowCtx) ?? []), ...(showParams ? [params] : []), ro);
    return col;
  }

  /** The fields as a rack of vertical faders, in field order (`DynBinding.faderRack`). */
  private faderRackEl(): HTMLElement {
    const rack = el("div", "gt-faders");
    rack.style.setProperty("--gt-fader-cols", String(this.fields.length));
    const proc = this.p();
    const ctx = this.ctx();
    const vals = this.vals();
    const labels = t().inspector.dyn as Record<string, string>;
    for (const f of this.fields) {
      const v = vals[f.key];
      const label = proc.fieldLabel?.(f, ctx.m, ctx) ?? labels[f.key] ?? f.key;
      rack.append(this.faderCard(f, label, v as number, this.states.get(f.key)));
    }
    return rack;
  }

  /**
   * One continuous value as a vertical fader: its reading on top, the fader, its name under
   * it. The fader is the same `<input type="range">` every row carries, turned upright, so
   * the value, the step, the keyboard and the wheel stay the range's own contract.
   *
   * A value whose move changes which OTHER faders take edits (a graphic EQ's band leaving or
   * reaching 0 dB, against its twelve-band rule) re-reads the row states and re-locks the rack
   * in place rather than rebuilding it, which would drop the pointer capture of a drag still
   * in flight.
   */
  private faderCard(f: DynField, label: string, value: number, opts: SettingsRowOptions | undefined): HTMLElement {
    const card = el("div", "gt-fader" + (opts?.locked ? " locked" : ""));
    card.dataset.dynFader = f.key;
    const val = el("span", "param-val gt-val");
    val.dataset.dynVal = f.key;
    const input = document.createElement("input");
    input.type = "range";
    const range = dynPosRange(f);
    input.min = String(range.min);
    input.max = String(range.max);
    input.step = String(range.step);
    input.value = String(dynToPos(f, value));
    input.dataset.dyn = f.key;
    input.setAttribute("aria-label", spoken(label));
    input.setAttribute("aria-orientation", "vertical");
    const name = el("span", "lbl");
    name.textContent = label;
    const paint = (v: number): void => {
      const text = this.valueText(f, v);
      setLevelText(val, text);
      input.setAttribute("aria-valuetext", text);
      // The fill runs from 0 to the value, so a cut and a boost read as opposite directions.
      const at = (x: number): string => `${(((x - f.min) / (f.max - f.min)) * 100).toFixed(2)}%`;
      input.style.setProperty("--gt-zero", at(Math.min(Math.max(0, f.min), f.max)));
      input.style.setProperty("--gt-at", at(v));
    };
    paint(value);
    input.addEventListener("input", () => {
      const before = this.val(f.key);
      const v = dynFromPos(f, Number(input.value));
      paint(v);
      this.setVals({ [f.key]: v });
      this.syncReadouts();
      if ((before === 0) !== (v === 0)) this.relockRack();
    });
    wheelStep(input, () => this.hooks.midi?.learnActive());
    holdInertOnBlur(input, { live: () => this.box.querySelector<HTMLInputElement>(`input[data-dyn="${f.key}"]`) });
    if (opts?.locked) input.disabled = true;
    // Why the fader is shut, on the card for a pointer and on the fader for a screen reader: a
    // card one fader wide has no room for the tag the rows print.
    if (opts?.tag) {
      card.title = opts.tag;
      input.setAttribute("aria-description", opts.tag);
    }
    // The fader sits in a `ctl` box, the shape `armable` looks for, so a learn ring goes on it.
    const ctl = el("span", "ctl gt-faderctl");
    ctl.append(input);
    card.append(val, ctl, name);
    return this.armable(card, f.key, this.ctx());
  }

  /** Re-read the row states and apply them to the fader rack on screen, without a rebuild. */
  private relockRack(): void {
    const proc = this.p();
    this.states = proc.rowStates?.(this.ctx(), this.vals()) ?? NO_STATES;
    for (const card of this.box.querySelectorAll<HTMLElement>(".gt-fader")) {
      const key = String(card.dataset.dynFader);
      const state = this.states.get(key);
      const input = card.querySelector<HTMLInputElement>("input");
      card.classList.toggle("locked", state?.locked === true);
      card.title = state?.tag ?? "";
      if (state?.tag) input?.setAttribute("aria-description", state.tag);
      else input?.removeAttribute("aria-description");
      // A lock that keeps the fader assignable leaves it enabled while learn mode is on, as
      // `armable` left it.
      const held = state?.locked === true && !(state.assignable && this.hooks.midi?.learnActive());
      if (input && document.activeElement !== input) input.disabled = held;
    }
    // The control column prints what the change moved (a graphic EQ's count of free bands);
    // `refresh` redraws it now, or once the press in flight is released.
    this.refresh();
  }

  /**
   * Mark a parameter row as armable for MIDI learn and wire the arming, by the value
   * key it edits. Takes the ROW rather than the control: the ring goes on the control
   * (what the operator clicks) but the mapped dot goes on the row, and a control that
   * has not been appended yet has no row to reach through `closest`. `key` is the
   * descriptor's own; the id comes from the descriptor, so a locked row or an
   * unmappable one (an enum selector, which answers null) is simply left alone — the
   * same treatment the console gives a read-only chip. Returns the row, so it wraps
   * the `settingsRow(...)` call it decorates.
   */
  private armable(row: HTMLElement, key: string, ctx: DynCtx): HTMLElement {
    const midi = this.hooks.midi;
    // Every shape a control takes on these screens, the grid layout's two included. The
    // list carried only the row layout's, so a descriptor that named a control id would
    // arm its rows and silently not arm the same fields laid out as knob cards — the
    // asymmetry costs nothing today, because no insert-FX descriptor names one, and would
    // be invisible the moment one did.
    const control = row.querySelector<HTMLElement>(".ctl, .prefs-toggle, .con-knob, .prefs-switch");
    if (!control || !midi) return row;
    // A locked row's control is disabled; arming it would bind a mapping whose
    // writes the catalog refuses anyway — unless the lock is the sample rate's, whose
    // rows stay assignable. Such a row's controls are enabled while learn mode is on,
    // so a press reaches the arming listener, which takes every edit gesture there.
    const state = this.states.get(key);
    if (state?.locked && !state.assignable) return row;
    const id = this.p().controlId?.(ctx, key);
    if (!id) return row;
    if (state?.locked && midi.learnActive())
      for (const c of row.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(
        "button, select, input",
      ))
        c.disabled = false;
    markMidi(control, id, midi);
    armOnActivate(control, id, midi);
    // The mapped dot is the row's, not the control's. A console chip floats over the
    // strip with room around it; a screen row's control has none: the dot would land on
    // the value's last character at the cell's right corner and on the slider's own thumb
    // at its left one (a control parked at its minimum: amber on amber). The label gutter
    // is empty at every value.
    if (midi.isMapped(id)) row.classList.add("midi-mapped-row");
    return row;
  }

  /** Re-resolve and rebuild after a row that changes the shape of the screen. The
   *  rebind matters for a processor whose fields depend on its own values (the EQ's
   *  bands are the device's while 1-knob is on). */
  private rebuild(): void {
    if (!this.rebind()) return;
    // A rebind can move the lane set, and then the addresses: the SSMCS bank's COMP face
    // carries the side-chain tap on its filter segment and not on its curve. Without this
    // the lane a rebuild just put on screen asks the store for an address the broker was
    // never told to stream, and shows a floor bar and a "—" for a signal that is present.
    this.resubscribeIfMoved();
    this.render();
    this.measure();
    // render() replaced the canvas, so the size watch has to be re-attached to it.
    this.watchPlotSize();
  }

  /**
   * One continuous value as a rotary knob: its name, its reading, and the knob under
   * them, boxed.
   *
   * The value INSIDE it is the same `<input type="range">` every other row carries, laid
   * over the knob face and painted away: the value, the step, the keyboard and the wheel gate
   * stay the range's own contract. The pointer is the face's, and so is the MIDI arming. A range
   * is a horizontal slider, so pressed directly it jumps to wherever the press lands on a
   * track nobody can see and ignores the vertical drag a knob is turned with; the face
   * instead takes the console knob's drag — vertical, relative to the press, the whole
   * range over `KNOB_TRAVEL_PX` — and writes the range's value, so a press alone changes
   * nothing.
   *
   * The indicator's angle is the same 270° sweep the console's knobs use, written to the
   * same custom property, so the two read as one instrument.
   */
  private knobCard(f: DynField, label: string, value: number, opts: SettingsRowOptions | undefined): HTMLElement {
    const card = el("div", "gt-knob" + (opts?.locked ? " locked" : ""));
    // The label and its reason share a line: the tag qualifies the NAME, and under the knob
    // it reads as a second value. A card with no knob to read it against is laid out by the
    // stylesheet, which stacks the two — and names the row it does not do that to.
    const lblc = el("span", "lblc");
    const name = el("span", "lbl");
    name.textContent = label;
    lblc.append(name);
    const val = el("span", "param-val gt-val");
    val.dataset.dynVal = f.key;
    const knob = el("div", "con-knob");
    const ind = el("i", "ind");
    const input = document.createElement("input");
    input.type = "range";
    // Positions where the field carries them, the value itself otherwise — the same
    // mapping `paramRow` uses, so a field behaves identically in either layout.
    const range = dynPosRange(f);
    input.min = String(range.min);
    input.max = String(range.max);
    input.step = String(range.step);
    input.value = String(dynToPos(f, value));
    input.dataset.dyn = f.key;
    input.setAttribute("aria-label", spoken(label));
    const show = (v: number): void => {
      const text = this.valueText(f, v);
      setLevelText(val, text);
      input.setAttribute("aria-valuetext", text);
    };
    show(value);
    turnKnob(ind, input);
    input.addEventListener("input", () => {
      const pos = Number(input.value);
      turnKnob(ind, input);
      const v = dynFromPos(f, pos);
      show(v);
      this.setVals({ [f.key]: v });
      // Another card's reading may be a function of this value.
      this.syncReadouts();
      this.markPlotDirty();
    });
    wheelStep(input, () => this.hooks.midi?.learnActive(), knob);
    if (f.turnStep !== undefined) turnStep(input, f.turnStep);
    if (f.steps && f.heldOffStops) stopStep(input, f.steps, () => this.val(f.key));
    holdInertOnBlur(input, {
      live: () => this.box.querySelector<HTMLInputElement>(`input[data-dyn="${f.key}"]`),
      pressOn: knob,
    });
    knob.addEventListener("pointerdown", (e) => {
      // MIDI learn arms on this same press (`armable`), and a locked card takes none.
      if (input.disabled || this.hooks.midi?.learnActive()) return;
      e.preventDefault();
      input.focus({ preventScroll: true });
      const lo = Number(input.min);
      const hi = Number(input.max);
      const step = Number(input.step) || 1;
      const startY = e.clientY;
      const start = Number(input.value);
      const end = trackDrag(
        knob,
        e,
        (ev) => {
          const raw = start + ((startY - ev.clientY) * (hi - lo)) / KNOB_TRAVEL_PX;
          const next = Math.min(hi, Math.max(lo, scrubFloat(lo + Math.round((raw - lo) / step) * step)));
          if (next === Number(input.value)) return;
          input.value = String(next);
          input.dispatchEvent(new Event("input"));
        },
        {
          onEnd: () => {
            if (this.drag?.end === end) this.drag = null;
          },
        },
      );
      this.drag = { pointerId: e.pointerId, end };
    });
    if (opts?.locked) input.disabled = true;
    knob.append(ind, input);
    // A row's tag ("Vib only") is what says when its value applies — on a LOCKED row
    // that is also why it cannot be touched, so it travels with the card rather than being
    // dropped in this layout, and the card's own dim leaves it out.
    if (opts?.tag) {
      const tag = el("span", "gt-knobtag");
      tag.textContent = opts.tag;
      lblc.append(tag);
    }
    card.append(lblc, val, knob);
    return this.armable(card, f.key, this.ctx());
  }

  private paramRow(f: DynField, label: string, value: number, opts: SettingsRowOptions | undefined): HTMLElement {
    const ctl = el("span", "ctl dev-slider");
    const input = document.createElement("input");
    input.type = "range";
    // A logarithmic field and one with a stop table carry slider positions, not their
    // value: an EQ band frequency spans three decades, and a linear slider resolves
    // nothing at 20 Hz.
    const range = dynPosRange(f);
    input.min = String(range.min);
    input.max = String(range.max);
    input.step = String(range.step);
    input.value = String(dynToPos(f, value));
    input.dataset.dyn = f.key;
    input.setAttribute("aria-label", spoken(label));
    const val = el("span", "param-val gt-val");
    val.dataset.dynVal = f.key;
    if (f.key === this.capKey) {
      this.capSlider = input;
      this.capVal = val;
    }

    const show = (v: number): void => {
      const text = this.valueText(f, v);
      // GATE range's -∞ notch: the mono font draws ∞ at x-height, so it goes
      // through the shared wrapper like every other dB readout in the app.
      setLevelText(val, text);
      input.setAttribute("aria-valuetext", text);
    };
    show(value);
    input.addEventListener("input", () => {
      const v = dynFromPos(f, Number(input.value));
      show(v);
      this.setVals({ [f.key]: v });
      // Another row's reading may be a function of this value.
      this.syncReadouts();
      if (f.key === this.capKey) this.syncCap();
      else this.markPlotDirty();
    });
    // A wheel notch over an armed control would move the value the operator is
    // about to bind, so the same gate the console's faders carry applies here.
    wheelStep(input, () => this.hooks.midi?.learnActive());
    if (f.turnStep !== undefined) turnStep(input, f.turnStep);
    if (f.steps && f.heldOffStops) stopStep(input, f.steps, () => this.val(f.key));
    // Every native range in the app ends its drag at a window blur and stays inert until
    // the press is over or the window comes back; `holdInertOnBlur` carries the treatment
    // and the reasons for it. This screen's own half is the row named below: the blur leaves
    // `grabbed` set, since the press is still in flight, so the refresh it deferred waits
    // for the first release to arrive — a pointer one, or the end of the app-wide holds,
    // which the window coming back also produces. By then a rebuild may have replaced this
    // element, so `live` is what the hold disables and what it gives focus back to, and
    // both reach the row that is on screen rather than the one the gesture started on.
    holdInertOnBlur(input, { live: () => this.box.querySelector<HTMLInputElement>(`input[data-dyn="${f.key}"]`) });
    ctl.append(input, val);
    // The device's push-and-turn fine grid is confirmed for a few values only (the
    // COMP makeup gain, the EQ band gains), so the field table says which (see
    // the project's private notes). The legend goes in as the row's `legend`, which
    // pins it beside the static label rather than the readout — the readout's width
    // changes with the value's digits — and orders it ahead of the row's own tag pill,
    // so a row the device takes over prints `Gain FINE Device-driven` and the legend
    // never comes and goes (which would move the label block it sits in).
    const fine = f.fineStep !== undefined;
    const row = this.armable(
      settingsRow(label, ctl, { ...opts, legend: fine ? fineTag() : undefined }),
      f.key,
      this.ctx(),
    );
    if (fine) {
      // `has-fine` stays unconditional so "legend printed" and "legend can light" are
      // one fact — the screens once printed the tag without it and the legend sat dim
      // through every gesture it describes. A locked row is excluded by the lighting
      // rules themselves (`.has-fine:not(.locked)` in style.css); only *arming* is
      // gated here, since a disabled slider must not carry the fine grid.
      row.classList.add("has-fine");
      if (!opts?.locked) optInFine(input, f.step, f.fineStep as number);
    }
    return row;
  }

  private readoutCell(lane: DynLane): HTMLElement {
    const cell = el("div", lane.kind === "gr" ? "gt-ro gr" : "gt-ro");
    const k = el("span", "k");
    k.textContent = lane.label;
    const v = el("span", "v");
    const p = el("span", "p");
    this.readouts.set(lane.key, { v, p, lastV: "", lastP: "" });
    cell.append(k, v, p);
    return cell;
  }

  // ---------------------------------------------------------------- plot

  /** Resolve the plot's theme tokens. Called on render (which a theme switch and a
   *  language switch both trigger), never per frame. */
  private readTokens(): void {
    const cs = getComputedStyle(this.box);
    const out: Record<string, string> = {};
    for (const n of PLOT_TOKENS) out[n] = cs.getPropertyValue(n).trim();
    this.plotTokens = out;
    this.plotDirty = true;
  }

  /** Plot coordinates for the current size. Cached: it depends only on the size and
   *  the descriptor, and the alternative was two fresh closures plus a spread on
   *  every frame of the loop this file otherwise keeps allocation-free. */
  private geo(w: number, h: number): DynPlotGeo | null {
    if (this.geoCache && this.geoCache.w === w && this.geoCache.h === h) return this.geoCache;
    const geo = this.p().plotGeo?.(w, h, this.ctx());
    return geo ? (this.geoCache = geo) : null;
  }

  /** Split into a cached static layer and a live overlay. Everything but the overlay
   *  depends only on the parameters, size and theme, so at up to 30 fps against a 10 Hz
   *  feed redrawing it every frame was hundreds of stroked paths a second for at
   *  most 10 meaningful positions. */
  private drawPlot(): void {
    const cv = this.canvas;
    if (!cv) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // clientWidth/Height are forced layout reads, and paint() has just written
    // inline styles — so the size is measured on render and resize, not per frame.
    const { w, h } = this.plotSize;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      this.plotDirty = true;
    }
    const c = cv.getContext("2d");
    if (!c) return;

    if (this.plotDirty || !this.plotLayer) {
      this.plotLayer = this.drawPlotLayer(w, h, dpr);
      this.plotDirty = false;
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, cv.width, cv.height);
    if (this.plotLayer) c.drawImage(this.plotLayer, 0, 0);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const geo = this.geo(w, h);
    if (geo) this.p().drawLive?.(c, geo, this.readLane, this.plotTokens, this.ctx());
  }

  /** The static plot, rendered once per parameter / size / theme change. */
  private drawPlotLayer(w: number, h: number, dpr: number): HTMLCanvasElement {
    const layer = this.plotLayer ?? document.createElement("canvas");
    layer.width = Math.round(w * dpr);
    layer.height = Math.round(h * dpr);
    const c = layer.getContext("2d") as CanvasRenderingContext2D;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const proc = this.p();
    const geo = this.geo(w, h);
    const ctx = this.ctx();
    if (!geo) return layer;
    proc.drawAxes?.(c, geo, this.plotTokens, ctx);
    // The curve is clipped to the plot area, so a value past the axis leaves the frame
    // instead of lying along its edge. Structural rather than each descriptor's to
    // remember: a plot that clamps draws a response its processor does not have.
    c.save();
    c.beginPath();
    c.rect(geo.pad.l, geo.pad.t, w - geo.pad.l - geo.pad.r, h - geo.pad.t - geo.pad.b);
    c.clip();
    proc.drawCurve?.(c, geo, this.values(), this.plotTokens, ctx);
    c.restore();
    return layer;
  }
}

/** The font every plot's tick labels and annotations use. Beside the tokens because both
 *  are "what a plot draws with", and the canvas owner resolves both. */
export const PLOT_FONT = '9.5px "SF Mono", Menlo, Consolas, monospace';
/** The same stack at the two other weights a plot draws in. Spelled out rather than
 *  reached through `var(--mono)`: a canvas font shorthand is parsed with no CSS context,
 *  so a `var()` in it makes the whole value unparseable, the setter drops it, and the text
 *  lands in the context's default sans-serif with nothing reporting the miss. */
export const PLOT_FONT_TAG = '600 9px "SF Mono", Menlo, Consolas, monospace';
export const PLOT_FONT_READ = '700 11px "SF Mono", Menlo, Consolas, monospace';

/** The token names a plot canvas is handed. A draw naming anything else reads undefined,
 *  which canvas IGNORES rather than refuses — pinned by `palette.contract`. */
export const PLOT_TOKENS = [
  "--plot-line",
  "--plot-faint",
  "--plot-dim",
  "--plot-ink",
  "--led",
  // The pair a lit face is printed with, for the plots that fill one and then write on
  // it (the EQ's band markers). --led is the accent as a LINE here; a face that carries
  // text takes --led-face, and its ink is --on-accent-ink.
  "--led-face",
  "--on-accent-ink",
  "--gr",
  "--m-green",
  "--m-yellow",
  "--m-red",
] as const;

/** The persisted bar selection per processor. A stored value is a segment INDEX, so it
 *  means whatever that bar's item at that position means: renumbering a bar's segments
 *  takes a new store key, since an old index and a new one are indistinguishable.
 *  A stored container that is not an object (null, an array, a primitive) reads as no
 *  selection at all: the reader runs while the module that owns the screen is being
 *  constructed, so a throw here would stop the whole app from starting. */
function loadSels(): Record<string, number> {
  const raw = loadJson<unknown>(SEL_STORE, {});
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number") out[k] = v;
  }
  return out;
}

/** Where keyboard focus was in a tuning screen's box, as `focusMark` records it. */
interface FocusMark {
  dyn?: string;
  id?: string;
  idx: number;
  shape: string;
}

/** Every control a tuning screen's box builds, in document order, whether or not it is a tab
 *  stop right now. */
function screenControls(box: HTMLElement): HTMLElement[] {
  return [...box.querySelectorAll<HTMLElement>("input, select, button, canvas, [tabindex]")];
}

/** Classes a control carries for the state it is in rather than for what it is. */
const STATE_CLASSES: ReadonlySet<string> = new Set(["on", "locked", "midi-armed", "midi-mapped"]);

/** What a control is, for telling a rebuilt control from another one in its place: the
 *  element and its classes, less the state ones. */
function controlShape(el: HTMLElement): string {
  const cls = [...el.classList].filter((c) => !STATE_CLASSES.has(c)).sort();
  return `${el.tagName}.${cls.join(".")}`;
}

/** A knob card's indicator angle for its range's current position: the same 270° sweep the
 *  console's knobs use, written to the same custom property. */
function turnKnob(ind: HTMLElement, input: HTMLInputElement): void {
  const lo = Number(input.min);
  const hi = Number(input.max);
  const frac = hi > lo ? (Number(input.value) - lo) / (hi - lo) : 0;
  ind.style.setProperty("--rot", `${-135 + frac * 270}deg`);
}

export function channelLabel(model: DeviceModel, nodeId: string): string {
  return model.nodes.find((n: { id: string; label: string }) => n.id === nodeId)?.label ?? nodeId;
}

/** A lane's caption: the tap's own name. The broker meter id used to be printed under it
 *  in a second line, and is not any more — it is an address, of no use to an operator, and
 *  the tick column's spacer has to match this element's height. */
function capLabel(label: string): HTMLElement {
  const cap = el("span", "gt-cap-label");
  cap.textContent = label;
  return cap;
}
