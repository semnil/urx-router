import { test, expect, colorToken, type Page } from "./fixtures";
import { planParamZ } from "./plan-param";
import { dialogsOf, setDeviceValue, stubTauriDevice, writesOf } from "./tauri-stub";
import { ENGINE_COMPANDER_INPUT, insertFxDefaults, insertFxWritableSlots } from "../src/core/control/insert-fx-effect";
import { INSERT_FX_OPTIONS } from "../src/core/control/params";
import { chooseOption } from "./choose-option";
import { insertFxSection, openInsertFxSection } from "./insert-fx-section";
import { wheelOver } from "./graph-helpers";
import { steadySliderTracks } from "./dyn-helpers";

// Insert-FX effect editing: selecting an insert effect (guitar amp / pitch fix /
// compander / multi-band comp) reveals its parameter editor, and the values
// round-trip through save/open. Slots/encodings: core/control/insert-fx-effect.ts.

const node = (page: Page, id: string) => page.locator(`#graph-host g.node[data-id="${id}"]`);
// The EFFECT TYPE selector, with its section opened first: the section folds with its own ON
// state, so a node holding nothing ships with the selector unrendered.
const insertSelect = async (page: Page) => {
  await openInsertFxSection(page);
  return page.locator("#inspector .param", { hasText: "EFFECT TYPE" }).locator("select");
};
// Insert FX is a collapsible on-state section like GATE / COMP / EQ, so its bypass row is
// the section's own toggle and carries NO label — the header is its name. Reached through
// the section rather than by a row label, the way the panel's other sections are.
const insertFxBypass = (page: Page) => insertFxSection(page).locator(".sec-body .toggle");
const param = (page: Page, label: string) => page.locator("#inspector .param", { hasText: label });
// The families the tuning screen shows whole (the guitar amps and the companders) keep
// their sliders there rather than in the Inspector, so a case about one of those opens
// the screen and reads its rows. Pitch Fix and the multi-band compressor still edit in
// the Inspector, and their cases below still read `param`.
const screenBox = (page: Page) => page.locator("#dyn-screen-box");
// Both shapes a value can be shown in. A guitar amp lays its continuous values out as
// knob cards rather than as rows — its real control is a row of knobs — and a locator that
// named only the rows would report those faces as EMPTY, which reads here as the feature
// being absent rather than as the layout having moved.
const screenRow = (page: Page, label: string) =>
  screenBox(page)
    .locator(".prefs-row, .gt-knob")
    .filter({ has: page.getByText(label, { exact: true }) });
const openScreen = async (page: Page): Promise<void> => {
  // The launcher lives in the Insert FX section, which folds with its own ON state — so a
  // BYPASSED effect (and one a device readback landed with the switch off) has it behind a
  // closed disclosure. Opening first is what the operator does, and it is not the subject
  // of any case that calls this.
  await openInsertFxSection(page);
  await page.locator("#btn-insfx-screen").click();
  await expect(screenBox(page)).toBeVisible();
};
const closeScreen = (page: Page) => page.locator("#dyn-screen-modal .consent-btn-secondary").click();
const screenSelect = (page: Page, label: string) => screenRow(page, label).locator("select");
// COMPANDER_PARAMS writable slots: threshold / ratio / attack / release / outGain / width.
const COMPANDER_SLOT_COUNT = 6;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("urx-lang", "en");
    localStorage.setItem("urx-theme", "dark");
    localStorage.setItem("urx-seed", "empty");
  });
  await page.goto("/");
  await page.locator("#model-picker").waitFor();
});

// A slider row's track is one length whatever reading its row prints, the same on every
// compander and on the multi-band compressor's 1-knob row: a track whose length follows its
// readout puts a different value under a pointer that has not moved. Each effect is on a plan of
// its own and opened on the node holding it; the 1-knob row's readings fit any cell, so it shares
// a case with a compander, whose track it has to match.
for (const effects of [
  [["ch2", 1793, null]],
  [
    ["ch2", 1794, null],
    ["bus.stereo", 1792, "main"],
  ],
] as const) {
  const name = effects.map(([, insertFx]) => insertFx).join(" + ");
  test(`every slider row keeps one track length through every reading (${name})`, async ({ page }) => {
    const widths = new Set<number>();
    for (const [id, insertFx, face] of effects) {
      const plan = {
        format: "urx-router-plan",
        version: 1,
        modelId: "URX44V",
        connections: [],
        nodeParams: { [id]: { insertFx, insertFxOn: true } },
      };
      await page.goto(`/?plan=${planParamZ(plan)}`);
      await node(page, id).click();
      await openScreen(page);
      if (face) await page.click(`#dyn-face-insfx-${face}`);
      for (const w of await steadySliderTracks(page, `${id} ${insertFx}`)) widths.add(w);
    }
    expect([...widths]).toHaveLength(1);
  });
}

// A device follow can replace the effect a node holds while its screen is open, and the
// screen re-lays itself in place. So every family reserves one height, and the controls
// start at the same place whichever effect the screen shows — in Japanese too, where some
// families' grids run taller than the stylesheet's own reserve.
test("every INS FX family and face lays out at one height, in Japanese", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("urx-lang", "ja"));
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: {
      ch2: { insertFx: 256, insertFxOn: true },
      ch3: { insertFx: 512, insertFxOn: true },
      ch4: { insertFx: 1793, insertFxOn: true },
      "bus.stereo": { insertFx: 1792, insertFxOn: true },
    },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  const heights: Record<string, number> = {};
  const read = async (what: string) => {
    heights[what] = await screenBox(page).evaluate((el) => el.getBoundingClientRect().height);
  };
  for (const id of ["ch2", "ch3", "ch4", "bus.stereo"]) {
    await node(page, id).click();
    await page.locator("#btn-insfx-screen").click();
    await expect(screenBox(page)).toBeVisible();
    await read(id);
    if (id === "bus.stereo")
      for (const face of ["low", "mid", "high", "main"]) {
        await page.click(`#dyn-face-insfx-${face}`);
        await read(`${id} ${face}`);
      }
    await closeScreen(page);
  }
  expect(Object.keys(heights)).toHaveLength(8);
  expect(new Set(Object.values(heights)).size, JSON.stringify(heights)).toBe(1);
});

test("guitar amp (Clean) reveals common params + cabinet list", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  // Common params appear. Slot 7 reads Volume here and Gain on the other three amps —
  // the unit's own labelling, and the one row whose name depends on the type.
  await expect(screenRow(page, "Volume")).toBeVisible();
  await expect(screenRow(page, "Gain")).toHaveCount(0);
  await expect(screenRow(page, "Treble")).toBeVisible();
  await expect(screenRow(page, "Output")).toBeVisible();
  await expect(screenRow(page, "Blend")).toBeVisible(); // Clean-only
  // The cabinet is on the SAME face, between the amp and Output — where the effect guide's
  // own common table puts it — so both halves are reachable without a switch.
  await expect(screenRow(page, "Gate Level")).toBeVisible();
  // No bar to a second face: the bar's space holds the reserved, inert one alone.
  await expect(screenBox(page).locator(".gt-modes.inert")).toHaveCount(1);
  await expect(screenBox(page).locator(".gt-modes button:not([disabled])")).toHaveCount(0);
  // SP Type lists the eight cabinets in order.
  await expect(screenSelect(page, "SP Type").locator("option")).toHaveText([
    "BS 4x12",
    "AC 2x12",
    "AC 1x12",
    "AC 4x10",
    "BC 2x12",
    "AM 4x12",
    "YC 4x12",
    "JC 2x12",
  ]);
});

// The row break is GEOMETRY, and the DOM order it sits in cannot see whether it worked:
// an element in the right place that never spans the grid leaves the two groups running
// together, with every order assertion in this file still green. So this measures — the
// first row below the break has to start at the panel's own left edge and sit under the
// last row above it.
test("a guitar amp's modulation group starts a row of its own", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  const grid = screenBox(page).locator(".gt-knobs");
  const box = async (row: string) => (await screenRow(page, row).boundingBox())!;
  const gridBox = (await grid.boundingBox())!;
  // The positive control: SOME card on this face is well right of the panel's left edge,
  // so "starts at the left edge" discriminates. Asked of the whole face rather than of one
  // named card, which would be a claim about where the rows happen to wrap.
  const lefts = await screenBox(page)
    .locator(".gt-knob")
    .evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect().x));
  expect(Math.max(...lefts)).toBeGreaterThan(gridBox.x + 100);
  // Presence is the last card above the break whatever the column count is, and Modulation
  // the first below it.
  const [presence, mod] = [await box("Presence"), await box("Modulation")];
  expect(Math.abs(mod.x - gridBox.x)).toBeLessThan(4);
  expect(mod.y).toBeGreaterThan(presence.y + presence.height - 4);
  await closeScreen(page);
});

// The guitar amp's continuous values are KNOBS. It was specified and not built: every row
// rendered as a horizontal slider.
//
// Asserted on the shape rather than on a screenshot, because what went wrong was
// structural: the rows existed, carried the right labels and the right values, and every
// assertion in this file passed while the panel looked nothing like the design.
test("a guitar amp's values are knobs, on one face with no bar", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);

  // Every continuous value is a knob. Counted rather than sampled: one knob among eleven
  // sliders would satisfy a locator that only asks whether any exist.
  // Clean's eleven: Volume, Blend, Distortion, Bass, Middle, Treble, Presence, Speed,
  // Depth, Gate Level, Output. The modulation selector and the cabinet's three are not
  // continuous and are not among them.
  const knobs = screenBox(page).locator(".gt-knob");
  await expect(knobs).toHaveCount(11);
  // …and none of them is a bare row with a horizontal slider in it. `.gt-knob` carries a
  // range input INSIDE the knob, which is the point: the value, the step and the keyboard
  // stay the range's own contract.
  await expect(screenBox(page).locator(".prefs-row input[type=range]")).toHaveCount(0);
  await expect(knobs.first().locator(".con-knob input[type=range]")).toHaveCount(1);

  // The indicator turns with the value, so the picture is of the value rather than beside
  // it. Read off the custom property the console's own knobs use.
  const rot = (name: string) =>
    screenBox(page)
      .locator(".gt-knob", { has: page.getByText(name, { exact: true }) })
      .locator(".con-knob .ind")
      .evaluate((e) => e.style.getPropertyValue("--rot"));
  // Distortion ships at its minimum and Blend at mid, so the two must not point the same way.
  expect(await rot("Distortion")).not.toBe(await rot("Blend"));

  // No bar to reach: the cabinet joined the amp on one face, and a bar with one item is a
  // control that does nothing, so the bar's space holds the reserved, inert one alone. The
  // display column is still the lane rack.
  await expect(screenBox(page).locator(".gt-modes.inert")).toHaveCount(1);
  await expect(screenBox(page).locator(".gt-modes button:not([disabled])")).toHaveCount(0);
  await expect(screenBox(page).locator(".gt-splitdisplay, .gt-ladderbox").first()).toBeVisible();
  await closeScreen(page);
});

// What every other case in this file cannot see, and what shipped because of it: WHERE a
// control ended up. A guitar face is one panel of equal cards, and a selector rendered as
// an ordinary settings row satisfies every locator here — it is present, visible, carries
// its label and drives its value — while spanning every column and putting its control
// an amp's width from the label naming it, which cuts the panel into blocks. The cabinet's
// last two selectors were outside the panel altogether, and every case still passed on it.
//
// So this measures rectangles, in the built bundle, which is the only place that answers:
// jsdom lays nothing out, and the unit guard beside it can only ask which container an
// element is IN.
/** The card height `.gt-knob` sets in `src/style.css`. Written here because a rendered
 *  rectangle is what this case reads, and the stylesheet is what it is reading back. */
const CARD_MIN_H = 116;

test("every control on a guitar face is a card in the one panel", async ({ page }) => {
  const geometry = () =>
    screenBox(page).evaluate((box) => {
      const grid = box.querySelector(".gt-knobs");
      if (!grid) return null;
      const g = grid.getBoundingClientRect();
      // The section the panel is in, reached from the panel rather than named: a class
      // that does not exist matches nothing, and a count of nothing is zero, which is
      // the assertion passing for the reason it was written to catch. -1 where there is
      // no section, so a panel that lost its host fails rather than reads as clean.
      const sec = grid.closest(".prefs-section");
      return {
        cols: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        gridWidth: g.width,
        outside: sec ? [...sec.querySelectorAll(".prefs-row")].filter((r) => !r.closest(".gt-knobs")).length : -1,
        // The row break is not a card and is measured separately below: it is the one
        // child that SPANS, so folding it in here would mean loosening the width ceiling
        // the whole assertion is.
        cards: [...grid.children]
          .filter((c) => !c.classList.contains("gt-break"))
          .map((c) => {
            const r = c.getBoundingClientRect();
            return { w: r.width, h: r.height, inside: r.left >= g.left - 1 && r.right <= g.right + 1 };
          }),
        breaks: [...grid.querySelectorAll(".gt-break")].map((c) => c.getBoundingClientRect().width),
        // The value under a card's name. Its class comes from a settings ROW's recipe,
        // where the value sits in a fixed-width cell at the end of a line — carried into a
        // card unchanged, a short value renders against that cell's left edge and reads as
        // hung off the card rather than centred under the label it belongs to.
        valueAlign: [
          ...new Set([...grid.querySelectorAll(".gt-knob .gt-val")].map((v) => getComputedStyle(v).textAlign)),
        ],
      };
    });

  // Clean, Crunch, Lead and Drive, rather than Clean alone: the type-specific control is a
  // different descriptor on each — Distortion and Blend, Type, Type, Amp Type —
  // so measuring one amp leaves the other three unmeasured. Lead's screen was opened by no
  // browser case at all before this.
  for (const type of ["Clean", "Crunch", "Lead", "Drive"]) {
    await node(page, "ch1").click();
    await chooseOption(await insertSelect(page), { label: type });
    await openScreen(page);

    {
      const at = type;
      const g = (await geometry())!;
      expect(g, at).not.toBeNull();
      // The panel is the seven-column grid the design names. Read AND asserted: collected
      // and left unread, a fallback to two or twelve tracks passes everything below.
      expect(g.cols, `${at} columns`).toBe(7);
      // Nothing beside the panel. This is the cabinet's failure: two selectors were
      // appended to the column after the grid, so they rendered under it rather than in it.
      expect(g.outside, at).toBe(0);
      // Every card is ONE column wide. Against a sixth of the grid rather than a half: a
      // card two or three columns wide is still a control laid across its neighbours, and
      // a half-width ceiling admits both.
      for (const c of g.cards) {
        expect(c.w, `${at} card width`).toBeLessThan(g.gridWidth / 4);
        expect(c.inside, `${at} card inside the panel`).toBe(true);
      }
      // …and every card clears the floor `.gt-knob` sets, so a card holding a shorter
      // control keeps a knob card's shape instead of its own. A FLOOR and not one height
      // for all of them: the grid stretches the cards in a row to the tallest of them, so
      // what a card can differ from is another ROW, and a runner whose font metrics round a
      // row a pixel or two off another's is not a difference anyone can see. Take the floor
      // away and every card lands under it.
      for (const c of g.cards) {
        expect(c.h, `${at} card height`).toBeGreaterThanOrEqual(CARD_MIN_H);
      }
      // Exactly one break, and it SPANS: filtered out of the cards above, a break that had
      // stopped spanning would leave every assertion here green while the two groups it
      // separates ran together.
      expect(g.breaks.length, `${at} breaks`).toBe(1);
      expect(g.breaks[0], `${at} break span`).toBeGreaterThan(g.gridWidth - 2);
      // …and every card's value is centred, like the name above it.
      expect(g.valueAlign, `${at} value alignment`).toEqual(["center"]);
    }
    await closeScreen(page);
  }
});

// …and the other families keep sliders, which is what says the knobs are a decision about
// the guitar amp rather than a change to every screen.
test("a compander keeps horizontal sliders and gains its transfer curve", async ({ page }) => {
  await node(page, "bus.stereo").click();
  await chooseOption(await insertSelect(page), { label: "Compander-H" });
  await openScreen(page);
  await expect(screenBox(page).locator(".gt-knob")).toHaveCount(0);
  await expect(screenBox(page).locator(".prefs-row input[type=range]")).toHaveCount(6);
  // The curve, which the screen carried no canvas for at all: the display column was a
  // level rack in a plot-sized box with nothing drawn in it.
  const canvas = screenBox(page).locator("#dyn-curve");
  await expect(canvas).toHaveCount(1);
  // Stroked, not merely sized — an empty canvas of the right dimensions renders as the
  // same blank box the defect was.
  const inked = await canvas.evaluate((c: HTMLCanvasElement) => {
    const g = c.getContext("2d");
    if (!g || !c.width) return 0;
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
    return n;
  });
  expect(inked, "the transfer curve must actually be drawn").toBeGreaterThan(1000);
  await closeScreen(page);
});

// The unit keeps a compander threshold's tenths and its encoder moves a whole dB from there.
// The engine's own range input snaps a value off its step grid, so this is asked of the
// shipped slider rather than of a stand-in.
test("a compander threshold turns a whole dB and keeps its tenths", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 1794, insertFxOn: true, insertFxParams: { "compander:6": -2350 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "ch1").click();
  await openScreen(page);
  const threshold = screenRow(page, "Threshold").locator("input[type=range]");
  await expect(threshold).toHaveValue("-2350");
  await expect(threshold).toHaveAttribute("aria-valuetext", "-23 dB");
  await threshold.focus();
  await page.keyboard.press("ArrowUp");
  await expect(threshold).toHaveValue("-2250");
  await expect(threshold).toHaveAttribute("aria-valuetext", "-22 dB");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(threshold).toHaveValue("-2450");
  await wheelOver(page, threshold, -100);
  await expect(threshold).toHaveValue("-2350");
});

// The unit's knob walks a compander Release through 160 fixed stops, and the slider's
// positions are those stops, so an arrow press and a wheel notch move one stop each.
test("a compander release turns one of the unit's knob stops at a time", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 1794, insertFxOn: true, insertFxParams: { "compander:9": 1650 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "ch1").click();
  await openScreen(page);
  const release = screenRow(page, "Release").locator("input[type=range]");
  await expect(release).toHaveAttribute("aria-valuetext", "165 ms");
  await release.focus();
  await page.keyboard.press("ArrowUp");
  await expect(release).toHaveAttribute("aria-valuetext", "171 ms");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(release).toHaveAttribute("aria-valuetext", "160 ms");
  await wheelOver(page, release, -100);
  await expect(release).toHaveAttribute("aria-valuetext", "165 ms");
  await page.keyboard.press("End");
  await expect(release).toHaveAttribute("aria-valuetext", "42.3 s");
});

// A value between two stops turns to the stop on the side the click goes, as the unit's knob
// does: 65.4 ms down is 64.0 ms, where the slider's own nearest position would give 59.0 ms.
test("a compander release between two stops turns to the stop on that side", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 1794, insertFxOn: true, insertFxParams: { "compander:9": 654 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "ch1").click();
  await openScreen(page);
  const release = screenRow(page, "Release").locator("input[type=range]");
  await expect(release).toHaveAttribute("aria-valuetext", "65.4 ms");
  await release.focus();
  await page.keyboard.press("ArrowDown");
  await expect(release).toHaveAttribute("aria-valuetext", "64.0 ms");
});

// A value between the last two stops already shows at the end position, so End has to take
// the held value to the end stop rather than leave the slider where it is.
test("a compander release between the last two stops reaches the end on End", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 1794, insertFxOn: true, insertFxParams: { "compander:9": 422000 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "ch1").click();
  await openScreen(page);
  const release = screenRow(page, "Release").locator("input[type=range]");
  await expect(release).toHaveAttribute("aria-valuetext", "42.2 s");
  await release.focus();
  await page.keyboard.press("End");
  await expect(release).toHaveAttribute("aria-valuetext", "42.3 s");
});

test("switching guitar amp type swaps the type-specific control", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  await expect(screenRow(page, "Blend")).toBeVisible();
  // The selector is outside the screen, so the type changes underneath an open one and
  // the same modal re-binds — which is the whole reason the screen carries no Type row.
  await closeScreen(page);
  await chooseOption(await insertSelect(page), { label: "Drive" });
  await openScreen(page);
  await expect(screenRow(page, "Blend")).toHaveCount(0);
  await expect(screenRow(page, "Amp Type")).toBeVisible(); // Drive-only
  await expect(screenRow(page, "Master")).toBeVisible();
  // …and slot 7 changed its name with the type.
  await expect(screenRow(page, "Gain")).toBeVisible();
  await expect(screenRow(page, "Volume")).toHaveCount(0);
});

test("compander on the STEREO master reveals dynamics params", async ({ page }) => {
  await node(page, "bus.stereo").click();
  await chooseOption(await insertSelect(page), { label: "Compander-H" });
  await openScreen(page);
  await expect(screenRow(page, "Threshold")).toBeVisible();
  await expect(screenRow(page, "Ratio")).toBeVisible();
  await expect(screenRow(page, "Width")).toBeVisible();
  // The taps either side of the insert point, which is what the screen adds over the
  // Inspector's list.
  await expect(screenBox(page).locator(".gt-ladders")).toBeVisible();
});

// Every family is edited on the SCREEN and nowhere else. Restoring the flat renderer
// beside the launcher would put the same values on two surfaces, and the one in the
// inspector reads the snapshot taken at render time and writes a stale value back on its
// next drag — which is the reason the renderer was removed. Nothing else in this file would
// go red for it, so the absence is asserted with the launcher as one control and the
// EFFECT TYPE row as the other: without the second, a `param` locator that had stopped
// matching anything at all would satisfy every line here.
test("no family has an editor left in the inspector", async ({ page }) => {
  for (const [id, effect, row] of [
    ["ch1", "Clean", "Treble"],
    ["ch3", "Pitch Fix", "Coarse"],
    // The last two share a node deliberately: the compander and the multi-band compressor
    // hold ONE device-wide slot between them, so a second bus cannot take it while the
    // first has it, and the second selection here replaces the first.
    ["bus.stereo", "Compander-H", "Width"],
    ["bus.stereo", "M.B.Comp", "L-M Xover"],
  ] as const) {
    await node(page, id).click();
    await chooseOption(await insertSelect(page), { label: effect });
    await expect(page.locator("#btn-insfx-screen"), effect).toBeVisible();
    await expect(param(page, row), effect).toHaveCount(0);
    // The row that is still there, on the same panel, read with the same locator.
    await expect(param(page, "EFFECT TYPE"), effect).toBeVisible();
  }
});

test("multi-band comp splits into what the bands share and what each band is", async ({ page }) => {
  await node(page, "bus.mix1").click();
  await chooseOption(await insertSelect(page), { label: "M.B.Comp" });
  await openScreen(page);
  // MAIN: the levels the three bands are mixed back at, then Out Gain, then the two
  // crossovers that decide what each band hears. Sixteen values on one panel fits and is
  // still nineteen values with nothing saying which five belong together.
  for (const label of ["Low Gain", "Mid Gain", "High Gain", "Out Gain", "L-M Xover", "M-H Xover"]) {
    await expect(screenRow(page, label), label).toBeVisible();
  }
  await expect(screenRow(page, "Threshold")).toHaveCount(0);
  // MAIN's figure is on the crossovers' own axis, so it carries no reduction lane: the
  // three would say which band is working without saying anything about what is set here.
  // Read off the METER tiles rather than the bar captions — a merged reduction is drawn
  // into the level's own slot and has no caption, so a caption locator finds none of them
  // on any face and would pass here whatever the rack carried.
  await expect(screenBox(page).locator(".gt-ro.gr")).toHaveCount(0);

  // …and a band face is that band's own Bypass, its dynamics, the Release the three of them
  // share, and the level that band comes back at — which MAIN also carries, weighed against
  // the other two, so this one is named by its band where the rest of the face is not.
  for (const [id, band] of [
    ["low", "Low"],
    ["mid", "Mid"],
    ["high", "High"],
  ] as const) {
    await page.click(`#dyn-face-insfx-${id}`);
    for (const label of ["Bypass", "Threshold", "Ratio", "Attack", "Release", `${band} Gain`]) {
      await expect(screenRow(page, label), `${id} ${label}`).toBeVisible();
    }
    // The band is named by the FACE, so its other cards are not named by it again — which is
    // what separates the make-up from them.
    await expect(screenRow(page, `${band} Threshold`), id).toHaveCount(0);
    await expect(screenRow(page, `${band} Bypass`), id).toHaveCount(0);
    await expect(screenRow(page, "L-M Xover"), id).toHaveCount(0);
    // One reduction, carrying the lane label every insert effect's does. WHICH band it
    // addresses is not visible here — that is `insert-fx-screen.test.ts`, which reads the
    // meter the face asks for rather than the caption over it.
    const grTile = screenBox(page).locator(".gt-ro.gr");
    await expect(grTile, id).toHaveCount(1);
  }
  await closeScreen(page);
});

// The 1-knob is an operator control, and every value it holds is the unit's while it reads on:
// the switch is live, pressing it on sets the values the unit fixes, and every value it holds is
// locked — seeded through a plan as well, for the band face.
test("MBC 1-knob is operable, and locks what it holds", async ({ page }) => {
  const params: Record<string, number> = { "9": 100, "14": 100, "19": 100, "26": 59 };
  const plan = (oneKnob: boolean) => ({
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: {
      "bus.mix1": {
        insertFx: 1792,
        insertFxOn: true,
        insertFxParams: oneKnob ? { ...params, "6": 1, "7": 24 } : params,
      },
    },
  });

  // Off: the switch is live and the Level beside it is not — it drives nothing there, and
  // the row stays rather than being dropped so the section keeps its height on a switch.
  await page.goto(`/?plan=${planParamZ(plan(false))}`);
  await node(page, "bus.mix1").click();
  await openScreen(page);
  const oneKnobRow = screenRow(page, "ON");
  await expect(oneKnobRow).not.toHaveClass(/\blocked\b/);
  await expect(oneKnobRow.locator("button").first()).toBeEnabled();
  await expect(screenRow(page, "1-knob Level")).toHaveClass(/\blocked\b/);
  const outGain = screenRow(page, "Out Gain");
  await expect(outGain).not.toHaveClass(/\blocked\b/);
  await expect(outGain.locator("input")).toBeEnabled();
  await expect(outGain).toContainText("-5 dB");
  // Pressed on, the switch sets the Out Gain to the type's own +4 dB, as the unit does, and the
  // row locks with the rest of what the knob holds.
  await oneKnobRow.locator("button", { hasText: "ON" }).click();
  await expect(screenRow(page, "1-knob Level")).not.toHaveClass(/\blocked\b/);
  await expect(screenRow(page, "Out Gain")).toContainText("4 dB");
  await expect(screenRow(page, "Out Gain").locator("input")).toBeDisabled();
  await closeScreen(page);

  // On from the plan: the Level is live, and Out Gain and the crossovers beside it are not —
  // the switch set them and the unit's own screen turns none of them while it stays on.
  await page.goto(`/?plan=${planParamZ(plan(true))}`);
  await node(page, "bus.mix1").click();
  await openScreen(page);
  await expect(screenRow(page, "1-knob Level")).not.toHaveClass(/\blocked\b/);
  await expect(screenRow(page, "Out Gain").locator("input")).toBeDisabled();
  await expect(screenRow(page, "L-M Xover").locator("input")).toBeDisabled();
  await expect(screenBox(page).getByText("1-knob is on", { exact: false })).toBeVisible();
  await page.click("#dyn-face-insfx-low");
  // …and the band face is the unit's entirely — every row of it, which is what "entirely"
  // has to be measured as. The Bypass is the one that is not a slider: the host applies the
  // row states to the FIELDS it lays out, so a row the descriptor builds is drawn live
  // unless it asks for the same answer, and a live one writes a plan value the writer is
  // refusing to send.
  for (const label of ["Threshold", "Ratio", "Attack", "Release", "Low Gain"]) {
    await expect(screenRow(page, label).locator("input"), label).toBeDisabled();
  }
  await expect(screenRow(page, "Bypass")).toHaveClass(/\blocked\b/);
  await expect(screenRow(page, "Bypass").locator("button")).toBeDisabled();
  await closeScreen(page);
});

// A knob card is turned the way the CONSOLE's knobs are: up and down from where it was
// pressed. The range holding its value is a horizontal slider laid under the face, and while
// it took the pointer itself a press jumped the value to wherever it landed on a track nobody
// can see — the Volume knob went from 1.9 to 5.0 on a press at its centre — and a vertical
// drag, the one the face's own cursor offers, moved nothing.
test("a knob card turns with a vertical drag, and a press alone moves nothing", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  const card = screenRow(page, "Volume");
  const face = card.locator(".con-knob");
  const input = card.locator("input[type=range]");
  const start = Number(await input.inputValue());
  const reading = await card.locator(".gt-val").innerText();

  const box = (await face.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  expect(Number(await input.inputValue())).toBe(start);
  await expect(card.locator(".gt-val")).toHaveText(reading);
  // Sideways is not a turn.
  await page.mouse.move(x + 30, y, { steps: 3 });
  expect(Number(await input.inputValue())).toBe(start);
  // Up is, and by the distance rather than to an end of the range.
  await page.mouse.move(x + 30, y - 30, { steps: 3 });
  await page.mouse.up();
  const turned = Number(await input.inputValue());
  expect(turned).toBeGreaterThan(start);
  expect(turned).toBeLessThan(Number(await input.getAttribute("max")));
  await expect(card.locator(".gt-val")).not.toHaveText(reading);
  // …and the pointer the face shows offers that drag.
  expect(await face.evaluate((n) => getComputedStyle(n).cursor)).toBe("ns-resize");
  await closeScreen(page);
});

// A CONTINUOUS value has to survive the gesture that sets it. This one did not: its input
// event went through the rebuilding `set`, so the screen re-rendered on the first step and
// replaced the element under the pointer — the drag then ended and the slider could only be
// moved one detent per press. The recipe for this row is in `oneKnobLevelRow`'s own doc, and
// this row lost it by being written out longhand for a different scale rather than through
// that helper.
test("the MBC 1-knob Level follows a drag rather than stepping once", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { "bus.mix1": { insertFx: 1792, insertFxOn: true, insertFxParams: { "6": 1, "7": 4 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "bus.mix1").click();
  await openScreen(page);
  const level = screenRow(page, "1-knob Level").locator("input[type=range]");
  await expect(level).toBeEnabled();
  await expect(level).toHaveValue("4");

  // Grab the thumb and travel a long way in several moves. A rebuild takes the element out
  // from under the pointer, so every move after the first lands on a detached node.
  const box = (await level.boundingBox())!;
  await page.mouse.move(box.x + (box.width * 4) / 48, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + (box.width * (4 + i * 4)) / 48, box.y + box.height / 2);
  await page.mouse.up();

  // Far more than the one step the defect allowed, and the ELEMENT is the one the drag
  // started on — which is the property the step count is a consequence of.
  expect(Number(await level.inputValue())).toBeGreaterThan(20);
  expect(await level.evaluate((n) => n.isConnected)).toBe(true);
});

// Two bits for three modes, so the write names both — and from Setting on, the notes the
// correction aims at come from a USB-MIDI port of the unit's own, which is why switching it
// there clears the mask and takes the Scale to Custom. The app does what the unit does.
test("pitch MIDI Control is written, and the mask it clears becomes the unit's", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  const mode = screenSelect(page, "MIDI Control");
  await expect(mode).toBeEnabled();
  await expect(screenRow(page, "Scale")).not.toHaveClass(/\blocked\b/);
  // The mode is chosen ON this panel and its two tagged rows are on it too, so a tag that
  // costs height moves the modal under the press that added it. The twelve-note row is the
  // one past the card floor, where a stacked tag would not be absorbed.
  const panelHeight = () =>
    screenBox(page)
      .locator(".gt-knobs")
      .evaluate((el) => el.getBoundingClientRect().height);
  const untagged = await panelHeight();
  await chooseOption(mode, { label: "Real Time" });
  await expect(mode).toHaveValue("2");
  expect(await panelHeight()).toBe(untagged);
  // Both bits, or the mode is one nobody chose. Read back off the row rather than the plan:
  // the row is what the operator sees, and it decodes the pair. Under Real Time the notes are
  // the unit's, and the Scale stays the operator's on the list the unit's own screen offers.
  await expect(screenRow(page, "Notes")).toHaveClass(/\blocked\b/);
  await expect(screenRow(page, "Scale")).not.toHaveClass(/\blocked\b/);
  await expect(screenSelect(page, "Scale").locator("option")).toHaveText(["Custom", "Single"]);
  await chooseOption(screenSelect(page, "Scale"), { label: "Single" });
  await expect(screenSelect(page, "Scale")).toHaveValue("1");
  // Setting offers every scale but Chromatic.
  await chooseOption(mode, { label: "Setting" });
  await expect(screenSelect(page, "Scale").locator("option")).not.toContainText(["Chromatic"]);
  await expect(screenSelect(page, "Scale").locator("option", { hasText: "Major" })).toHaveCount(1);
  // …and back off releases the notes and offers every scale again.
  await chooseOption(mode, { label: "Off" });
  await expect(screenRow(page, "Notes")).not.toHaveClass(/\blocked\b/);
  await expect(screenSelect(page, "Scale").locator("option", { hasText: "Chromatic" })).toHaveCount(1);
  await closeScreen(page);
});

test("pitch fix reveals key + scale keyboard", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  // One face: what the correction does to a note and what it is aimed at are both on it.
  await expect(screenRow(page, "Coarse")).toBeVisible();
  await expect(screenSelect(page, "Key").locator("option")).toHaveCount(12);
  await expect(screenRow(page, "MIDI Control")).toBeVisible();
  // Correction leads: it is the switch the whole effect hangs off, so it holds the first
  // card — the first thing read and the first thing reachable.
  const labels = await screenBox(page).locator(".gt-knob .lbl, .prefs-row .lbl").allTextContents();
  expect(labels[0]).toBe("Correction");
});

// One of the twelve semitone buttons on the scale face. They are absolute — named from C
// whatever the Key is — and are a plain row rather than a keyboard for that reason.
const noteToggle = (page: Page, note: string) =>
  page.locator("#dyn-screen-box .gt-notes button", { hasText: new RegExp(`^${note.replace("#", "\\#")}$`) });

test("pitch scale select seeds the note keyboard, and a note edit persists as Custom", async ({ page }, testInfo) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  // Defaults to Chromatic. Every preset is selectable: the unit derives the twelve notes
  // for each of them from the Key, and the app now authors the same pattern.
  await expect(screenSelect(page, "Scale")).toHaveValue("7");
  await expect(screenSelect(page, "Scale").locator("option:disabled")).toHaveCount(0);

  // Major seeds the major-scale note set (F# a non-major degree is cleared), then
  // toggling F# on rewrites Scale to Custom. Verified through save → open, which is also
  // what says the edit reached the plan rather than only the panel.
  await chooseOption(screenSelect(page, "Scale"), { label: "Major" });
  await expect(screenSelect(page, "Scale")).toHaveValue("2");
  await expect(noteToggle(page, "F#")).toHaveAttribute("aria-pressed", "false");
  await noteToggle(page, "F#").click();
  await closeScreen(page);
  await page.click("#btn-file");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-save")]);
  const saved = testInfo.outputPath("pitch.json");
  await download.saveAs(saved);

  await page.click("#btn-file");
  await page.click("#btn-new");
  await page.click("#btn-file");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#btn-open")]);
  await chooser.setFiles(saved);
  await node(page, "ch1").click();
  await openScreen(page);
  await expect(screenSelect(page, "Scale")).toHaveValue("0"); // Custom
  await expect(screenSelect(page, "Scale").locator("option", { hasText: "Custom" })).toBeEnabled();
  await expect(noteToggle(page, "F#")).toHaveAttribute("aria-pressed", "true");
});

// A Key picked on the screen re-roots the Scale the notes spell: Major on C, then Key G,
// leaves G major pressed (F# in, F out).
test("a picked Key re-roots the scale the note keyboard shows", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  await chooseOption(screenSelect(page, "Scale"), { label: "Major" });
  await expect(noteToggle(page, "F#")).toHaveAttribute("aria-pressed", "false");
  await expect(noteToggle(page, "F")).toHaveAttribute("aria-pressed", "true");
  await chooseOption(screenSelect(page, "Key"), { label: "G" });
  await expect(screenSelect(page, "Scale")).toHaveValue("2");
  await expect(noteToggle(page, "F#")).toHaveAttribute("aria-pressed", "true");
  await expect(noteToggle(page, "F")).toHaveAttribute("aria-pressed", "false");
  await closeScreen(page);
});

// A plan can carry any Scale preset: it must display verbatim instead of collapsing to
// Custom. Enum values are LCD-confirmed (insert-fx-effect.ts).
test("a device-preset pitch scale (Pentatonic) loaded from a plan displays verbatim", async ({ page }) => {
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { ch1: { insertFx: 512, insertFxParams: { "16": 6 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "ch1").click();
  await openScreen(page);
  const scale = screenSelect(page, "Scale");
  await expect(scale).toHaveValue("6");
  await expect(scale.locator("option", { hasText: "Pentatonic" })).toBeEnabled();
  await expect(scale.locator("option", { hasText: "Melodic Minor" })).toBeEnabled();
});

test("MBC crossover knobs expose the per-band valid ranges", async ({ page }) => {
  await node(page, "bus.stereo").click();
  await chooseOption(await insertSelect(page), { label: "M.B.Comp" });
  await openScreen(page);
  // L-M 21.2 Hz..4 kHz (raw 6..97), M-H 42.5 Hz..8 kHz (raw 18..109): the device
  // splits the crossover ranges so the bands cannot cross.
  const lm = screenRow(page, "L-M Xover").locator("input[type=range]");
  await expect(lm).toHaveAttribute("min", "6");
  await expect(lm).toHaveAttribute("max", "97");
  const mh = screenRow(page, "M-H Xover").locator("input[type=range]");
  await expect(mh).toHaveAttribute("min", "18");
  await expect(mh).toHaveAttribute("max", "109");
  // The figure beside them says where those two put the three bands, which two numbers in
  // a column cannot — and it is on the CANVAS, so a knob move reaches it. Drawn as elements
  // it showed the crossover the panel was built with and went on showing it.
  await expect(screenBox(page).locator("#dyn-curve")).toBeVisible();
  await closeScreen(page);
});

test("insert FX option set depends on node kind (input vs output)", async ({ page }) => {
  // MONO IN channels carry the input effects (guitar amps / pitch / companders);
  // the STEREO / MIX outputs carry the output effects (MBC / companders). Neither
  // family leaks into the other's selector.
  await node(page, "ch1").click();
  await expect((await insertSelect(page)).locator("option")).toHaveText([
    "No Effect",
    "Clean",
    "Crunch",
    "Lead",
    "Drive",
    "Pitch Fix",
    "Compander-H",
    "Compander-S",
  ]);
  await node(page, "bus.stereo").click();
  await expect((await insertSelect(page)).locator("option")).toHaveText([
    "No Effect",
    "Compander-H",
    "Compander-S",
    "M.B.Comp",
  ]);
});

test("guitar-amp slot is 1-of-N: taken on one channel disables it on another", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await node(page, "ch2").click();
  // The four guitar-amp types share one device-wide slot, now held by CH1.
  for (const amp of ["Clean", "Crunch", "Lead", "Drive"]) {
    await expect((await insertSelect(page)).locator("option", { hasText: amp })).toBeDisabled();
  }
  // Pitch Fix and the companders sit in other slots, so they stay selectable.
  await expect((await insertSelect(page)).locator("option", { hasText: "Pitch Fix" })).toBeEnabled();
  await expect((await insertSelect(page)).locator("option", { hasText: "Compander-H" })).toBeEnabled();
});

test("output dynamics slot is 1-of-N across MIX and STEREO outputs", async ({ page }) => {
  await node(page, "bus.mix1").click();
  await chooseOption(await insertSelect(page), { label: "M.B.Comp" });
  await node(page, "bus.stereo").click();
  // MBC and both companders share the single out-dyn slot, now held by MIX 1.
  for (const fx of ["M.B.Comp", "Compander-H", "Compander-S"]) {
    await expect((await insertSelect(page)).locator("option", { hasText: fx })).toBeDisabled();
  }
  await expect((await insertSelect(page)).locator("option", { hasText: "No Effect" })).toBeEnabled();
});

test("sample-rate ceilings gate the insert FX options", async ({ page }) => {
  await chooseOption(page.locator("#rate-picker"), "48000");
  await node(page, "ch1").click();
  await expect((await insertSelect(page)).locator("option", { hasText: "Pitch Fix" })).toBeEnabled();

  // Pitch Fix tops out at 48 kHz; the guitar amps run to 96 kHz.
  await chooseOption(page.locator("#rate-picker"), "96000");
  await expect((await insertSelect(page)).locator("option", { hasText: "Pitch Fix" })).toBeDisabled();
  await expect((await insertSelect(page)).locator("option", { hasText: "Clean" })).toBeEnabled();

  // Above 96 kHz every insert effect drops out.
  await chooseOption(page.locator("#rate-picker"), "192000");
  for (const fx of ["Clean", "Pitch Fix", "Compander-H"]) {
    await expect((await insertSelect(page)).locator("option", { hasText: fx })).toBeDisabled();
  }
});

// The section's lamp shows what the CONSOLE's INS FX face shows: an engaged effect that runs at
// this rate. A rate picked here takes an effect it rules out off the plan, so the state comes from
// a link — as from a file or a read of the unit: Pitch Fix engaged at 96 kHz, above its 48 kHz
// ceiling, beside a guitar amp that runs to 96 kHz.
test("the INS FX lamp is out for an engaged effect above its rate ceiling", async ({ page }) => {
  const value = (label: string) => INSERT_FX_OPTIONS.find((o) => o.label === label)!.value;
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    sampleRate: 96000,
    connections: [],
    nodeParams: {
      ch1: { insertFx: value("Pitch Fix"), insertFxOn: true },
      ch2: { insertFx: value("Clean"), insertFxOn: true },
    },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await expect(page.locator("#rate-picker")).toHaveValue("96000");
  const lamp = insertFxSection(page).locator(".sec-led");
  await node(page, "ch2").click();
  await expect(lamp).toHaveClass(/\bon\b/);
  await node(page, "ch1").click();
  await expect(lamp).not.toHaveClass(/\bon\b/);
  await expect(insertFxSection(page)).toHaveJSProperty("open", false);
});

test("selecting No Effect removes the effect parameter editor", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  await expect(screenRow(page, "Treble")).toBeVisible();
  await closeScreen(page);
  await chooseOption(await insertSelect(page), { label: "No Effect" });
  // Nothing to tune, so the way in goes with the effect rather than opening on an
  // empty panel.
  await expect(page.locator("#btn-insfx-screen")).toHaveCount(0);
  await expect(await insertSelect(page)).toHaveValue("-1");
});

test("insert-fx param round-trips through save and open", async ({ page }, testInfo) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  await chooseOption(screenSelect(page, "SP Type"), { label: "JC 2x12" });
  await expect(screenSelect(page, "SP Type")).toHaveValue("8");
  await closeScreen(page);

  await page.click("#btn-file");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-save")]);
  const saved = testInfo.outputPath("plan.json");
  await download.saveAs(saved);

  await page.click("#btn-file");
  await page.click("#btn-new");
  await node(page, "ch1").click();
  await expect(await insertSelect(page)).toHaveValue("-1"); // No Effect after reset

  await page.click("#btn-file");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#btn-open")]);
  await chooser.setFiles(saved);
  await node(page, "ch1").click();
  await expect(await insertSelect(page)).toHaveValue("256"); // Clean
  await openScreen(page);
  // One face: the amp's rows and the cabinet's are both on it, so a reopened screen shows
  // the saved cabinet without a switch to find first.
  await expect(screenRow(page, "Volume")).toBeVisible();
  await expect(screenSelect(page, "SP Type")).toHaveValue("8"); // JC 2x12
});

test("selecting an effect reveals the ON/OFF (bypass) toggle; bypass keeps the selection", async ({ page }) => {
  await node(page, "ch1").click();
  await expect(insertFxBypass(page)).toHaveCount(0); // hidden under No Effect
  await chooseOption(await insertSelect(page), { label: "Compander-S" });
  const onRow = insertFxBypass(page);
  await expect(onRow.locator("button.on")).toHaveText("ON"); // ships engaged
  await onRow.getByRole("button", { name: "OFF", exact: true }).click();
  await expect(onRow.locator("button.on")).toHaveText("OFF");
  // The section's lamp and fold follow the switch inside it, as GATE / COMP / EQ do.
  const lamp = insertFxSection(page).locator(".sec-led");
  await expect(lamp).not.toHaveClass(/\bon\b/);
  await expect(insertFxSection(page)).toHaveJSProperty("open", false);
  await expect(await insertSelect(page)).toHaveValue("1794"); // bypass never clears the selector
  // Re-selecting an effect mirrors the device's auto-engage.
  await openInsertFxSection(page);
  await chooseOption(await insertSelect(page), { label: "Compander-H" });
  await expect(insertFxBypass(page).locator("button.on")).toHaveText("ON");
  await expect(lamp).toHaveClass(/\bon\b/);
});

// Choosing a type has to reveal the way onward THERE AND THEN. The panel holds a rebuild
// while a select in it has focus — a rebuild closes an open picker — and a select keeps
// focus after a choice is made in it, so the release has to come from the change itself.
// Without that the plan is written, the row reads the new effect, and the bypass switch
// and the launcher stay absent until the operator clicks somewhere unrelated: from where
// they are sitting, choosing an effect did nothing.
//
// Driven by dispatching the events a dismissal produces rather than by `selectOption`,
// which BLURS. That is the whole difference between seeing this and not: with the blur in
// front of it the release happens for the wrong reason and the case passes on either
// version of the code.
test("choosing an insert effect reveals its ON switch and launcher without leaving the select", async ({ page }) => {
  await node(page, "ch1").click();
  const launcher = page.locator("#btn-insfx-screen");
  const onRow = insertFxBypass(page);
  await expect(launcher).toHaveCount(0);
  await openInsertFxSection(page);

  await chooseOption(await insertSelect(page), { label: "Clean" });
  // Asked of the PANEL rather than of the element: the rebuild this case is about replaces
  // that select and restores focus to the fresh one, so comparing identity would report the
  // fix as a failure to keep focus.
  const focusKept = await page.evaluate(() => {
    const a = document.activeElement;
    return a instanceof HTMLSelectElement && document.querySelector("#inspector")!.contains(a);
  });
  expect(focusKept).toBe(true); // …focus never left the row, as a real dismissal leaves it

  await expect(onRow).toHaveCount(1);
  await expect(launcher).toBeVisible();
  await launcher.click();
  await expect(screenBox(page)).toBeVisible();
  await expect(page.locator("#dyn-screen-modal")).toContainText("Clean");
  await closeScreen(page);
});

// …and the panel follows the SELECTION on the very next press, not the one after. The
// panel holds a rebuild while a select inside it has focus, and choosing in one leaves
// focus there — so a press on another node selected that node on the board while the
// panel went on showing the one just left. Two presses looked like one lost press.
//
// Asserted on the heading rather than on a control, because that is the whole claim: the
// panel is describing the node the operator pressed.
test("selecting another node updates the panel on the first press, with a select still focused", async ({ page }) => {
  await node(page, "ch1").click();
  await openInsertFxSection(page);
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await expect(page.locator("#inspector h2")).toHaveText("CH 1");
  // The focus a real dropdown dismissal leaves behind is what the case turns on.
  expect(
    await page.evaluate(() => document.activeElement instanceof HTMLSelectElement),
    "a select must still hold focus, or this case proves nothing",
  ).toBe(true);

  await node(page, "ch2").click();
  await expect(page.locator("#inspector h2")).toHaveText("CH 2");
});

// The whole console route, end to end: a strip holding nothing, the disclosure beside
// its face, the type list, and the tuning screen two presses in. Before this existed the
// strip's INS FX chip was a lone half-width toggle with no disclosure at all — nothing on
// the CONSOLE named an effect, and the only way to a parameter was the Inspector.
test("the console INS FX pair chooses an effect and opens its screen", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) });
  const face = strip.locator(".con-ifxface");
  const opener = strip.locator(".con-ifxopen");
  const pop = page.locator(".con-ifxpop");

  // Holding nothing: a dashed face and a `+`, and the pair fills a row the way the three
  // processors above it do — the same face width and the same disclosure width.
  await expect(face).toHaveClass(/\bvacant\b/);
  await expect(opener).toHaveText("+");
  const gate = strip.locator(".con-chip", { hasText: "GATE" }).first();
  expect((await face.boundingBox())!.width).toBeCloseTo((await gate.boundingBox())!.width, 1);
  expect((await opener.boundingBox())!.width).toBeCloseTo(
    (await strip.locator(".con-chip-open").first().boundingBox())!.width,
    1,
  );

  await opener.click();
  await expect(pop).toBeVisible();
  await pop.locator(".irow", { hasText: "Crunch" }).first().click();

  // Choosing OPENS it. Picking a type is not the end of anything — what the operator came
  // for is the effect's own values — so the press that chose is the press that arrives.
  await expect(pop).toBeHidden();
  await expect(screenBox(page)).toBeVisible();
  await expect(page.locator("#dyn-screen-modal")).toContainText("Crunch");
  await closeScreen(page);

  // Chosen and engaged, and the pair says so: a solid lit face and a `▸`.
  await expect(face).not.toHaveClass(/\bvacant\b/);
  await expect(face).toHaveClass(/\bon\b/);
  await expect(opener).toHaveText("▸");

  // …and the launcher inside the list is still the way back to it.
  await opener.click();
  await pop.locator(".iopen").click();
  await expect(screenBox(page)).toBeVisible();
  await closeScreen(page);

  // Releasing is the same list, and it hands the slot back rather than bypassing. It opens
  // NOTHING: a screen over a strip that now holds nothing has nothing to show.
  await opener.click();
  await pop.locator(".irow", { hasText: "No Effect" }).first().click();
  await expect(screenBox(page)).toBeHidden();
  await expect(face).toHaveClass(/\bvacant\b/);
  await expect(opener).toHaveText("+");
  await page.click("#btn-view-graph");
  await node(page, "ch1").click();
  await expect(await insertSelect(page)).toHaveValue("-1");
});

// From the keyboard the disclosure puts the focus on the list's checked row — the list sits
// after the whole strip rack in the tab order — and the effect is released without the pointer.
test("the console INS FX disclosure opened from the keyboard puts the focus on the checked row", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) });
  const opener = strip.locator(".con-ifxopen");
  const pop = page.locator(".con-ifxpop");
  await opener.click();
  await pop.locator(".irow", { hasText: "Crunch" }).first().click();
  await closeScreen(page);

  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(pop).toBeVisible();
  const crunch = pop.getByRole("menuitemradio", { name: "Crunch" });
  await expect(crunch).toBeFocused();
  await expect(crunch).toHaveAttribute("aria-checked", "true");
  await pop.getByRole("menuitemradio", { name: "No Effect" }).focus();
  await page.keyboard.press("Enter");
  await expect(pop).toBeHidden();
  await expect(strip.locator(".con-ifxface")).toHaveClass(/\bvacant\b/);
});

// Inside the list the arrow keys walk the rows the operator can pick: from No Effect, Down reaches
// the first effect and Enter on it selects it, with no pointer at all.
test("the arrow keys walk the console INS FX list, and Enter picks the row reached", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) });
  const opener = strip.locator(".con-ifxopen");
  const pop = page.locator(".con-ifxpop");
  await opener.focus();
  await page.keyboard.press("Enter");
  const rows = pop.locator(".irow[tabindex='0']");
  await expect(rows.nth(0), "the premise: No Effect, the checked row, leads the list").toBeFocused();
  const next = (await rows.nth(1).locator(".nm").textContent())!;
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await closeScreen(page);
  await expect(strip.locator(".con-ifxface")).not.toHaveClass(/\bvacant\b/);
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(pop.locator('.irow[aria-checked="true"] .nm')).toHaveText(next);
});

// Leaving the list by Tab happens at its place in the tab order, right after the disclosure:
// Shift+Tab on the first row closes it onto the disclosure, and Tab on the last row closes it and
// moves on to the control after the disclosure rather than to the top of the document.
test("Tab out of the console INS FX list lands beside the disclosure that opened it", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) });
  const opener = strip.locator(".con-ifxopen");
  const pop = page.locator(".con-ifxpop");
  const rows = pop.locator(".irow[tabindex='0']");
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(rows.nth(0), "the premise: No Effect, the checked row, leads the list").toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(pop).toBeHidden();
  await expect(opener).toBeFocused();

  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(pop).toBeHidden();
  // CH 1 reads no source on this plan, so the knob after the disclosure is PAN.
  await expect(strip.locator('.con-knob[aria-label="PAN"]')).toBeFocused();
});

// The launcher asks whether the SCREEN would open, not whether the strip holds something.
// It used to ask the second, which the multi-band compressor satisfied while the screen
// refused it — so on that strip the row was live, said "open me" and did nothing when
// pressed. That family has a screen now, and the question left is the empty strip; the
// case keeps both answers, because a launcher live everywhere and one dead everywhere both
// pass a test that only ever looks at one.
test("the console launcher is inert on a strip holding nothing, and opens on one that does", async ({ page }) => {
  await page.click("#btn-view-console");
  const strip = page.locator(".con-strip", { has: page.getByText("STEREO", { exact: true }) }).first();
  await strip.locator(".con-ifxopen").click();
  const open = page.locator(".con-ifxpop .iopen");
  await expect(open).toHaveClass(/\boff\b/);
  await expect(open).toHaveAttribute("aria-disabled", "true");
  await open.click();
  await expect(screenBox(page)).toBeHidden();

  // …and the multi-band compressor, which is the family that used to be the dead one.
  await page.click("#btn-view-graph");
  await node(page, "bus.stereo").click();
  await chooseOption(await insertSelect(page), { label: "M.B.Comp" });
  await page.click("#btn-view-console");
  await strip.locator(".con-ifxopen").click();
  await expect(open).not.toHaveClass(/\boff\b/);
  await open.click();
  await expect(screenBox(page)).toBeVisible();
  await expect(screenRow(page, "L-M Xover")).toBeVisible();
  await closeScreen(page);
});

test("the console INS FX chip bypasses without clearing the selection", async ({ page }) => {
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Compander-S" });
  await page.click("#btn-view-console");
  const chip = page
    .locator(".con-strip", { has: page.getByText("CH 1", { exact: true }) })
    .locator(".con-chip", { hasText: "INS FX" })
    .first();
  await expect(chip).toHaveClass(/\bon\b/);
  await chip.click();
  await expect(chip).not.toHaveClass(/\bon\b/);
  await chip.click();
  await expect(chip).toHaveClass(/\bon\b/);
  // The selection survived the bypass round-trip.
  await page.click("#btn-view-graph");
  await node(page, "ch1").click();
  await expect(await insertSelect(page)).toHaveValue("1794");
});

// Two nodes holding the same insert-FX family write ONE engine array (addressed
// engine:0:slot, no channel axis), so the emitted set collapses the repeated
// address to its last command and the loser's values never reach the unit. The
// inspector cannot author that plan (insertFxMenu locks a slot another node holds)
// and a file carrying one only opens past the loader's warning, so a device readback
// is the shortest route in — which is why this case fetches instead of editing.
test("a write says which node's insert-FX values reach the device", async ({ page }) => {
  // vd_get answers by paramId with no y axis, so every MONO IN reports Compander-H
  // (135), and the compander engine (689) holds the effect's own values — exactly the
  // coherent, agreeing strip a real readback of a two-owner unit produces.
  await stubTauriDevice(page, {
    values: { 135: 1793, 766: 48000, 848: 0 },
    confirm: "Ok",
  });
  await page.goto("/");
  await expect(page.locator("#model-picker")).toHaveValue("URX44V");
  for (const [slot, v] of Object.entries(insertFxDefaults("compander", 1793)))
    await setDeviceValue(page, ENGINE_COMPANDER_INPUT, Number(slot), v);
  await page.click("#btn-device");
  await page.click("#btn-fetch");
  await expect(page.locator("#statusbar")).toContainText("Fetched", { timeout: 20000 });
  // The unit's own panel then moves every value of that engine, so each one the write sends
  // differs from what the unit holds.
  for (const spec of insertFxWritableSlots("compander"))
    await setDeviceValue(page, ENGINE_COMPANDER_INPUT, spec.slot, spec.rawMin);

  await node(page, "ch1").click();
  // CH 1 is the FIRST owner in model order, so its command is the one dropped. The
  // compander every MONO IN reports is edited on the tuning screen.
  await openScreen(page);
  const threshold = screenRow(page, "Threshold").locator('input[type="range"]');
  await threshold.focus();
  await page.keyboard.press("ArrowUp");
  await closeScreen(page);
  // A second, unshared edit so the write has something of its own to confirm — the
  // dropped owner's own change is on no address and would report "no changes".
  await param(page, "HPF").getByRole("button", { name: "ON", exact: true }).click();

  await page.click("#btn-device");
  await page.click("#btn-write");
  await expect
    .poll(() => dialogsOf(page))
    .toContainEqual(
      expect.stringContaining("CH 1 shares device settings with CH 4 — only CH 4's values reach the device"),
    );
  // Prefixed, not substituted: the question the operator answers is unchanged.
  await expect.poll(() => dialogsOf(page)).toContainEqual(expect.stringContaining("to the device?"));
  // The confirm is raised BEFORE the send, so the write log has to be read once the
  // send has STOPPED GROWING — otherwise the count below is a sample taken mid-round
  // and says nothing about how many commands the write emitted. Waited on the log
  // itself rather than on a status string: which string the flow ends on depends on
  // whether it converged, which is the thing under test.
  //
  // The interval has to clear sendConverging's own blind wait between rounds
  // (SETTLE_TIMEOUT_MS, 300 ms). Sampling faster than that — this polled at 200 ms —
  // sees the inter-round gap as "stopped" every time and reads the log mid-write, so
  // the count below became whatever had landed by then: fewer commands on 689 with only
  // the first round in, more once the second had partly landed. That is what made this
  // case flaky; it was never a timing accident.
  const POLL_MS = 500;
  let settled = -1;
  for (let i = 0; i < 40 && settled !== (await writesOf(page)).length; i++) {
    settled = (await writesOf(page)).length;
    await page.waitForTimeout(POLL_MS);
  }
  expect(settled).toBeGreaterThan(0);
  // And the write went out carrying the engine array ONCE per slot rather than once
  // per owner (four MONO IN channels hold the same compander here). The stub's writes
  // land in the state its reads answer from, so sendConverging's re-diff finds nothing
  // and the loop stops after one round: the ceiling is the slot count, not the slot
  // count times the round cap.
  const engine = (await writesOf(page)).filter(([id]) => id === 689);
  console.log(
    `write settled at ${settled} command(s), ${engine.length} on 689; dialogs: ${(await dialogsOf(page)).length}`,
  );
  expect(engine.length).toBeGreaterThan(0);
  expect(engine.length).toBeLessThanOrEqual(COMPANDER_SLOT_COUNT);
});

// The desktop minimum pointer target, from the project's UI defaults: 36x36 CSS px.
const MIN_TARGET = 36;

test("every semitone button meets the desktop minimum target, at the smallest window", async ({ page }) => {
  // The SMALLEST window the app admits (tauri.conf.json minWidth / minHeight), because the
  // note row's width does not grow with the viewport, so a reading taken on a wide window
  // would not be the worst case and one taken here covers both. Twelve targets do not reach
  // 36px on one line in this column; six per row do, which is what the stylesheet lays them
  // out as.
  await page.setViewportSize({ width: 960, height: 640 });
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  const buttons = page.locator("#dyn-screen-box .gt-notes button");
  await expect(buttons).toHaveCount(12);

  const rects: { label: string; w: number; h: number }[] = [];
  for (let i = 0; i < 12; i++) {
    const b = buttons.nth(i);
    const box = await b.boundingBox();
    expect(box, `note ${i} has no box`).not.toBeNull();
    rects.push({ label: (await b.textContent()) ?? "", w: box!.width, h: box!.height });
  }
  console.log(`note targets: ${rects.map((r) => `${r.label} ${r.w.toFixed(2)}x${r.h.toFixed(2)}`).join("  ")}`);
  for (const r of rects) {
    expect(r.w, `${r.label} width`).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(r.h, `${r.label} height`).toBeGreaterThanOrEqual(MIN_TARGET);
  }
  // Two rows of six, not one row of twelve and not some other wrap: distinct top edges,
  // and six buttons sharing each. Without this the size assertions above pass on any wrap
  // the layout happens to produce, an uneven one included.
  const tops = await buttons.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  const rows = [...new Set(tops)];
  expect(rows).toHaveLength(2);
  for (const top of rows) expect(tops.filter((t) => t === top)).toHaveLength(6);
});

// Pitch Fix carries three groups, and each has to stay on a row of its own: MIDI Control
// with the Key and Scale it decides, Limit Low with Limit High, and Speed with Tolerance.
// The face names no column count — it takes the stylesheet's default — so what holds the
// grouping is that number, which the guitar amps chose for their own reason and which the
// FX EFFECT screen overrides for its own. Nothing else here would notice it moving: every
// other case on this face reads labels and values, which a re-wrap leaves untouched.
//
// The GROUPING is the assertion rather than the count: a width that keeps the three
// together is a width that passes, and a case pinning "seven" would fail a change that
// left the face correct. Row membership is read off the top edges, as the note strip's
// own case does. The viewport is set, since the stylesheet drops to three columns under
// 1100px and the default is not wide enough to say which side of that a run landed on.
test("Pitch Fix keeps each of its three groups on one row", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  const rowOf = async (label: string): Promise<number> => {
    const box = await screenRow(page, label).boundingBox();
    expect(box, `${label} has no box`).not.toBeNull();
    return Math.round(box!.y);
  };
  const groups = [
    ["MIDI Control", "Key", "Scale"],
    ["Limit Low", "Limit High"],
    ["Speed", "Tolerance"],
  ];
  const tops: number[][] = [];
  for (const group of groups) {
    const rows: number[] = [];
    for (const label of group) rows.push(await rowOf(label));
    expect(new Set(rows).size, `${group.join(" / ")} share a row`).toBe(1);
    tops.push(rows);
  }
  // The positive control: the face really does wrap. Without it a single row of twelve —
  // or a column of twelve — satisfies every assertion above.
  const distinct = new Set([...tops.flat(), await rowOf("Correction")]);
  expect(distinct.size, "the face wraps at all").toBeGreaterThan(1);
  await closeScreen(page);
});

// A tag on a CARD says one thing — when this value applies — and whether it lands beside a knob's
// name or on a row spanning the grid is decided by the control, which the reader cannot see. So
// the two are drawn alike.
//
// Read as a RECIPE rather than as five properties: the difference the two used to have was a
// font, a border style, a radius, a padding and a colour at once, so a short list leaves the
// ones it omits free to diverge — a filled amber block in Helvetica passes a list of five that
// happens to agree. Composed opacity is in it because it is the one thing that is not on the
// element: a locked card used to dim its whole self, tag included, while a locked ROW exempts
// the pill by name, and `getComputedStyle` reports 1 on both.
//
// Compared to each other rather than to literal values, which the palette would age out — with
// one value ANCHORED, because an equality alone also holds when the recipe vanishes and both
// fall back to what they inherit.
const tagFace = (page: Page, sel: string) =>
  screenBox(page)
    .locator(sel)
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      let opacity = 1;
      for (let n: Element | null = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
      return {
        font: [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.letterSpacing].join(" "),
        // All four sides and all four corners, since a recipe can lose one of them on its own.
        border: [cs.borderWidth, cs.borderStyle, cs.borderColor, cs.borderRadius].join(" "),
        padding: cs.padding,
        color: cs.color,
        // Both, because the recipe's own claim is that the tag is OUTLINED and not filled, and
        // a fill written as a gradient leaves `background-color` transparent.
        background: [cs.backgroundColor, cs.backgroundImage].join(" "),
        opacity: +opacity.toFixed(3),
      };
    });

test("a card's tag is drawn the same whichever kind of card carries it", async ({ page }) => {
  const lamp = await colorToken(page, "--led-ink");

  // Clean's Speed and Depth are heard on the vibrato alone, and it ships on another modulation,
  // so both knobs carry the tag.
  await node(page, "ch1").click();
  await chooseOption(await insertSelect(page), { label: "Clean" });
  await openScreen(page);
  const onAKnob = await tagFace(page, ".gt-knobs > .gt-knob .gt-knobtag");
  // The anchor: the card recipe is the lamp's ink, at full strength.
  expect(onAKnob.color).toBe(lamp);
  expect(onAKnob.opacity).toBe(1);
  // An unlocked knob card's frame, for the locked one below to be read against.
  const plainFrames = await screenBox(page)
    .locator(".gt-knobs > .gt-knob:not(.locked)")
    .evaluateAll((cards) => [
      ...new Set(
        cards.map((el) => {
          const cs = getComputedStyle(el);
          return [cs.borderWidth, cs.borderStyle, cs.borderColor, cs.backgroundImage].join(" ");
        }),
      ),
    ]);
  expect(plainFrames.length, "Clean draws its knob cards unlocked").toBe(1);
  await closeScreen(page);

  // Pitch Fix's twelve notes are the unit's under MIDI Control, on the row that spans the grid.
  await chooseOption(await insertSelect(page), { label: "Pitch Fix" });
  await openScreen(page);
  await chooseOption(screenSelect(page, "MIDI Control"), { label: "Setting" });
  expect(await tagFace(page, ".gt-knobs > .prefs-row .prefs-lock")).toEqual(onAKnob);
  await closeScreen(page);

  // A locked card dims its contents and keeps its own frame, the way a locked row does, so the
  // frame is read against an unlocked card's (Clean's, above): putting the dim back on the card
  // would take the frame with it. The multi-band compressor's 1-knob locks the cards it holds.
  const plan = {
    format: "urx-router-plan",
    version: 1,
    modelId: "URX44V",
    connections: [],
    nodeParams: { "bus.mix1": { insertFx: 1792, insertFxOn: true, insertFxParams: { "6": 1, "7": 4 } } },
  };
  await page.goto(`/?plan=${planParamZ(plan)}`);
  await node(page, "bus.mix1").click();
  await openScreen(page);
  const lockedFrames = await screenBox(page)
    .locator(".gt-knobs > .gt-knob.locked")
    .evaluateAll((cards) => [
      ...new Set(
        cards.map((el) => {
          const cs = getComputedStyle(el);
          return [cs.borderWidth, cs.borderStyle, cs.borderColor, cs.backgroundImage].join(" ");
        }),
      ),
    ]);
  expect(lockedFrames.length, "the 1-knob locks band cards").toBe(1);
  expect(lockedFrames).toEqual(plainFrames);
  await closeScreen(page);

  // The control, without which the comparison is satisfied by every tag having become one
  // thing: a row OUTSIDE the knob grid keeps the settings pill, because a list of them on the
  // rows a panel has dimmed would make amber the brightest thing on the screen. Asserted as
  // the recipe it keeps rather than as "not the other one", which any difference satisfies —
  // including the pill losing its own round corners.
  await node(page, "ch1").click();
  const eq = page.locator("#inspector .insp-section", { has: page.locator("summary", { hasText: /^EQ$/ }) });
  if (!(await eq.evaluate((el) => (el as HTMLDetailsElement).open))) await eq.locator("summary").click();
  await eq.locator("#btn-eq-screen").click();
  await expect(screenBox(page)).toContainText("EQ");
  await expect(screenBox(page).locator(".gt-knobs")).toHaveCount(0);
  const outsideTheGrid = await tagFace(page, ".prefs-row .prefs-lock");
  expect(outsideTheGrid.border).toBe(`1px dashed ${await colorToken(page, "--ctl-border")} 999px`);
  expect(outsideTheGrid.padding).toBe("1px 7px");
  expect(outsideTheGrid).not.toEqual(onAKnob);
  await closeScreen(page);
});
