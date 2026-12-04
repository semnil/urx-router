// The frequency-against-gain plot the two EQ screens draw on: its coordinate mapping,
// its grid and its band markers.
//
// Beside the descriptors rather than in the screen host for the same reason the dB × dB
// transfer plot is (dyn-plot.ts) — the host owns the canvas and asks a descriptor to
// draw; what the axes mean is the descriptor's. The two EQs on this device are separate
// DSP blocks with different band counts and different filter models, and everything
// they DO share is here: a marker is the same pill in the same face, on the composite
// curve, in both.

import { EQ_FREQ_MAX_HZ, EQ_FREQ_MIN_HZ } from "../core/control/vd";
import { drawAxisNames } from "./dyn-plot";
import { PLOT_FONT } from "./dyn-screen";
import type { DynPlotGeo } from "./dyn-screen";

/** Gain axis: exactly the band gain range, so a maxed band touches the frame. */
export const GAIN_TICKS = [18, 12, 6, 0, -6, -12, -18];
const GAIN_TOP = GAIN_TICKS[0];
const GAIN_BOTTOM = GAIN_TICKS[GAIN_TICKS.length - 1];
/** Decade gridlines, plus the halves an EQ is actually talked about in. */
const FREQ_TICKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const FREQ_LABELS: Record<number, string> = {
  20: "20",
  100: "100",
  1000: "1k",
  10000: "10k",
  20000: "20k",
};

export const FREQ_PAD = { l: 40, r: 12, t: 12, b: 26 };

/** Log frequency across, linear gain down. `x0` offsets the plot inside a wider canvas,
 *  for a face that draws two plots on one (the SSMCS MAIN face); it is 0 everywhere
 *  else, and `w` is then the canvas width. */
export function freqGeo(w: number, h: number, x0 = 0): DynPlotGeo {
  const span = Math.log(EQ_FREQ_MAX_HZ / EQ_FREQ_MIN_HZ);
  return {
    w,
    h,
    pad: FREQ_PAD,
    px: (hz) => x0 + FREQ_PAD.l + ((Math.log(hz) - Math.log(EQ_FREQ_MIN_HZ)) / span) * (w - FREQ_PAD.l - FREQ_PAD.r),
    py: (db) => FREQ_PAD.t + ((GAIN_TOP - db) / (GAIN_TOP - GAIN_BOTTOM)) * (h - FREQ_PAD.t - FREQ_PAD.b),
  };
}

/** The frequency an x maps back to, which is what sampling the response per pixel
 *  column needs. The inverse of `freqGeo`'s `px`, from the same three numbers. */
export function freqAt(g: DynPlotGeo, x: number, x0 = 0): number {
  const span = Math.log(EQ_FREQ_MAX_HZ / EQ_FREQ_MIN_HZ);
  const w = g.w - g.pad.l - g.pad.r;
  return Math.exp(Math.log(EQ_FREQ_MIN_HZ) + ((x - x0 - g.pad.l) / w) * span);
}

/** Grid, tick labels, axis names and the 0 dB line the curve is read against. `x0`
 *  offsets it inside a wider canvas, as `freqGeo`'s does. */
export function drawFreqAxes(c: CanvasRenderingContext2D, g: DynPlotGeo, tok: Record<string, string>, x0 = 0): void {
  c.font = PLOT_FONT;
  c.lineWidth = 1;
  c.strokeStyle = tok["--plot-line"];
  c.fillStyle = tok["--plot-dim"];
  c.textAlign = "center";
  for (const hz of FREQ_TICKS) {
    c.beginPath();
    c.moveTo(g.px(hz) + 0.5, g.pad.t);
    c.lineTo(g.px(hz) + 0.5, g.h - g.pad.b);
    c.stroke();
    const label = FREQ_LABELS[hz];
    if (label) c.fillText(label, g.px(hz), g.h - g.pad.b + 13);
  }
  c.textAlign = "right";
  for (const db of GAIN_TICKS) {
    c.beginPath();
    c.moveTo(x0 + g.pad.l, g.py(db) + 0.5);
    c.lineTo(x0 + g.w - g.pad.r, g.py(db) + 0.5);
    c.stroke();
    c.fillText(String(db), x0 + g.pad.l - 6, g.py(db) + 3);
  }
  // 0 dB is the line the curve is read against, so it is drawn again on top.
  c.strokeStyle = tok["--plot-dim"];
  c.beginPath();
  c.moveTo(x0 + g.pad.l, g.py(0) + 0.5);
  c.lineTo(x0 + g.w - g.pad.r, g.py(0) + 0.5);
  c.stroke();
  drawAxisNames(c, g, tok, { x: "Hz", y: "dB", x0 });
}

/** One band's marker: where it sits, what it is called, and the two states that are not
 *  the same axis — `on` is whether the device runs it, `active` whether the operator has
 *  it selected. A band switched off keeps its marker so its frequency stays readable. */
export interface BandMarker {
  label: string;
  hz: number;
  /** The COMPOSITE response at this band's frequency, so the marker is always on the
   *  curve: a pass filter has no gain to place it by, and two overlapping bands would
   *  otherwise plant their markers off the line the operator is reading. */
  db: number;
  on: boolean;
  active: boolean;
}

/**
 * The markers for a band set, with each one's `db` taken from the COMPOSITE response — the
 * rule `BandMarker.db` states, in the one place both EQ screens go through, rather than
 * once per descriptor. `of` supplies the two things a band set names for itself: the
 * letter, and whether this is the selected one.
 *
 * One function, because the press that selects a band hit-tests exactly what was drawn.
 */
export function bandMarkers<B extends { freq: number; on: boolean }>(
  bands: readonly B[],
  resp: (hz: number) => number,
  of: (b: B) => { label: string; active: boolean },
): BandMarker[] {
  return bands.map((b) => ({ hz: b.freq, db: resp(b.freq), on: b.on, ...of(b) }));
}

/**
 * The pill one marker occupies. Both the drawing and the hit test go through this, so a
 * press cannot land somewhere other than where the letter is — a marker moves with its
 * band's frequency and with the composite curve under it, so a hit test written from the
 * same numbers separately would drift the moment either changed.
 *
 * The label's width is measured, so the caller has to have set `PLOT_FONT` on the context.
 */
function markerRect(
  c: CanvasRenderingContext2D,
  g: DynPlotGeo,
  b: BandMarker,
): { x: number; y: number; w: number; h: number } {
  const x = g.px(b.hz);
  // A pill sized to its own label, not a circle: "LM" and "HM" do not fit a disc
  // wide enough for "L" without the letters touching the edge.
  const w = Math.max(15, c.measureText(b.label).width + 9);
  const h = b.active ? 15 : 13;
  // Kept whole inside the frame. The host clips the plot area to the axes, and the top
  // of that area IS the gain range's maximum — so a band at full boost had the upper
  // half of its pill cut off, which is the setting a side chain reaches most often
  // (it has one band, and +18 dB is a place people put it). The pill moves; the curve
  // it marks does not, so the two part company by half a pill at the extremes, and by
  // however far the response has gone past them for a band off the scale.
  const lo = g.pad.t + h / 2;
  const hi = g.h - g.pad.b - h / 2;
  // Sideways the same: 20 Hz and 20 kHz are the frame's own left and right edges, so a band set
  // to either end had half its pill outside the frame.
  const left = g.px(EQ_FREQ_MIN_HZ) + w / 2;
  const right = g.px(EQ_FREQ_MAX_HZ) - w / 2;
  return { x: Math.min(right, Math.max(left, x)), y: Math.min(hi, Math.max(lo, g.py(b.db))), w, h };
}

/**
 * Which marker a point is on, or null. The markers ARE the band control on the EQ screens,
 * so this is the whole of what a press has to resolve.
 *
 * The pill is 13–15px tall, well under the 44px a pointer target wants, so the box is grown
 * by `HIT_PAD` on every side — the plot carries nothing else a press means, which is what
 * makes a generous target safe here and is why the COMP screen's three grips were not.
 * Later markers win, matching the paint order, so the one drawn on top is the one hit. Markers drawn
 * at the same spot — two bands on one frequency share the composite there, and past the scale the
 * same edge — are taken in turn instead: a press on them while one is selected selects the one under
 * it, so each is reached by pressing again.
 */
export function pickBandMarker(
  c: CanvasRenderingContext2D,
  g: DynPlotGeo,
  marks: readonly BandMarker[],
  at: { x: number; y: number },
): number | null {
  c.save();
  c.font = PLOT_FONT;
  const rects = marks.map((b) => markerRect(c, g, b));
  // Where each sits at one size: the selected pill is taller, which moves its centre at an edge.
  const spots = marks.map((b) => markerRect(c, g, { ...b, active: false }));
  c.restore();
  const hits = [...rects.keys()].filter((i) => {
    const r = rects[i];
    return Math.abs(at.x - r.x) <= r.w / 2 + HIT_PAD && Math.abs(at.y - r.y) <= r.h / 2 + HIT_PAD;
  });
  if (!hits.length) return null;
  const top = spots[hits[hits.length - 1]];
  const stack = hits.filter((i) => Math.abs(spots[i].x - top.x) < 0.5 && Math.abs(spots[i].y - top.y) < 0.5);
  const held = stack.findIndex((i) => marks[i].active);
  return held === -1 ? stack[stack.length - 1] : stack[(held - 1 + stack.length) % stack.length];
}

const HIT_PAD = 7;

/** The markers, as letters in pills. Not grips — nothing here is draggable: several
 *  grips on one plot cannot tell which value a press meant (the COMP screen proved that
 *  with three), so the sliders stay the editing path. A press SELECTS the band, which is
 *  one value and unambiguous; `pickBandMarker` is that half. */
export function drawBandMarkers(
  c: CanvasRenderingContext2D,
  g: DynPlotGeo,
  tok: Record<string, string>,
  marks: readonly BandMarker[],
  inert = false,
): void {
  c.save();
  c.font = PLOT_FONT;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.lineWidth = 1.5;
  for (const b of marks) {
    // A band whose response has left the scale is drawn too, whole at the edge it left by: the
    // marker is the band's one pointer target, and the curve beside it still leaves the frame.
    const { x, y, w, h } = markerRect(c, g, b);
    c.globalAlpha = inert ? 0.3 : b.on ? 1 : 0.35;
    // The ink follows the face. The selected marker is the lit face, so it takes the
    // dark ink every lit face takes; the rest are the faint face, dark enough to carry
    // the plot's ink.
    c.fillStyle = b.active ? tok["--led-face"] : tok["--plot-faint"];
    c.beginPath();
    c.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
    c.fill();
    c.strokeStyle = tok["--plot-ink"];
    c.stroke();
    c.fillStyle = b.active ? tok["--on-accent-ink"] : tok["--plot-ink"];
    c.fillText(b.label, x, y + 0.5);
  }
  c.restore();
  c.textBaseline = "alphabetic";
}

/**
 * The response as one stroked line, sampled per pixel column. Drawn at its true value:
 * the host clips the plot area, so where the response runs past the floor — which a
 * high-pass or low-pass does within an octave of its corner — it leaves the frame
 * instead of lying along the bottom edge as a response the filter does not have.
 *
 * `fill` shades the area between the curve and the 0 dB line. It is off everywhere the
 * curve is AUDIO — an EQ's line is read as the level it will produce, and a wash under
 * it says nothing the line does not. The side-chain screen turns it on because there the
 * area is the reading: the band the compressor has been made to over- or under-react to.
 */
export function drawFreqCurve(
  c: CanvasRenderingContext2D,
  g: DynPlotGeo,
  tok: Record<string, string>,
  resp: (hz: number) => number,
  x0 = 0,
  fill = false,
): void {
  const left = x0 + g.pad.l;
  const right = x0 + g.w - g.pad.r;
  // Per pixel: the curve is redrawn only when a parameter, the size or the theme
  // changes, and a sharp Q 16 bell is a few pixels wide at this scale. Sampled into a
  // list rather than straight into a path, so the wash and the line are drawn from the
  // same numbers and cannot describe different curves.
  const ys: number[] = [];
  for (let x = left; x <= right; x++) ys.push(g.py(resp(freqAt(g, x, x0))));
  const trace = (): void => {
    c.beginPath();
    for (let i = 0; i < ys.length; i++) {
      if (i === 0) c.moveTo(left, ys[0]);
      else c.lineTo(left + i, ys[i]);
    }
  };
  if (fill) {
    // Closed down to the 0 dB line, and drawn first: a wash over the line would eat half
    // its width.
    const zero = g.py(0);
    trace();
    c.lineTo(right, zero);
    c.lineTo(left, zero);
    c.closePath();
    c.save();
    c.globalAlpha = 0.16;
    c.fillStyle = tok["--led"];
    c.fill();
    c.restore();
  }
  trace();
  c.strokeStyle = tok["--led"];
  c.lineWidth = 2;
  c.stroke();
}
