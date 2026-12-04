// @vitest-environment jsdom

// The frequency × gain plot's coordinate mapping, which two EQ screens share.
//
// `px` and `freqAt` are inverses of each other, written separately — one maps a frequency
// onto the canvas, the other reads a frequency back out of a pixel column so the response
// can be sampled per column. Two spellings of one mapping is exactly the pair that drifts,
// and the `x0` term is where it drifts first: it exists for the SSMCS MAIN face, which
// draws two plots on one canvas, and it is 0 on every other caller — so a version that
// forgot it in the inverse would sample the RIGHT half's curve from the LEFT half's
// frequencies and still look plausible, since both halves are plots of something.

import { describe, expect, it } from "vitest";
import { drawBandMarkers, freqAt, freqGeo, pickBandMarker, GAIN_TICKS, type BandMarker } from "./dyn-freq-plot";

const W = 700;
const H = 320;

describe("the frequency axis maps both ways", () => {
  it.each([0, 350])("round-trips a frequency through the pixel column, at x0 = %i", (x0) => {
    const g = freqGeo(x0 ? W / 2 : W, H, x0);
    for (const hz of [20, 100, 440, 1000, 5000, 20000]) expect(freqAt(g, g.px(hz), x0)).toBeCloseTo(hz, 6);
  });

  // The offset half really is offset — without this the case above passes on an `x0` that
  // both functions ignore, which is the same failure it exists to catch.
  it("puts the offset half's plot to the right of the plain one", () => {
    const left = freqGeo(W / 2, H, 0);
    const right = freqGeo(W / 2, H, 350);
    expect(right.px(1000) - left.px(1000)).toBeCloseTo(350, 6);
  });

  it("spaces the decades evenly, which is what a log axis is for", () => {
    const g = freqGeo(W, H, 0);
    const decade = g.px(1000) - g.px(100);
    expect(g.px(10000) - g.px(1000)).toBeCloseTo(decade, 6);
    // …and a linear axis would not: the 100 Hz decade would be a tenth of the 10 kHz one.
    expect(decade).toBeGreaterThan(50);
  });

  it("puts the gain axis' ends on the frame", () => {
    const g = freqGeo(W, H, 0);
    expect(g.py(GAIN_TICKS[0])).toBeCloseTo(g.pad.t, 6);
    expect(g.py(GAIN_TICKS[GAIN_TICKS.length - 1])).toBeCloseTo(H - g.pad.b, 6);
  });
});

// A marker is a band's one pointer target on the EQ screens, so a band whose response has left the
// gain scale keeps one: whole, inside the frame, at the edge the response left by. Drawn and hit
// through the same rectangle.
describe("a band off the gain scale", () => {
  /** The calls a context receives that matter here, with a label's width from its length. */
  const context = () => {
    const pills: { x: number; y: number; w: number; h: number }[] = [];
    const c = {
      font: "",
      textAlign: "",
      textBaseline: "",
      lineWidth: 0,
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      save() {},
      restore() {},
      beginPath() {},
      fill() {},
      stroke() {},
      fillText() {},
      measureText: (t: string) => ({ width: t.length * 6 }),
      roundRect: (x: number, y: number, w: number, h: number) => void pills.push({ x, y, w, h }),
    };
    return { c: c as unknown as CanvasRenderingContext2D, pills };
  };
  const mark = (db: number): BandMarker => ({ label: "LM", hz: 1000, db, on: true, active: false });

  it.each([
    ["above", 36],
    ["below", -36],
  ])("is drawn whole inside the frame, and picked there, %s it", (_side, db) => {
    const g = freqGeo(W, H, 0);
    const { c, pills } = context();
    drawBandMarkers(c, g, {}, [mark(db)]);
    expect(pills).toHaveLength(1);
    const [p] = pills;
    expect(p.y, "inside the top of the frame").toBeGreaterThanOrEqual(g.pad.t);
    expect(p.y + p.h, "inside the bottom of the frame").toBeLessThanOrEqual(H - g.pad.b);
    const edge = db > 0 ? g.pad.t : H - g.pad.b;
    expect(Math.abs(p.y + p.h / 2 - edge), "at the edge it left by").toBeLessThanOrEqual(p.h / 2 + 0.01);
    expect(pickBandMarker(c, g, [mark(db)], { x: p.x + p.w / 2, y: p.y + p.h / 2 })).toBe(0);
    expect(pickBandMarker(c, g, [mark(db)], { x: p.x + p.w / 2, y: H / 2 }), "the middle of the plot").toBeNull();
  });

  // Two bands on one frequency draw over each other, on the scale and off it — and at a frame edge a
  // one-letter pill moves in less than a two-letter one, so the narrow one sits inside the wide one's
  // target. Pressing again reaches the other whichever is selected; a marker on its own is picked at once.
  it.each([
    ["LM and HM on the scale", 1, 2, 1000, 9],
    ["LM and HM above the scale", 1, 2, 1000, 36],
    ["LM and HM below the scale at 20 Hz", 1, 2, 20, -36],
    ["L and LM above the scale at 20 Hz", 0, 1, 20, 36],
    ["L and HM below the scale at 20 kHz", 0, 2, 20000, -36],
    ["HM and H above the scale at 20 kHz", 2, 3, 20000, 36],
  ])("takes markers over each other in turn: %s", (_case, a, b, hz, db) => {
    const g = freqGeo(W, H, 0);
    const { c, pills } = context();
    const lone = [0, 1, 2, 3].find((i) => i !== a && i !== b)!;
    const marks = (sel: number): BandMarker[] =>
      ["L", "LM", "HM", "H"].map((label, i) => ({
        label,
        hz: i === a || i === b ? hz : [100, 400, 2500, 8000][i],
        db: i === a || i === b ? db : 0,
        on: true,
        active: i === sel,
      }));
    drawBandMarkers(c, g, {}, marks(lone));
    // The centre of the one drawn first, which the later one covers.
    const centre = { x: pills[a].x + pills[a].w / 2, y: pills[a].y + pills[a].h / 2 };
    let sel = lone;
    const seen: number[] = [];
    for (let press = 0; press < 4; press++) {
      sel = pickBandMarker(c, g, marks(sel), centre)!;
      seen.push(sel);
    }
    expect(seen).toEqual([b, a, b, a]);
    const at = { x: pills[lone].x + pills[lone].w / 2, y: pills[lone].y + pills[lone].h / 2 };
    expect(pickBandMarker(c, g, marks(a), at)).toBe(lone);
    expect(pickBandMarker(c, g, marks(lone), at)).toBe(lone);
  });

  // 20 Hz and 20 kHz are the frame's side edges, on a whole plot and on the right half SSMCS MAIN
  // draws: the pill stays whole inside the frame there too, on and off the scale, and is picked there.
  it.each([
    ["20 Hz, on the scale", 20, 6, 0],
    ["20 kHz, on the scale", 20000, 6, 0],
    ["20 Hz, above the scale", 20, 36, 0],
    ["20 kHz, below the scale", 20000, -36, 0],
    ["20 Hz, on a right half", 20, 6, 350],
    ["20 kHz, on a right half", 20000, -36, 350],
  ])("is drawn whole inside the frame at %s", (_case, hz, db, x0) => {
    const g = freqGeo(x0 ? W / 2 : W, H, x0);
    const at: BandMarker = { label: "HM", hz, db, on: true, active: true };
    const { c, pills } = context();
    drawBandMarkers(c, g, {}, [at]);
    const [p] = pills;
    expect(p.x, "inside the left of the frame").toBeGreaterThanOrEqual(g.px(20));
    expect(p.x + p.w, "inside the right of the frame").toBeLessThanOrEqual(g.px(20000));
    expect(pickBandMarker(c, g, [at], { x: p.x + p.w / 2, y: p.y + p.h / 2 })).toBe(0);
  });
});
